import type { Prisma } from '@prisma/client'
import { releaseCouponRedemption } from '@/lib/coupons/redeem'
import { refundFor } from '@/lib/orders/returns'

/**
 * The single place an order's reserved stock is returned to the shelf.
 *
 * INVARIANT: an order holds the units it has not handed back
 * (quantity - returnedQuantity on each line) for as long as it is neither
 * CANCELLED nor RETURNED. Returned units go back one return at a time through
 * returnOrderItems below; the units still held are released as part of the
 * transition INTO CANCELLED, and the conditional update below is what makes it exactly-once —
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

/** Why a return was refused; the route turns each into a 4xx the UI can explain. */
export type ReturnRefusal =
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_RETURNABLE'
  | 'ORDER_HAS_PAYMENT_IN_PROGRESS'
  | 'INVALID_ITEMS'
  | 'NOTHING_TO_RETURN'

export interface ReturnLineRequest {
  itemId: string
  quantity: number
}

export type ReturnResult =
  | {
      ok: true
      /** Every unit of every line is now back: the order became RETURNED. */
      fullyReturned: boolean
      /** Units credited back to stock by THIS return. */
      units: number
      /** Money handed back by THIS return (not the running total). */
      refundedIqd: number
      refunded: number
    }
  | { ok: false; reason: ReturnRefusal; detail?: string }

/** Raised inside the transaction to roll everything back. */
class ReturnAborted extends Error {
  constructor(readonly reason: ReturnRefusal, readonly detail?: string) {
    super(reason)
  }
}

/**
 * Takes back some or all of an order's units and undoes exactly what they sold.
 *
 * A customer may hand everything back to the driver at the door, keep two pairs
 * and return the third, or bring one back a week after delivery. So the unit
 * of a return is the LINE and a QUANTITY of it, and `lines` says which — or,
 * omitted, every unit not already returned.
 *
 * For the units returned, and only those:
 * - each goes back to the exact (size, colour) variant it was taken from;
 * - the line's returnedQuantity grows by that many;
 * - the order's refunded total is recomputed from all its lines (see
 *   lib/orders/returns.ts), so revenue, units sold, best-sellers and customer
 *   spend — which all read total - refunded and quantity - returnedQuantity —
 *   drop by exactly what came back.
 *
 * Once nothing is left with the customer the order becomes RETURNED, a PAID one
 * becomes REFUNDED, and its coupon is released. A partial return leaves the
 * status and the payment state alone: the order still stands for what was kept.
 *
 * SAFETY
 * - The order row is locked (SELECT ... FOR UPDATE) for the whole transaction,
 *   so two staff returning at once, or a return racing a cancellation, run one
 *   after the other and the second sees what the first did.
 * - Each line is updated with a guard in the same statement
 *   (returnedQuantity + n <= quantity), and the database CHECK constraint on
 *   OrderItem backs that up — more units can never come back than were sold.
 * - An online payment still settling is refused rather than raced: the webhook
 *   would otherwise mark PAID an order the shop had already refunded.
 * - Any failure throws inside the transaction and nothing is written.
 *
 * Each call is recorded as an OrderReturn row.
 */
export async function returnOrderItems(
  tx: Prisma.TransactionClient,
  orderId: string,
  options: { lines?: ReturnLineRequest[]; reason: string | null; userId: string | null }
): Promise<ReturnResult> {
  try {
    return await applyReturn(tx, orderId, options)
  } catch (error) {
    if (error instanceof ReturnAborted) {
      return { ok: false, reason: error.reason, detail: error.detail }
    }
    throw error
  }
}

async function applyReturn(
  tx: Prisma.TransactionClient,
  orderId: string,
  { lines, reason, userId }: { lines?: ReturnLineRequest[]; reason: string | null; userId: string | null }
): Promise<ReturnResult> {
  const locked = await tx.$queryRaw<{ status: string; paymentStatus: string }[]>`
    SELECT "status"::text AS status, "paymentStatus"::text AS "paymentStatus"
    FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`
  const order = locked[0]
  if (!order) throw new ReturnAborted('ORDER_NOT_FOUND')

  if (order.status === 'CANCELLED' || order.status === 'RETURNED') {
    throw new ReturnAborted('ORDER_NOT_RETURNABLE')
  }
  if (order.paymentStatus === 'PENDING' || order.paymentStatus === 'PROCESSING') {
    throw new ReturnAborted('ORDER_HAS_PAYMENT_IN_PROGRESS')
  }

  const before = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      total: true,
      totalIqd: true,
      refunded: true,
      refundedIqd: true,
      items: {
        select: {
          id: true, productId: true, quantity: true, returnedQuantity: true,
          price: true, priceIqd: true, size: true, color: true,
        },
      },
    },
  })

  // What to take back, per line. Omitted means "everything still out".
  const wanted = new Map<string, number>()
  if (lines === undefined) {
    for (const item of before.items) {
      const left = item.quantity - item.returnedQuantity
      if (left > 0) wanted.set(item.id, left)
    }
  } else {
    for (const line of lines) {
      const item = before.items.find((i) => i.id === line.itemId)
      if (!item) throw new ReturnAborted('INVALID_ITEMS', `Line ${line.itemId} is not part of this order.`)
      if (!Number.isInteger(line.quantity) || line.quantity < 0) {
        throw new ReturnAborted('INVALID_ITEMS', 'Quantities must be whole numbers.')
      }
      if (line.quantity === 0) continue
      const total = (wanted.get(item.id) ?? 0) + line.quantity
      const left = item.quantity - item.returnedQuantity
      if (total > left) {
        throw new ReturnAborted(
          'INVALID_ITEMS',
          `Only ${left} unit(s) of that line are still with the customer.`
        )
      }
      wanted.set(item.id, total)
    }
  }

  if (wanted.size === 0) throw new ReturnAborted('NOTHING_TO_RETURN')

  let units = 0
  const snapshot: { itemId: string; productId: string; size: string | null; color: string | null; quantity: number }[] = []

  for (const [itemId, quantity] of wanted) {
    const item = before.items.find((i) => i.id === itemId)!

    const updated = await tx.$executeRaw`
      UPDATE "OrderItem"
      SET "returnedQuantity" = "returnedQuantity" + ${quantity}
      WHERE "id" = ${itemId} AND "orderId" = ${orderId}
        AND "returnedQuantity" + ${quantity} <= "quantity"`
    if (updated !== 1) {
      // Unreachable while the order row is locked; kept so a bug here can only
      // ever fail the return, never over-credit it.
      throw new ReturnAborted('INVALID_ITEMS', 'That line changed while returning. Reload and try again.')
    }

    await creditUnits(tx, orderId, item, quantity)
    units += quantity
    snapshot.push({ itemId, productId: item.productId, size: item.size, color: item.color, quantity })
  }

  const after = before.items.map((i) => ({
    ...i,
    returnedQuantity: i.returnedQuantity + (wanted.get(i.id) ?? 0),
  }))
  const refund = refundFor(before, after)
  const wasPaid = order.paymentStatus === 'PAID'

  await tx.order.update({
    where: { id: orderId },
    data: {
      refunded: refund.refunded,
      refundedIqd: refund.refundedIqd,
      returnedAt: new Date(),
      ...(reason ? { returnReason: reason } : {}),
      ...(refund.fullyReturned
        ? { status: 'RETURNED', ...(wasPaid ? { paymentStatus: 'REFUNDED' } : {}) }
        : {}),
    },
  })

  // Nothing left with the customer: the order did not happen, so the coupon it
  // used goes back, exactly as on a cancellation. A partial return keeps it —
  // the order still stands.
  if (refund.fullyReturned) await releaseCouponRedemption(tx, orderId)

  const refundedIqd = refund.refundedIqd - before.refundedIqd
  const refunded = Math.round((refund.refunded - before.refunded) * 100) / 100

  await tx.orderReturn.create({
    data: {
      orderId,
      items: snapshot,
      reason,
      refunded,
      refundedIqd,
      createdById: userId,
    },
  })

  return { ok: true, fullyReturned: refund.fullyReturned, units, refundedIqd, refunded }
}

/**
 * Returns the units an order still holds to the shelf WITHOUT claiming the
 * transition: quantity - returnedQuantity per line, because returned units went
 * back when they were returned and must not be credited twice.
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
    select: { productId: true, quantity: true, returnedQuantity: true, size: true, color: true },
  })

  for (const item of items) {
    const held = item.quantity - item.returnedQuantity
    if (held > 0) await creditUnits(tx, orderId, item, held)
  }
}

/**
 * Puts `units` of one order line back on the exact (size, colour) it came from.
 *
 * Crediting the product as a whole would put a returned size 40 back as stock
 * the shop could sell in any size — the mirror of the overselling the variant
 * rows replaced.
 *
 * updateMany, not update: an order placed before a colour was retired can name
 * a pair that no longer has a row, and `update` throws on a missing record,
 * which would abort the whole cancellation or return. Matching zero rows is the
 * right outcome there — there is nowhere to put the pair back — but it is said
 * loudly, because the shop ends up short with nothing else to explain it.
 */
async function creditUnits(
  tx: Prisma.TransactionClient,
  orderId: string,
  item: { productId: string; size: string | null; color: string | null },
  units: number
): Promise<void> {
  if (!item.size || !item.color) {
    console.warn(
      `[stock] order ${orderId}: ${units} unit(s) of product ` +
        `${item.productId} could not be returned to stock — the line records ` +
        `no size/colour, so there is no variant to credit. Adjust by hand.`
    )
    return
  }

  const credited = await tx.productVariant.updateMany({
    where: { productId: item.productId, size: item.size, color: item.color },
    data: { stock: { increment: units } },
  })

  if (credited.count === 0) {
    console.warn(
      `[stock] order ${orderId}: ${units} unit(s) of product ` +
        `${item.productId} (${item.size} / ${item.color}) could not be ` +
        `returned — that pair no longer exists on the product. Adjust by hand.`
    )
  }
}
