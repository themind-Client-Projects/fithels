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
  refundedIqd: true,
  items: { select: { productId: true, quantity: true, returnedQuantity: true, price: true, priceIqd: true, size: true, color: true } },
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

  /* Money, straight from Postgres.

     Written as SQL over the raw columns, independently of lib/orders/returns.ts:
     an order's refund is its whole total once RETURNED, otherwise refundedIqd;
     a line's kept units are 0 once the order is RETURNED, otherwise
     quantity - returnedQuantity. */
  const sinceIso = since.toISOString()
  const one = async (sql: string): Promise<number> => {
    const rows = await prisma.$queryRawUnsafe<{ v: unknown }[]>(sql, sinceIso)
    return Number(rows[0]?.v ?? 0)
  }
  const REFUND = `(CASE WHEN o."status" = 'RETURNED' THEN o."totalIqd" ELSE o."refundedIqd" END)`
  const NET = `(o."totalIqd" - ${REFUND})`
  const KEPT = `(CASE WHEN o."status" = 'RETURNED' THEN 0 ELSE i."quantity" - i."returnedQuantity" END)`
  const W = `o."createdAt" >= $1::timestamptz`
  const sumOrders = (expr: string, where: string) =>
    one(`SELECT COALESCE(SUM(${expr}), 0) AS v FROM "Order" o WHERE ${W} AND ${where}`)
  const countOrders = (where: string) =>
    one(`SELECT COUNT(*) AS v FROM "Order" o WHERE ${W} AND ${where}`)

  const PAID = `o."paymentStatus" = 'PAID'`
  const LIVE = `o."status" NOT IN ('CANCELLED', 'RETURNED')`
  const HAS_RETURNS = `(o."status" = 'RETURNED' OR EXISTS (SELECT 1 FROM "OrderItem" r WHERE r."orderId" = o."id" AND r."returnedQuantity" > 0))`

  check('collected (net of refunds)', sales.collected, await sumOrders(NET, PAID))
  check('collected orders', sales.collectedOrders, await countOrders(PAID))

  check('outstanding (net of refunds)', sales.outstanding,
    await sumOrders(NET, `${LIVE} AND o."paymentStatus" <> 'PAID'`))

  check('refund due', sales.refundDue,
    await sumOrders(NET, `o."status" = 'CANCELLED' AND ${PAID}`))

  check('discounts (kept units, live orders)', sales.discounts, await one(`
    SELECT COALESCE(SUM(GREATEST(0, o."discountIqd" - (COALESCE(rv.v, 0) - o."refundedIqd"))), 0) AS v
    FROM "Order" o
    LEFT JOIN (SELECT "orderId", SUM("returnedQuantity" * "priceIqd") AS v FROM "OrderItem" GROUP BY 1) rv
      ON rv."orderId" = o."id"
    WHERE ${W} AND ${LIVE}`))

  check('not completed amount (cancelled + refunded)', sales.cancelledAmount,
    (await sumOrders(REFUND, 'TRUE')) + (await sumOrders(NET, `o."status" = 'CANCELLED'`)))
  check('not completed orders', sales.cancelledOrders, await countOrders(`NOT ${LIVE}`))

  check('returned amount', sales.returnedAmount, await sumOrders(REFUND, 'TRUE'))
  check('returned orders (any units back)', sales.returnedOrders, await countOrders(HAS_RETURNS))

  check('orders placed', sales.placedOrders, await countOrders('TRUE'))

  /* Payment method split. */
  for (const method of ['COD', 'WAYLE'] as const) {
    const M = `o."paymentMethod" = '${method}'`
    check(`${method}: paid amount`, sales.byMethod[method].paidAmount, await sumOrders(NET, `${M} AND ${PAID}`))
    check(`${method}: paid orders`, sales.byMethod[method].paid, await countOrders(`${M} AND ${PAID}`))
    check(`${method}: placed`, sales.byMethod[method].placed, await countOrders(M))
  }

  /* Distinct buyers. */
  check('distinct buyers', sales.buyers,
    await one(`SELECT COUNT(DISTINCT o."userId") AS v FROM "Order" o WHERE ${W} AND ${PAID}`))

  /* Units sold: kept units on paid orders, summed by the database. */
  check('units sold (kept units)', sales.unitsSold, await one(`
    SELECT COALESCE(SUM(${KEPT}), 0) AS v
    FROM "OrderItem" i JOIN "Order" o ON o."id" = i."orderId"
    WHERE ${W} AND ${PAID}`))

  /* Total sales: what was collected plus what is still owed. */
  check('TOTAL SALES (collected + outstanding)', sales.netSales,
    (await sumOrders(NET, PAID)) + (await sumOrders(NET, `${LIVE} AND o."paymentStatus" <> 'PAID'`)))

  check('IDENTITY placed = total sales + lost', sales.placedAmount,
    sales.netSales + (sales.cancelledAmount - sales.refundDue))

  /* The books must balance: everything placed is banked, still owed, refunded,
     or cancelled-and-never-paid. Cancelled-but-paid sits in both `collected`
     and the lost figure on purpose, so it is subtracted once here. */
  const balance = sales.collected + sales.outstanding + (sales.cancelledAmount - sales.refundDue)
  check('IDENTITY placed = collected + outstanding + lost', sales.placedAmount, balance)
  check('IDENTITY placed (SQL) = report placed', sales.placedAmount, await sumOrders(`o."totalIqd"`, 'TRUE'))

  /* Inventory. */
  const liveOrders = allOrders.filter((o) => o.status !== 'CANCELLED' && o.status !== 'DELIVERED' && o.status !== 'RETURNED')
  const inventory = summariseInventory(products, liveOrders as AnalyticsOrder[])

  const sellable = await prisma.productVariant.aggregate({ _sum: { stock: true } })
  check('inventory: total sellable', inventory.totalSellable, sellable._sum.stock ?? 0)

  const liveIds = liveOrders.map((o) => o.id)
  const reserved = await prisma.orderItem.aggregate({
    _sum: { quantity: true, returnedQuantity: true }, where: { orderId: { in: liveIds } },
  })
  // Returned units are back on the shelf, so only kept units are reserved.
  check('inventory: total reserved (kept units)', inventory.totalReserved,
    (reserved._sum.quantity ?? 0) - (reserved._sum.returnedQuantity ?? 0))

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
