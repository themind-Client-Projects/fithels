import { NextRequest } from 'next/server'
import { noStoreJson } from '@/lib/api-response'
import { prisma } from '@/lib/prisma'
import { getAuthUser } from '@/lib/auth-utils'
import { hasPermission, PERMISSIONS } from '@/lib/permissions'
import { returnOrderItems, type ReturnLineRequest, type ReturnRefusal } from '@/lib/orders/stock'

const MAX_REASON_LENGTH = 500
const MAX_LINES = 200

const REFUSALS: Record<ReturnRefusal, { status: number; message: string }> = {
  ORDER_NOT_FOUND: { status: 404, message: 'Order not found' },
  ORDER_NOT_RETURNABLE: {
    status: 409,
    message: 'This order is already cancelled or fully returned, so there is nothing left to return.',
  },
  ORDER_HAS_PAYMENT_IN_PROGRESS: {
    status: 409,
    message: 'An online payment for this order is still being processed. Wait for it to settle, then return the order.',
  },
  INVALID_ITEMS: { status: 400, message: 'The items or quantities to return are not valid.' },
  NOTHING_TO_RETURN: { status: 400, message: 'Choose at least one item to return.' },
}

// POST /api/orders/[id]/return — the customer handed some or all of the order
// back (الاسترجاع).
//
// Body:
//   { reason?: string, items?: [{ itemId: string, quantity: number }] }
//
// `items` omitted returns every unit still with the customer. Otherwise only
// the listed units come back. See returnOrderItems for what that changes.
// Staff only, and an employee needs the edit-orders permission.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getAuthUser()
    if (!user || !hasPermission(user, PERMISSIONS.EDIT_ORDERS)) {
      return noStoreJson({ error: 'Unauthorized' }, { status: 403 })
    }

    const { id } = await params

    let body: unknown = {}
    try {
      body = await request.json()
    } catch {
      // No body: a return of everything, without a reason.
    }
    const input = (body ?? {}) as { reason?: unknown; items?: unknown }

    const reason =
      typeof input.reason === 'string'
        ? input.reason.trim().slice(0, MAX_REASON_LENGTH) || null
        : null

    let lines: ReturnLineRequest[] | undefined
    if (input.items !== undefined) {
      if (!Array.isArray(input.items) || input.items.length > MAX_LINES) {
        return noStoreJson({ error: REFUSALS.INVALID_ITEMS.message, reason: 'INVALID_ITEMS' }, { status: 400 })
      }
      lines = []
      for (const raw of input.items) {
        const line = raw as { itemId?: unknown; quantity?: unknown }
        if (typeof line?.itemId !== 'string' || typeof line.quantity !== 'number') {
          return noStoreJson({ error: REFUSALS.INVALID_ITEMS.message, reason: 'INVALID_ITEMS' }, { status: 400 })
        }
        lines.push({ itemId: line.itemId, quantity: line.quantity })
      }
    }

    const result = await prisma.$transaction(
      (tx) => returnOrderItems(tx, id, { lines, reason, userId: user.id }),
      // Same ceiling as cancellation: this walks the order's lines to credit
      // stock, and Prisma's 5s default expires against a remote pooled Postgres.
      { maxWait: 10_000, timeout: 20_000 }
    )

    if (!result.ok) {
      const refusal = REFUSALS[result.reason]
      return noStoreJson(
        { error: result.detail ?? refusal.message, reason: result.reason },
        { status: refusal.status }
      )
    }

    return noStoreJson(result)
  } catch (error) {
    console.error('Error returning order:', error)
    return noStoreJson({ error: 'Failed to return order' }, { status: 500 })
  }
}
