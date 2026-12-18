/**
 * Arithmetic of returns, shared by the server (which applies a return) and the
 * dashboard (which previews it). Pure: no database, no request.
 *
 * A return can take back any units of any lines. The rules every figure obeys:
 *
 * - A line has `quantity` units bought and `returnedQuantity` handed back;
 *   `quantity - returnedQuantity` is what the customer kept. Only kept units
 *   are sales, are reserved stock, and are revenue.
 *
 * - The money handed back is the returned units' share of what the customer
 *   actually PAID. If a coupon took 10% off the order, returning a 60,000 line
 *   refunds 54,000, not 60,000 — the discount was spread across every line.
 *   The share is computed from the cumulative returned value each time rather
 *   than added up return by return, so rounding never drifts; and once every
 *   unit is back the refund is exactly the order total.
 *
 * - An order with status RETURNED is treated as fully returned whatever its
 *   line fields say, so a row written before per-line returns existed still
 *   reads correctly.
 */

export interface ReturnableLine {
  quantity: number
  returnedQuantity?: number | null
  price: number
  priceIqd: number
}

export interface ReturnableOrder {
  status: string
  total: number
  totalIqd: number
  refunded?: number | null
  refundedIqd?: number | null
}

const num = (v: unknown) => Number(v) || 0

/** Units of this line the customer still has. */
export function keptQuantity(line: ReturnableLine, orderStatus?: string): number {
  if (orderStatus === 'RETURNED') return 0
  return Math.max(0, num(line.quantity) - num(line.returnedQuantity))
}

/** Units handed back so far. */
export function returnedQuantityOf(line: ReturnableLine, orderStatus?: string): number {
  if (orderStatus === 'RETURNED') return num(line.quantity)
  return Math.min(num(line.quantity), Math.max(0, num(line.returnedQuantity)))
}

/** Dinars handed back so far. */
export function refundedIqdOf(order: ReturnableOrder): number {
  if (order.status === 'RETURNED') return num(order.totalIqd)
  return Math.min(num(order.totalIqd), Math.max(0, num(order.refundedIqd)))
}

/** Dollars handed back so far. */
export function refundedUsdOf(order: ReturnableOrder): number {
  if (order.status === 'RETURNED') return num(order.total)
  return Math.min(num(order.total), Math.max(0, num(order.refunded)))
}

/** What the order is worth now, in dinars: total less everything refunded. */
export function netTotalIqd(order: ReturnableOrder): number {
  return num(order.totalIqd) - refundedIqdOf(order)
}

/** What the order is worth now, in dollars. */
export function netTotalUsd(order: ReturnableOrder): number {
  return Math.round((num(order.total) - refundedUsdOf(order)) * 100) / 100
}

/**
 * Total refund for an order whose lines carry the given returnedQuantity
 * values — the cumulative figure, not the increment.
 */
export function refundFor(
  order: Pick<ReturnableOrder, 'total' | 'totalIqd'>,
  lines: readonly ReturnableLine[]
): { refunded: number; refundedIqd: number; fullyReturned: boolean } {
  let valueIqd = 0, returnedIqd = 0, valueUsd = 0, returnedUsd = 0
  let fullyReturned = lines.length > 0

  for (const line of lines) {
    const q = num(line.quantity)
    const r = Math.min(q, Math.max(0, num(line.returnedQuantity)))
    valueIqd += q * num(line.priceIqd)
    returnedIqd += r * num(line.priceIqd)
    valueUsd += q * num(line.price)
    returnedUsd += r * num(line.price)
    if (r < q) fullyReturned = false
  }

  const totalIqd = num(order.totalIqd)
  const totalUsd = num(order.total)

  if (fullyReturned) {
    return { refunded: totalUsd, refundedIqd: totalIqd, fullyReturned }
  }

  const share = (returned: number, value: number, total: number) =>
    value > 0 ? Math.min(total, Math.max(0, (returned * total) / value)) : 0

  return {
    refunded: Math.round(share(returnedUsd, valueUsd, totalUsd) * 100) / 100,
    refundedIqd: Math.round(share(returnedIqd, valueIqd, totalIqd)),
    fullyReturned,
  }
}
