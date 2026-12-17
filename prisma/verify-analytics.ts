/**
 * Checks the analytics figures against independently computed ones.
 *
 * The report functions build every number from one in-memory pass over the
 * orders. This recomputes the same numbers a completely different way — through
 * Postgres aggregates and counts — and fails loudly on any disagreement. A
 * figure that two unrelated methods agree on is a figure worth putting in front
 * of a shop owner; one that only the page can produce is not.
 */
import { config } from 'dotenv'
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { Pool } from 'pg'
import { compareSizes } from '../lib/products/sizes'
import {
  parsePeriod,
  periodStart,
  summariseCustomers,
  summariseInventory,
  summariseSales,
  summariseTopProducts,
  type AnalyticsOrder,
  type PeriodKey,
} from '../lib/analytics/report'

config({ path: '.env.local' })
config({ path: '.env' })

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) })

let failures = 0

/**
 * Orders that did not stand: cancelled, or handed back by the customer. Both
 * sold nothing and both have put their stock back, so the report counts them
 * in one bucket ("not completed"); this script derives the same bucket from
 * Postgres independently.
 */
const NOT_STANDING: ('CANCELLED' | 'RETURNED')[] = ['CANCELLED', 'RETURNED']

/**
 * Every money figure is whole dinars now, so the old cent tolerance is no longer
 * papering over float error — but it is kept for the ratio-style checks
 * (completion rate) that are genuinely fractional.
 */
function check(label: string, mine: number, theirs: number, tolerance = 0.005) {
  const ok = Math.abs(mine - theirs) <= tolerance
  if (!ok) failures += 1
  const mark = ok ? 'ok  ' : 'FAIL'
  console.log(
    `  ${mark} ${label.padEnd(46)} report=${mine.toFixed(2).padStart(10)}  sql=${theirs.toFixed(2).padStart(10)}`
  )
}

const ORDER_SHAPE = {
  id: true, userId: true, total: true, discount: true,
  // The dinar figures the report is built from. The `as AnalyticsOrder[]` casts
  // below hide their absence from tsc, so omitting them would silently verify
  // a report where every money figure is zero — and pass.
  totalIqd: true, discountIqd: true,
  status: true, paymentStatus: true, paymentMethod: true, createdAt: true,
  items: { select: { productId: true, quantity: true, price: true, priceIqd: true, size: true, color: true } },
  user: { select: { id: true, name: true, email: true, phone: true } },
} as const

async function verifyPeriod(key: PeriodKey, now: Date) {
  const since = periodStart(key, now)
  console.log(`\n── period ${key} (since ${since.toISOString().slice(0, 10)}) ─────────────`)

  const periodOrders = await prisma.order.findMany({
    where: { createdAt: { gte: since } },
    select: ORDER_SHAPE,
  })
  const allOrders = await prisma.order.findMany({ select: ORDER_SHAPE })
  const products = await prisma.product.findMany({
    select: {
      // sizeSystem included so this reconciles the SAME shape the route builds;
      // omitting it would silently sort every product as NUMERIC here and pass.
      id: true, titleAr: true, titleEn: true, isActive: true, images: true, sizes: true,
      sizeSystem: true, colors: true,
      variants: { select: { size: true, color: true, stock: true } },
    },
  })

  const sales = summariseSales(periodOrders as AnalyticsOrder[])
  const inWindow = { createdAt: { gte: since } }

  /* Money, straight from Postgres. */
  const collected = await prisma.order.aggregate({
    _sum: { totalIqd: true }, where: { ...inWindow, paymentStatus: 'PAID' },
  })
  check('collected', sales.collected, collected._sum.totalIqd ?? 0)
  check(
    'collected orders',
    sales.collectedOrders,
    await prisma.order.count({ where: { ...inWindow, paymentStatus: 'PAID' } })
  )

  const outstanding = await prisma.order.aggregate({
    _sum: { totalIqd: true },
    where: { ...inWindow, status: { notIn: NOT_STANDING }, paymentStatus: { not: 'PAID' } },
  })
  check('outstanding', sales.outstanding, outstanding._sum.totalIqd ?? 0)

  const refund = await prisma.order.aggregate({
    _sum: { totalIqd: true }, where: { ...inWindow, status: { in: NOT_STANDING }, paymentStatus: 'PAID' },
  })
  check('refund due', sales.refundDue, refund._sum.totalIqd ?? 0)

  const discounts = await prisma.order.aggregate({
    _sum: { discountIqd: true }, where: { ...inWindow, status: { notIn: NOT_STANDING } },
  })
  check('discounts (live orders only)', sales.discounts, discounts._sum.discountIqd ?? 0)

  const cancelled = await prisma.order.aggregate({
    _sum: { totalIqd: true }, where: { ...inWindow, status: { in: NOT_STANDING } },
  })
  check('cancelled amount', sales.cancelledAmount, cancelled._sum.totalIqd ?? 0)
  check(
    'cancelled orders',
    sales.cancelledOrders,
    await prisma.order.count({ where: { ...inWindow, status: { in: NOT_STANDING } } })
  )

  const returned = await prisma.order.aggregate({
    _sum: { totalIqd: true }, _count: true, where: { ...inWindow, status: 'RETURNED' },
  })
  check('returned amount', sales.returnedAmount, returned._sum.totalIqd ?? 0)
  check('returned orders', sales.returnedOrders, returned._count)

  check(
    'orders placed',
    sales.placedOrders,
    await prisma.order.count({ where: inWindow })
  )

  /* Payment method split. */
  for (const method of ['COD', 'WAYLE'] as const) {
    const paid = await prisma.order.aggregate({
      _sum: { totalIqd: true },
      where: { ...inWindow, paymentMethod: method, paymentStatus: 'PAID' },
    })
    check(`${method}: paid amount`, sales.byMethod[method].paidAmount, paid._sum.totalIqd ?? 0)
    check(
      `${method}: paid orders`,
      sales.byMethod[method].paid,
      await prisma.order.count({ where: { ...inWindow, paymentMethod: method, paymentStatus: 'PAID' } })
    )
    check(
      `${method}: placed`,
      sales.byMethod[method].placed,
      await prisma.order.count({ where: { ...inWindow, paymentMethod: method } })
    )
  }

  /* Distinct buyers. */
  const buyerGroups = await prisma.order.groupBy({
    by: ['userId'], where: { ...inWindow, paymentStatus: 'PAID' },
  })
  check('distinct buyers', sales.buyers, buyerGroups.length)

  /* Units sold, summed by the database over paid orders. */
  const paidIds = (
    await prisma.order.findMany({ where: { ...inWindow, paymentStatus: 'PAID' }, select: { id: true } })
  ).map((o) => o.id)
  const soldUnits = await prisma.orderItem.aggregate({
    _sum: { quantity: true }, where: { orderId: { in: paidIds } },
  })
  check('units sold', sales.unitsSold, soldUnits._sum.quantity ?? 0)

  /* Total sales: what was collected plus what is still owed, straight from
     Postgres rather than from the two figures above added together. */
  const standing = await prisma.order.aggregate({
    _sum: { totalIqd: true }, where: { ...inWindow, status: { notIn: NOT_STANDING } },
  })
  const standingPaid = await prisma.order.aggregate({
    _sum: { totalIqd: true }, where: { ...inWindow, status: { in: NOT_STANDING }, paymentStatus: 'PAID' },
  })
  // Orders that stand, plus any cancelled ones whose money was still taken.
  check(
    'TOTAL SALES (collected + outstanding)',
    sales.netSales,
    (standing._sum.totalIqd ?? 0) + (standingPaid._sum.totalIqd ?? 0)
  )
  check(
    'total sales orders',
    sales.netSalesOrders,
    (await prisma.order.count({ where: { ...inWindow, status: { notIn: NOT_STANDING } } })) +
      (await prisma.order.count({ where: { ...inWindow, status: { in: NOT_STANDING }, paymentStatus: 'PAID' } }))
  )
  check('IDENTITY placed = total sales + lost', sales.placedAmount,
    sales.netSales + (sales.cancelledAmount - sales.refundDue))

  /* The books must balance: everything placed is either banked, still owed, or
     cancelled-and-never-paid. Cancelled-but-paid sits in both `collected` and
     `cancelledAmount` on purpose, so it is subtracted once here. */
  const balance = sales.collected + sales.outstanding + (sales.cancelledAmount - sales.refundDue)
  check('IDENTITY placed = collected + outstanding + lost', sales.placedAmount, balance)

  /* Inventory. */
  const liveOrders = allOrders.filter((o) => o.status !== 'CANCELLED' && o.status !== 'DELIVERED' && o.status !== 'RETURNED')
  const inventory = summariseInventory(products, liveOrders as AnalyticsOrder[])

  const sellable = await prisma.productVariant.aggregate({ _sum: { stock: true } })
  check('inventory: total sellable', inventory.totalSellable, sellable._sum.stock ?? 0)

  const liveIds = liveOrders.map((o) => o.id)
  const reserved = await prisma.orderItem.aggregate({
    _sum: { quantity: true }, where: { orderId: { in: liveIds } },
  })
  check('inventory: total reserved', inventory.totalReserved, reserved._sum.quantity ?? 0)

  const zeroProducts = products.filter(
    (p) => p.variants.reduce((s, v) => s + v.stock, 0) === 0
  ).length
  check('inventory: out of stock products', inventory.outOfStockCount, zeroProducts)

  // Per-size totals must add back up to the product's sellable figure.
  let sizeMismatch = 0
  for (const row of inventory.products) {
    const fromSizes = Object.values(row.bySize).reduce((s, n) => s + n, 0)
    if (Math.abs(fromSizes - row.sellable) > 0) sizeMismatch += 1
  }
  check('inventory: per-size totals reconcile', sizeMismatch, 0)

  // Every product's pair list must come back in its own run's order. This is
  // what the restock table is read down; localeCompare used to give the letter
  // run as L, M, M/L, S, XL, XS, XS/S.
  let unsorted = 0
  for (const row of inventory.products) {
    for (let i = 1; i < row.byPair.length; i += 1) {
      const prev = row.byPair[i - 1]
      const cur = row.byPair[i]
      const bySize = compareSizes(prev.size, cur.size, row.sizeSystem)
      if (bySize > 0 || (bySize === 0 && prev.color.localeCompare(cur.color) > 0)) {
        unsorted += 1
      }
    }
  }
  check('inventory: pairs sorted in their own size run', unsorted, 0)

  /* Customers. */
  const productTitles = new Map(products.map((p) => [p.id, p.titleAr || p.titleEn]))
  // The same never-ordered cohort the route passes, so this reconciles the
  // shape the dashboard actually renders rather than a simpler one.
  const neverOrdered = await prisma.user.findMany({
    where: { role: 'CUSTOMER', orders: { none: {} } },
    select: { id: true, name: true, email: true, phone: true },
  })
  const customers = summariseCustomers(
    periodOrders as AnalyticsOrder[], allOrders as AnalyticsOrder[], productTitles,
    neverOrdered
  )
  const spendInPeriod = customers.reduce((s, c) => s + c.spend, 0)
  check('customers: period spend sums to collected', spendInPeriod, sales.collected)

  const knownCustomers = await prisma.order.groupBy({ by: ['userId'] })
  check(
    'customers: rows == everyone who ordered + everyone who never did',
    customers.length,
    knownCustomers.length + neverOrdered.length
  )

  // A never-ordered customer must land in "new" and nowhere else, and must not
  // be counted as inactive — they never went quiet, they never started.
  const newRows = customers.filter((c) => c.tier === 'new')
  check('customers: never-ordered are all "new"',
    neverOrdered.filter((u) => newRows.some((r) => r.id === u.id)).length,
    neverOrdered.length)
  check('customers: never-ordered are never "inactive"',
    customers.filter((c) => c.inactive && c.lifetimeOrders === 0).length, 0)

  // Every row holds exactly one tier, so the four segment counts partition the
  // table. If this drifts the legend stops adding up to the rows beneath it.
  check('customers: tiers partition the table',
    (['vip', 'repeat', 'purchased', 'new'] as const)
      .reduce((s, t) => s + customers.filter((c) => c.tier === t).length, 0),
    customers.length)

  /* Best sellers must account for exactly the units sold. */
  const top = summariseTopProducts(periodOrders as AnalyticsOrder[], productTitles)
  check('top products: units sum to units sold', top.reduce((s, r) => s + r.units, 0), sales.unitsSold)
}

async function main() {
  const now = new Date()
  for (const key of ['1m', '3m', '6m', '12m'] as PeriodKey[]) {
    await verifyPeriod(parsePeriod(key), now)
  }
  console.log(
    failures === 0
      ? '\nALL CHECKS PASSED — every figure agrees with an independent query.'
      : `\n${failures} CHECK(S) FAILED.`
  )
  if (failures > 0) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
    await pool.end()
  })
