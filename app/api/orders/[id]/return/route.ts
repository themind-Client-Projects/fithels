import { NextRequest } from 'next/server'
import { noStoreJson } from '@/lib/api-response'
import { prisma } from '@/lib/prisma'
import { getAuthUser } from '@/lib/auth-utils'
import { hasPermission, PERMISSIONS } from '@/lib/permissions'
import { returnOrderAndRestock } from '@/lib/orders/stock'

const MAX_REASON_LENGTH = 500

const REFUSAL_MESSAGES = {
  ORDER_NOT_RETURNABLE:
    'This order is already cancelled or returned, so there is nothing left to return.',
  ORDER_HAS_PAYMENT_IN_PROGRESS:
    'An online payment for this order is still being processed. Wait for it to settle, then return the order.',
} as const

// POST /api/orders/[id]/return — the customer handed the order back (الاسترجاع).
//
// Body: { reason?: string }
//
// Puts every unit back on the shelf, refunds a paid order out of the revenue
// figures, and releases the coupon — see returnOrderAndRestock. Staff only, and
// an employee needs the edit-orders permission.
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

    let reason: string | null = null
    try {
      const body = await request.json()
      if (typeof body?.reason === 'string') {
        reason = body.reason.trim().slice(0, MAX_REASON_LENGTH) || null
      }
    } catch {
      // No body, or not JSON: a return without a reason is still a return.
    }

    const exists = await prisma.order.findUnique({ where: { id }, select: { id: true } })
    if (!exists) {
      return noStoreJson({ error: 'Order not found' }, { status: 404 })
    }

    const result = await prisma.$transaction(
      (tx) => returnOrderAndRestock(tx, id, reason),
      // Same ceiling as cancellation: this walks every line item to credit
      // stock, and Prisma's 5s default expires against a remote pooled Postgres.
      { maxWait: 10_000, timeout: 20_000 }
    )

    if (!result.ok) {
      return noStoreJson(
        { error: REFUSAL_MESSAGES[result.reason], reason: result.reason },
        { status: 409 }
      )
    }

    // Same shape the detail page already reads from GET and PATCH, so it can
    // replace its state with this response.
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true } },
        items: {
          include: {
            product: {
              select: {
                id: true,
                titleEn: true,
                titleAr: true,
                images: true,
                colorImages: { select: { color: true, images: true } },
              },
            },
          },
        },
        paymentIntent: { select: { status: true, failureReason: true } },
      },
    })

    return noStoreJson({ order, refunded: result.refunded })
  } catch (error) {
    console.error('Error returning order:', error)
    return noStoreJson({ error: 'Failed to return order' }, { status: 500 })
  }
}
