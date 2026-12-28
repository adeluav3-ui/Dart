import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'

export async function DELETE(_req: NextRequest, props: { params: Promise<{ riderId: string }> }) {
  const params = await props.params;
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (profile?.role !== 'admin') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const admin = createAdminClient()

  // Deactivate rider row and revert profile role to customer
  await admin.from('riders').update({ is_active: false, is_available: false }).eq('id', params.riderId)
  const { data: target } = await admin.from('profiles').select('roles').eq('id', params.riderId).single()
  const roles = ((target?.roles as string[] | null) ?? ['customer']).filter(r => r !== 'rider')
  await admin.from('profiles').update({ roles: roles.length ? roles : ['customer'] }).eq('id', params.riderId)

  return NextResponse.json({ ok: true })
}
