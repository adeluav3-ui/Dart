import 'server-only'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'

export async function POST(_req: NextRequest, props: { params: Promise<{ orderId: string }> }) {
  const params = await props.params;
  const supabase = createClient()
  const admin = createAdminClient()
  const { orderId } = params

  // Must be the order owner
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthenticated' }, { status: 401 })

  // Load order — must belong to this customer. Expired orders are checked too:
  // a payment that landed late is credited to the wallet.
  const { data: order } = await admin
    .from('orders')
    .select('id, status, customer_id')
    .eq('id', orderId)
    .eq('customer_id', user.id)
    .single()

  if (!order) return NextResponse.json({ error: 'Order not found' }, { status: 404 })
  if (order.status !== 'pending_payment' && order.status !== 'expired') {
    // Already past payment — nothing to do
    return NextResponse.json({ paid: order.status !== 'cancelled' })
  }

  // Find the pending payment row for this order
  const { data: payment } = await admin
    .from('payments')
    .select('reference, amount, status')
    .eq('order_id', orderId)
    .eq('provider', 'monnify')
    .order('created_at', { ascending: false })
    .limit(1)
    .single()

  if (!payment || !payment.reference) {
    return NextResponse.json({ paid: false, reason: 'no_payment_row' })
  }

  if (payment.status === 'refunded') return NextResponse.json({ paid: false, reason: 'credited' })

  // Query Monnify for the actual transaction status
  const apiKey = process.env.MONNIFY_API_KEY!
  const secretKey = process.env.MONNIFY_SECRET_KEY!
  const baseUrl = process.env.MONNIFY_BASE_URL!

  const encoded = Buffer.from(`${apiKey}:${secretKey}`).toString('base64')
  const authRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Authorization: `Basic ${encoded}`, 'Content-Type': 'application/json' },
  }).catch(() => null)

  if (!authRes?.ok) {
    return NextResponse.json({ paid: false, reason: 'monnify_auth_failed' })
  }

  const { responseBody: { accessToken } } = await authRes.json()

  const statusRes = await fetch(
    `${baseUrl}/api/v2/merchant/transactions/query?paymentReference=${encodeURIComponent(payment.reference)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  ).catch(() => null)

  if (!statusRes?.ok) {
    return NextResponse.json({ paid: false, reason: 'monnify_query_failed' })
  }

  const { responseBody: txn } = await statusRes.json()

  if (txn?.paymentStatus !== 'PAID') {
    return NextResponse.json({ paid: false, reason: 'not_paid_in_monnify' })
  }

  // Same atomic path as the webhook, so it doesn't matter which arrives first
  const { data: result, error } = await admin.rpc('confirm_payment', {
    p_reference: payment.reference,
    p_paid_kobo: Math.round(Number(txn.amountPaid ?? 0) * 100),
    p_raw: txn,
    p_transaction: txn.transactionReference,
  })

  if (error) {
    console.error('[verify-payment] confirm_payment failed:', error.message)
    return NextResponse.json({ paid: false, reason: 'transition_failed' })
  }

  const paid = result === 'paid' || (result === 'already' && order.status === 'pending_payment')
  return NextResponse.json(paid ? { paid } : { paid, reason: result })
}
