import type { Prisma } from '@prisma/client'
import { releaseCouponRedemption } from '@/lib/coupons/redeem'

/**
 * The single place an order's reserved stock is returned to the shelf.
 *
 * INVARIANT: stock is held by an order if and only if that order is neither
 * CANCELLED nor RETURNED (see returnOrderAndRestock below). Every release therefore happens as part of the transition INTO
 * CANCELLED, and the conditional update below is what makes it exactly-once —
 * whoever moves the order out of a non-cancelled state does the release, and
 * everyone else matches 0 rows and does nothing.
 *
 * Guarding on the order (rather than on, say, the payment intent) is what stops
 * an admin cancellation and a failed-payment webhook from both returning the
 * same units: the second one to arrive finds the order already CANCELLED.
 *
 * Must be called inside a transaction so a later failure rolls the release back
 * with everything else.
 *
 * @returns true if this call performed the release, false if it was already done.
 */
export async function cancelOrderAndReleaseStock(
  tx: Prisma.TransactionClient,
  orderId: string
): Promise<boolean> {
  // DELIVERED is excluded as well as CANCELLED. Guarding only on CANCELLED let
  // the delete path release stock for goods that had already shipped: PATCH
  // correctly refuses DELIVERED -> CANCELLED via the transition graph, but
  // DELETE called straight through here and bypassed it, crediting inventory
  // that physically left the building.
  const claimed = await tx.order.updateMany({
    //
    // RETURNED too: a returned order has already put its units back, so
    // cancelling it afterwards (the payment-expiry sweep, a delete) would
    // credit the same units a second time.
    where: { id: orderId, status: { notIn: ['CANCELLED', 'DELIVERED', 'RETURNED'] } },
    data: { status: 'CANCELLED' },
  })

  if (claimed.count === 0) return false

  await releaseOrderStock(tx, orderId)
  await releaseCouponRedemption(tx, orderId)
  return true
}

/** Why a return was refused; the route turns each into a 409 the UI can explain. */
export type ReturnRefusal =
  | 'ORDER_NOT_RETURNABLE'
  | 'ORDER_HAS_PAYMENT_IN_PROGRESS'

/**
 * Marks an order RETURNED and undoes everything the sale did, exactly once.
 *
 * A return is the customer handing the goods back — to the driver at the door,
 * or after delivery. The order never became a sale, so:
 *
 * - every unit goes back to the exact (size, colour) it was taken from;
 * - a PAID order becomes REFUNDED, which takes it out of collected revenue,
 *   units sold, best-sellers and customer spend — all of which count PAID only;
 * - the coupon it used goes back to the shopper, as on a cancellation.
 *
 * DELIVERED is allowed, unlike cancellation: delivered goods have left the
 * building, but a return is precisely the case where they come back.
 *
 * Exactly-once is the same conditional update cancellation uses: the status
 * guard and the write are one statement, so two staff pressing the button at
 * once — or a return racing a cancel — leave one winner and one 0-row match.
 *
 * An online payment still in flight is refused rather than raced. If a return
 * landed while Wayle was settling, the webhook would then mark the order PAID
 * after the shop had already refunded it.
 *
 * Must run inside a transaction.
 */
export async function returnOrderAndRestock(
  tx: Prisma.TransactionClient,
  orderId: string,
  reason: string | null
): Promise<{ ok: true; refunded: boolean } | { ok: false; reason: ReturnRefusal }> {
  const current = await tx.order.findUnique({
    where: { id: orderId },
    select: { status: true, paymentStatus: true },
  })
  if (!current) return { ok: false, reason: 'ORDER_NOT_RETURNABLE' }

  if (current.paymentStatus === 'PENDING' || current.paymentStatus === 'PROCESSING') {
    return { ok: false, reason: 'ORDER_HAS_PAYMENT_IN_PROGRESS' }
  }

  const wasPaid = current.paymentStatus === 'PAID'

  const claimed = await tx.order.updateMany({
    where: {
      id: orderId,
      status: { notIn: ['CANCELLED', 'RETURNED'] },
      // Re-checked here, not trusted from the read above: the read and this
      // write are separate statements, and the payment state is what decides
      // whether the order ends up REFUNDED.
      paymentStatus: current.paymentStatus,
    },
    data: {
      status: 'RETURNED',
      returnedAt: new Date(),
      returnReason: reason,
      ...(wasPaid ? { paymentStatus: 'REFUNDED' } : {}),
    },
  })

  if (claimed.count === 0) return { ok: false, reason: 'ORDER_NOT_RETURNABLE' }

  await releaseOrderStock(tx, orderId)
  await releaseCouponRedemption(tx, orderId)
  return { ok: true, refunded: wasPaid }
}

/**
 * Returns an order's units to the shelf WITHOUT claiming the transition.
 *
 * Only call this when the caller has already won the move into CANCELLED — for
 * example via its own conditional update — otherwise the exactly-once guarantee
 * above is lost and stock gets credited twice.
 */
export async function releaseOrderStock(
  tx: Prisma.TransactionClient,
  orderId: string
): Promise<void> {
  const items = await tx.orderItem.findMany({
    where: { orderId },
    select: { productId: true, quantity: true, size: true, color: true },
  })

  for (const item of items) {
    // Back to the exact pair it came from. Crediting the product as a whole
    // would put a returned size 40 back as stock the shop could sell in any
    // size — the mirror of the overselling this replaced.
    //
    // updateMany, not update: an order placed before a colour was retired can
    // name a pair that no longer has a row, and `update` throws on a missing
    // record, which would abort the whole cancellation. Matching zero rows is
    // the right outcome there — there is nowhere to put the pair back.
    // A line with no pair recorded cannot be credited anywhere — there is no
    // row that owns those units. That is a real possibility on orders placed
    // before a size and colour became mandatory, and staying silent about it
    // means the shop is quietly short with nothing to explain why. Every other
    // "we cannot do the right thing here" branch in this codebase says so
    // loudly; this one used to be a bare `continue`.
    if (!item.size || !item.color) {
      console.warn(
        `[stock] order ${orderId}: ${item.quantity} unit(s) of product ` +
          `${item.productId} could not be returned to stock — the line records ` +
          `no size/colour, so there is no variant to credit. Adjust by hand.`
      )
      continue
    }

    const credited = await tx.productVariant.updateMany({
      where: {
        productId: item.productId,
        size: item.size,
        color: item.color,
      },
      data: { stock: { increment: item.quantity } },
    })

    // Matching no row means the pair is gone: a colour retired, a size dropped,
    // or the product moved from numeric sizing to letters, which clears every
    // size it had. The cancellation is still correct — there is genuinely
    // nowhere to put those units back — but the shop ends up short by exactly
    // this many with nothing to explain it, so it says so rather than
    // succeeding quietly. This was the last silent branch left in this file.
    if (credited.count === 0) {
      console.warn(
        `[stock] order ${orderId}: ${item.quantity} unit(s) of product ` +
          `${item.productId} (${item.size} / ${item.color}) could not be ` +
          `returned — that pair no longer exists on the product. Adjust by hand.`
      )
    }
  }
}
