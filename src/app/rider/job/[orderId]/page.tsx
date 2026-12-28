import { createClient } from '@/lib/supabase/server'
import { ORDER_COLUMNS_NO_PIN } from '@/lib/orderColumns'
import { createAdminClient } from '@/lib/supabase/admin'
import { haversineMeters, formatDistance } from '@/lib/geo'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { RiderJobClient } from './RiderJobClient'

export const dynamic = 'force-dynamic'

export default async function RiderJobPage(props: { params: Promise<{ orderId: string }> }) {
  const params = await props.params;
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?redirect=/rider/jobs')

  const admin = createAdminClient()

  const [{ data: orderRow }, { data: rider }] = await Promise.all([
    supabase
      .from('orders')
      .select(`
        ${ORDER_COLUMNS_NO_PIN},
        order_items(name_snapshot, qty, line_total),
        vendors(id, name, area_id, areas(name, lat, lng))
      `)
      .eq('id', params.orderId)
      .eq('rider_id', user.id)
      .single(),
    admin.from('riders').select('lat, lng').eq('id', user.id).single(),
  ])

  if (!orderRow) {
    return (
      <div className="p-6 text-center flex flex-col gap-4">
        <p className="font-bold">This job is no longer assigned to you.</p>
        <Link href="/rider/jobs" className="text-brand font-bold no-underline">Back to my jobs</Link>
      </div>
    )
  }
  const order = orderRow as any

  // Customer name from profiles (admin client bypasses RLS)
  const { data: customerProfile } = await admin
    .from('profiles')
    .select('full_name')
    .eq('id', order.customer_id)
    .single()

  const customerName = customerProfile?.full_name ?? null

  // Distance from rider to vendor
  const vendorArea = (order.vendors as any)?.areas
  let vendorDistance: string | null = null
  if (rider?.lat && rider?.lng && vendorArea?.lat && vendorArea?.lng) {
    vendorDistance = formatDistance(haversineMeters(rider.lat, rider.lng, vendorArea.lat, vendorArea.lng))
  }

  return (
    <RiderJobClient
      order={order as any}
      vendorName={(order.vendors as any)?.name ?? 'Vendor'}
      vendorAreaName={vendorArea?.name ?? null}
      vendorDistance={vendorDistance}
      customerName={customerName}
      orderItems={(order.order_items as any[]) ?? []}
    />
  )
}
