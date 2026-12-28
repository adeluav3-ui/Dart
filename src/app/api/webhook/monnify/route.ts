import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { isValidMonnifySignature } from '@/lib/monnifySignature'

export async function POST(req: NextRequest) {
  try {
    const raw = await req.text()
    if (!isValidMonnifySignature(raw, req.headers.get('monnify-signature'))) {
      console.error('Monnify webhook: invalid signature')
      return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
    }

    const body = JSON.parse(raw)
    const { eventType, eventData } = body
    if (eventType !== 'SUCCESSFUL_TRANSACTION') {
      return NextResponse.json({ received: true })
    }

    // confirm_payment is atomic and idempotent: it checks the amount, then
    // marks the order paid, credits a top-up, or credits the wallet when the
    // order has already closed. Notifications come from the order trigger.
    const { data: result, error } = await createAdminClient().rpc('confirm_payment', {
      p_reference: eventData.paymentReference,
      p_paid_kobo: Math.round(Number(eventData.amountPaid) * 100),
      p_raw: body,
      p_transaction: eventData.transactionReference,
    })

    if (error) {
      // 500 so that Monnify retries
      console.error('[webhook] confirm_payment failed:', error.message, eventData.paymentReference)
      return NextResponse.json({ error: 'Could not record payment' }, { status: 500 })
    }
    if (result === 'not_found') {
      console.error('Webhook: payment reference not found', eventData.paymentReference)
      return NextResponse.json({ error: 'Reference not found' }, { status: 404 })
    }
    if (result === 'underpaid') {
      console.error('Webhook: underpayment', eventData.paymentReference, eventData.amountPaid)
      return NextResponse.json({ error: 'Underpayment' }, { status: 400 })
    }

    return NextResponse.json({ received: true })
  } catch (err) {
    console.error('Monnify webhook error:', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
