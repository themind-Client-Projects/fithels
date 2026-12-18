import { noStoreJson } from '@/lib/api-response'
import { prisma } from '@/lib/prisma'
import { getAuthUser } from '@/lib/auth-utils'

/**
 * GET /api/dashboard/stats — dashboard figures (ADMIN/EMPLOYEE only).
 *
 * REVENUE MEANS MONEY ACTUALLY COLLECTED.
 *
 * This used to report `sum(total) where status != CANCELLED`, which counted
 * every order the moment it was placed — a cash-on-delivery order nobody had
 * paid for yet, and an online order whose payment link was issued and then
 * abandoned, both counted in full. On this database that reported $1,039.87
 * against $269.97 actually taken: overstated by 3.8x.
 *
 * `paymentStatus` is the only field that tracks money (Order.status is the
 * DELIVERY lifecycle). COD flips to PAID on delivery, WAYLE on the webhook, so
 * filtering on PAID gives cash in hand for both methods and matches what the
 * customer's own account page already counts as "spent".
 *
 * The figures the old number conflated are returned alongside it rather than
 * thrown away — for a cash-on-delivery shop, "how much is out with drivers" is
 * as important as "how much have we banked".
 *
 * RETURNS: every money figure is net of refundedIqd — the dinars handed back
 * for returned units. A paid order of three pairs with one returned has
 * banked two pairs' worth, and that is what is reported.
 */
/** Sum of totals less sum of refunds: what a set of orders is worth now. */
const net = (sum: { totalIqd: number | null; refundedIqd: number | null }) =>
  (sum.totalIqd ?? 0) - (sum.refundedIqd ?? 0)

export async function GET() {
  try {
    const user = await getAuthUser()
    if (!user || (user.role !== 'ADMIN' && user.role !== 'EMPLOYEE')) {
      return noStoreJson({ error: 'Unauthorized' }, { status: 403 })
    }

    const [
      totalOrders,
      cancelledOrders,
      returnedOrders,
      collected,
      outstanding,
      refundDue,
      discounts,
      returnedPartly,
      returnedFully,
      activeProducts,
      totalCustomers,
      recentOrders,
    ] = await Promise.all([
      prisma.order.count(),

      prisma.order.count({ where: { status: 'CANCELLED' } }),

      // Orders with anything returned: fully RETURNED, or some units back.
      prisma.order.count({
        where: { OR: [{ status: 'RETURNED' }, { items: { some: { returnedQuantity: { gt: 0 } } } }] },
      }),

      // Banked. Includes orders later cancelled: the money did arrive, and
      // hiding it would make the ledger disagree with the bank.
      prisma.order.aggregate({
        _sum: { totalIqd: true, refundedIqd: true },
        _count: true,
        where: { paymentStatus: 'PAID' },
      }),

      // Live orders still owing — mostly cash awaiting delivery.
      prisma.order.aggregate({
        _sum: { totalIqd: true, refundedIqd: true },
        _count: true,
        // RETURNED is excluded like CANCELLED: a cash order handed back at the
        // door is not money still out with the driver.
        where: { status: { notIn: ['CANCELLED', 'RETURNED'] }, paymentStatus: { not: 'PAID' } },
      }),

      // Paid for, then cancelled. Every one of these is a refund somebody has
      // to action by hand; the payment webhook flags them
      // PAID_BUT_ORDER_CANCELLED_NEEDS_RECONCILIATION.
      prisma.order.aggregate({
        _sum: { totalIqd: true, refundedIqd: true },
        _count: true,
        where: { status: 'CANCELLED', paymentStatus: 'PAID' },
      }),

      // What coupons have cost, over orders that actually stand — less the
      // share that went back with returned units (their refund was the
      // discounted value, so that part of the discount was never given). Same
      // rule as summariseSales in lib/analytics/report.ts.
      prisma.$queryRaw<{ sum: bigint | null }[]>`
        SELECT SUM(GREATEST(0, o."discountIqd" - (COALESCE(r.value, 0) - o."refundedIqd"))) AS sum
        FROM "Order" o
        LEFT JOIN (
          SELECT "orderId", SUM("returnedQuantity" * "priceIqd") AS value
          FROM "OrderItem" GROUP BY "orderId"
        ) r ON r."orderId" = o."id"
        WHERE o."status" NOT IN ('CANCELLED', 'RETURNED')`,

      // Money handed back for returned units, on every order. A RETURNED order
      // counts its whole total, whatever refundedIqd says, so a row returned
      // before per-line returns existed is still counted in full.
      prisma.order.aggregate({ _sum: { refundedIqd: true }, where: { status: { not: 'RETURNED' } } }),
      prisma.order.aggregate({ _sum: { totalIqd: true }, where: { status: 'RETURNED' } }),

      prisma.product.count({ where: { isActive: true } }),

      prisma.user.count({ where: { role: 'CUSTOMER' } }),

      prisma.order.findMany({
        take: 5,
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { id: true, name: true, email: true } },
        },
      }),
    ])

    return noStoreJson({
      totalOrders,
      cancelledOrders,
      returnedOrders,

      // The headline figure. Same key as before so nothing breaks, but it now
      // means collected rather than merely invoiced.
      totalRevenue: net(collected._sum),
      paidOrders: collected._count,

      outstandingRevenue: net(outstanding._sum),
      outstandingOrders: outstanding._count,

      refundDueAmount: net(refundDue._sum),
      refundDueOrders: refundDue._count,

      totalDiscounts: Number(discounts[0]?.sum ?? 0),

      returnedAmount: (returnedPartly._sum.refundedIqd ?? 0) + (returnedFully._sum.totalIqd ?? 0),

      activeProducts,
      totalCustomers,
      recentOrders,
    })
  } catch (error) {
    console.error('Error fetching dashboard stats:', error)
    return noStoreJson({ error: 'Failed to fetch dashboard stats' }, { status: 500 })
  }
}
