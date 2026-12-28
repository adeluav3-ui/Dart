import 'server-only'
import { redirect } from 'next/navigation'
import { createClient } from './server'
import { createAdminClient } from './admin'

/** Service-role client for admin pages. Redirects anyone who isn't an admin. */
export async function requireAdminClient() {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login?redirect=/admin')
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (profile?.role !== 'admin') redirect('/')
  return createAdminClient()
}
