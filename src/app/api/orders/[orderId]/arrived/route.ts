import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'

export async function POST(_req: NextRequest, props: { params: Promise<{ orderId: string }> }) {
  const params = await props.params;
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const admin = createAdminClient()

  const { data: order } = await admin
    .from('orders')
    .select('id, code, customer_id, rider_id, status, is_gate_pickup, gate_arrived_at')
    .eq('id', params.orderId)
    .single()

  if (!order) return NextResponse.json({ error: 'Order not found' }, { status: 404 })
  if (order.rider_id !== user.id) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  if (order.status !== 'picked_up') return NextResponse.json({ error: 'Order not in picked_up state' }, { status: 400 })
  if (order.is_gate_pickup) return NextResponse.json({ error: 'Use gate-arrived for gate pickup orders' }, { status: 400 })
  if (order.gate_arrived_at) return NextResponse.json({ error: 'Already marked arrived' }, { status: 400 })

  const arrivedAt = new Date().toISOString()
  const { error } = await admin
    .from('orders')
    .update({ gate_arrived_at: arrivedAt })
    .eq('id', order.id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  await admin.from('order_events').insert({
    order_id: order.id,
    from_status: 'picked_up',
    to_status: 'picked_up',
    actor_id: user.id,
    note: 'Rider arrived at delivery address',
  })

  const [{ data: rider }, { data: customer }] = await Promise.all([
    admin.from('profiles').select('phone').eq('id', user.id).single(),
    admin.auth.admin.getUserById(order.customer_id),
  ])
  const notification = {
    p_event: 'rider_arrived',
    p_order_id: order.id,
    p_recipient_user_id: order.customer_id,
    p_recipient_role: 'customer',
    p_title: 'Your rider is outside',
    p_body: 'Please come and collect your order. Your rider will wait up to 10 minutes.',
    p_url: `/track/${order.id}`,
  }
  await Promise.all([
    admin.rpc('enqueue_notification', {
      ...notification,
      p_channel: 'push',
      p_dedupe_key: `rider_arrived_push:${order.id}`,
    }),
    admin.rpc('enqueue_notification', {
      ...notification,
      p_channel: 'email',
      p_recipient_email: customer.user?.email ?? null,
      p_email_subject: `Your rider is outside — order ${order.code}`,
      p_email_template: 'rider_arrived',
      p_payload: { order_code: order.code, order_id: order.id, rider_phone: rider?.phone ?? '' },
      p_dedupe_key: `rider_arrived:${order.id}`,
    }),
  ])

  return NextResponse.json({ ok: true, arrived_at: arrivedAt })
}
