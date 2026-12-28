import { redirect } from 'next/navigation'

// Alert emails link here; active orders live on the main board
export default function AdminOrdersPage() {
  redirect('/admin')
}
