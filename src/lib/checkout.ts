import type { CartItem } from '@/types/database'

export const MAX_QTY = 50
export const MAX_LINES = 60

export interface DbOption {
  id: string
  name: string
  price_delta: number
  is_available: boolean
}

export interface DbOptionGroup {
  id: string
  name: string
  min_select: number
  max_select: number
  options: DbOption[]
}

export interface DbItem {
  id: string
  name: string
  base_price: number
  is_available: boolean
  is_sold_out: boolean
  option_groups: DbOptionGroup[]
}

export interface PricedLine {
  item_id: string
  name_snapshot: string
  unit_price: number
  qty: number
  options_snapshot: { group_name: string; option_name: string; price_delta: number }[]
  line_total: number
}

export type PriceResult =
  | { ok: true; subtotal: number; lines: PricedLine[] }
  | { ok: false; error: string }

/**
 * Prices a cart from database rows only. The client's cart supplies ids and
 * quantities; its names and prices are never used.
 */
export function priceCart(cartItems: CartItem[], dbItems: DbItem[]): PriceResult {
  if (cartItems.length > MAX_LINES) return { ok: false, error: 'Your cart has too many items' }

  const items = new Map(dbItems.map(i => [i.id, i]))
  const lines: PricedLine[] = []
  let subtotal = 0

  for (const ci of cartItems) {
    if (!Number.isInteger(ci.qty) || ci.qty < 1 || ci.qty > MAX_QTY) {
      return { ok: false, error: `Choose a quantity between 1 and ${MAX_QTY}` }
    }

    const item = items.get(ci.item?.id)
    if (!item) return { ok: false, error: 'Some items are no longer available' }
    if (!item.is_available || item.is_sold_out) {
      return { ok: false, error: `"${item.name}" is no longer available` }
    }

    const chosen = new Set((ci.selectedOptions ?? []).flatMap(s => s.options.map(o => o.id)))
    const options: PricedLine['options_snapshot'] = []
    let unitPrice = item.base_price
    let matched = 0

    for (const group of item.option_groups) {
      const picked = group.options.filter(o => chosen.has(o.id))
      const unavailable = picked.find(o => !o.is_available)
      if (unavailable) {
        return { ok: false, error: `Option "${unavailable.name}" is no longer available` }
      }
      if (picked.length < group.min_select || picked.length > group.max_select) {
        return { ok: false, error: `Check your "${group.name}" choice for "${item.name}"` }
      }
      matched += picked.length
      for (const o of picked) {
        unitPrice += o.price_delta
        options.push({ group_name: group.name, option_name: o.name, price_delta: o.price_delta })
      }
    }

    // An option that belongs to another item
    if (matched !== chosen.size) {
      return { ok: false, error: `Some options for "${item.name}" have changed. Please add it again.` }
    }
    if (unitPrice < 0) return { ok: false, error: `"${item.name}" is not priced correctly` }

    const lineTotal = unitPrice * ci.qty
    subtotal += lineTotal
    lines.push({
      item_id: item.id,
      name_snapshot: item.name,
      unit_price: unitPrice,
      qty: ci.qty,
      options_snapshot: options,
      line_total: lineTotal,
    })
  }

  return { ok: true, subtotal, lines }
}
