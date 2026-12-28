import Link from 'next/link'
import { notFound } from 'next/navigation'
import { requireAdminClient } from '@/lib/supabase/requireAdmin'
import { formatMoney, formatDate, formatTime } from '@/lib/format'

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export default async function AdminOrderPage(props: { params: Promise<{ orderId: string }> }) {
  const params = await props.params;
  if (!UUID.test(params.orderId)) notFound()

  const admin = await requireAdminClient()
  const { data: order } = await admin
    .from('orders')
    .select(`
      id, code, status, created_at, customer_id, rider_id, subtotal, delivery_fee, service_fee, total,
      wallet_applied_kobo, area_name, address_zone, address_landmark, address_details, address_phone,
      gate_no_show, vendors(id, name)
    `)
    .eq('id', params.orderId)
    .maybeSingle()
  if (!order) notFound()

  const peopleIds = [order.customer_id, order.rider_id].filter(Boolean) as string[]
  const [{ data: items }, { data: events }, { data: people }] = await Promise.all([
    admin.from('order_items').select('id, name_snapshot, qty, line_total').eq('order_id', order.id),
    admin.from('order_events').select('id, to_status, note, created_at').eq('order_id', order.id).order('created_at'),
    admin.from('profiles').select('id, full_name, phone').in('id', peopleIds),
  ])

  const customer = people?.find(p => p.id === order.customer_id)
  const rider = people?.find(p => p.id === order.rider_id)
  const vendor = (Array.isArray(order.vendors) ? order.vendors[0] : order.vendors) as { id: string; name: string } | null
  const address = [order.area_name ?? order.address_zone, order.address_landmark, order.address_details]
    .filter(Boolean).join(', ')

  return (
    <div className="p-4 max-w-2xl mx-auto flex flex-col gap-4">
      <Link href="/admin" className="text-sm font-bold text-brand no-underline">← Live orders</Link>

      <div className="flex justify-between items-center">
        <h1 className="font-heading font-extrabold text-2xl">{order.code}</h1>
        <span className="text-xs font-bold px-3 py-1 rounded-full bg-surface">
          {String(order.status).replace(/_/g, ' ')}
        </span>
      </div>

      {order.gate_no_show && (
        <p className="bg-warn-tint text-warn text-sm font-bold rounded-2xl p-4">
          The customer did not collect this order. Decide whether to refund them.
        </p>
      )}

      <section className="bg-white rounded-2xl p-4 flex flex-col gap-2 text-sm">
        <Row label="Shop" value={vendor?.name} />
        <Row label="Customer" value={customer?.full_name} phone={order.address_phone ?? customer?.phone} />
        <Row label="Rider" value={rider ? rider.full_name ?? 'Rider' : 'Not assigned'} phone={rider?.phone} />
        <Row label="Deliver to" value={address} />
        <Row label="Placed" value={`${formatDate(order.created_at)}, ${formatTime(order.created_at)}`} />
        {['accepted', 'ready'].includes(order.status) && (
          <Link href="/admin/dispatch" className="mt-2 h-11 rounded-2xl bg-brand text-white font-bold flex items-center justify-center no-underline">
            {rider ? 'Change rider' : 'Assign rider'}
          </Link>
        )}
      </section>

      <section className="bg-white rounded-2xl p-4 flex flex-col gap-2 text-sm">
        {(items ?? []).map(i => (
          <Row key={i.id} label={`${i.qty} × ${i.name_snapshot}`} value={formatMoney(i.line_total)} />
        ))}
        <hr className="border-line w-full" />
        <Row label="Delivery" value={formatMoney(order.delivery_fee)} />
        <Row label="Service fee" value={formatMoney(order.service_fee)} />
        {order.wallet_applied_kobo > 0 && (
          <Row label="Wallet credit" value={`−${formatMoney(order.wallet_applied_kobo)}`} />
        )}
        <Row label="Paid by customer" value={formatMoney(order.total)} />
      </section>

      <section className="bg-white rounded-2xl p-4 flex flex-col gap-3 text-sm">
        {(events ?? []).map(e => (
          <div key={e.id} className="flex justify-between gap-4">
            <span>
              <span className="font-bold">{String(e.to_status).replace(/_/g, ' ')}</span>
              {e.note && <span className="block text-ink-2">{e.note}</span>}
            </span>
            <span className="text-ink-2 flex-none">{formatTime(e.created_at)}</span>
          </div>
        ))}
      </section>
    </div>
  );
}

function Row({ label, value, phone }: { label: string; value?: string | null; phone?: string | null }) {
  return (
    <div className="flex justify-between gap-4">
      <span className="text-ink-2">{label}</span>
      <span className="font-bold text-right">
        {value || '—'}
        {phone && <a href={`tel:${phone}`} className="block text-brand no-underline">{phone}</a>}
      </span>
    </div>
  )
}
