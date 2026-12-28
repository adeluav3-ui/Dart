import { describe, it, expect } from 'vitest'
import { priceCart, type DbItem } from './checkout'
import type { CartItem } from '@/types/database'

const rice: DbItem = {
  id: 'rice', name: 'Rice', base_price: 100_000, is_available: true, is_sold_out: false,
  option_groups: [{
    id: 'g', name: 'Protein', min_select: 1, max_select: 1,
    options: [
      { id: 'beef', name: 'Beef', price_delta: 50_000, is_available: true },
      { id: 'fish', name: 'Fish', price_delta: 70_000, is_available: true },
      { id: 'goat', name: 'Goat', price_delta: 90_000, is_available: false },
    ],
  }],
}
const water: DbItem = { ...rice, id: 'water', name: 'Water', base_price: 20_000, option_groups: [] }

// Client-side names and prices are deliberately wrong
const line = (id: string, qty: number, ...opts: string[]) => ({
  item: { id, name: 'x', base_price: 1 }, qty, lineTotal: 1,
  selectedOptions: opts.length
    ? [{ group: { name: 'x' }, options: opts.map(o => ({ id: o, name: 'x', price_delta: -999 })) }]
    : [],
}) as unknown as CartItem

const db = [rice, water]

describe('priceCart', () => {
  it('uses database prices and names', () => {
    const r = priceCart([line('rice', 2, 'beef'), line('water', 1)], db)
    expect(r).toMatchObject({ ok: true, subtotal: 320_000 })
    if (r.ok) expect(r.lines[0]).toMatchObject({ name_snapshot: 'Rice', unit_price: 150_000 })
  })

  it('accepts the same item twice with different options', () => {
    expect(priceCart([line('rice', 1, 'beef'), line('rice', 1, 'fish')], db))
      .toMatchObject({ ok: true, subtotal: 320_000 })
  })

  it.each([0, -1, 1.5, 51, NaN, '2' as unknown as number])('rejects quantity %s', qty => {
    expect(priceCart([line('water', qty)], db).ok).toBe(false)
  })

  it('rejects missing, extra, unavailable and foreign options', () => {
    expect(priceCart([line('rice', 1)], db).ok).toBe(false)
    expect(priceCart([line('rice', 1, 'beef', 'fish')], db).ok).toBe(false)
    expect(priceCart([line('rice', 1, 'goat')], db).ok).toBe(false)
    expect(priceCart([line('water', 1, 'beef')], db).ok).toBe(false)
  })

  it('rejects sold-out and unknown items', () => {
    expect(priceCart([line('water', 1)], [{ ...water, is_sold_out: true }]).ok).toBe(false)
    expect(priceCart([line('nope', 1)], db).ok).toBe(false)
  })
})
