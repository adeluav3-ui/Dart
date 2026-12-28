/**
 * Vendor columns that are safe to load with a user's own Supabase client.
 * Bank details are blocked for browser roles (migration 055), so select('*')
 * on vendors only works with the admin client.
 */
export const PUBLIC_VENDOR_COLUMNS = [
  'area_id',
  'avg_prep_mins',
  'category',
  'commission_rate',
  'cover_photo_url',
  'created_at',
  'description',
  'id',
  'is_active',
  'is_open',
  'is_verified',
  'lat',
  'lng',
  'name',
  'owner_id',
  'rating_avg',
  'rating_count',
  'slug',
  'type',
  'zone_id',
].join(', ')
