import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { parseServiceFeeSettings, calcServiceFee } from '@/lib/serviceFee'
import { getRoadDistance } from '@/lib/server/getRoadDistance'
import { calcDeliveryPrice, type DeliveryPricingSettings } from '@/lib/pricing/delivery'
import { findCoveringArea } from '@/lib/coverageCircles'
import { getCurrentVersion } from '@/lib/legal'
import { priceCart, type DbItem } from '@/lib/checkout'
import type { Cart, CartItem, Area } from '@/types/database'

export async function POST(req: NextRequest) {
  try {
    const supabase = createClient()
    const admin = createAdminClient()

    const { data: { user } } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
    }

    // Terms enforcement
    const [termsVersion, privacyVersion] = [
      getCurrentVersion('customer_terms'),
      getCurrentVersion('privacy_policy'),
    ]
    const { data: acceptances } = await admin
      .from('legal_acceptances')
      .select('document_slug, document_version')
      .eq('user_id', user.id)
      .in('document_slug', ['customer_terms', 'privacy_policy'])
    const accepted = new Map((acceptances ?? []).map(r => [r.document_slug, r.document_version]))
    if (accepted.get('customer_terms') !== termsVersion || accepted.get('privacy_policy') !== privacyVersion) {
      return NextResponse.json(
        { error: 'Please accept our updated terms to continue.', code: 'TERMS_NOT_ACCEPTED' },
        { status: 403 }
      )
    }

    const body = await req.json()
    const {
      cart,
      areaId,     // string | null — null for custom map pin
      pinLat,
      pinLng,
      landmark,
      details,
      phone,
      useWallet = false,
    }: {
      cart: Cart
      areaId: string | null
      pinLat: number
      pinLng: number
      landmark: string
      details: string | null
      phone: string
      useWallet?: boolean
    } = body

    if (!cart || !Array.isArray(cart.items) || !cart.items.length) {
      return NextResponse.json({ error: 'Cart is empty' }, { status: 400 })
    }

    if (typeof landmark !== 'string' || !landmark.trim() || typeof phone !== 'string' || !phone.trim()) {
      return NextResponse.json({ error: 'Landmark and phone number are required' }, { status: 400 })
    }

    if (!Number.isFinite(pinLat) || !Number.isFinite(pinLng)) {
      return NextResponse.json({ error: 'Delivery pin required', code: 'PIN_MISSING' }, { status: 400 })
    }

    // 1. Load customer area (optional — only for gate pickup and zone recording)
    let customerArea: { id: string; name: string; zone_id: string | null; gate_pickup: boolean } | null = null
    let customerZone: { id: string; name: string } | null = null

    if (areaId) {
      const { data: area } = await admin
        .from('areas')
        .select('id, name, zone_id, gate_pickup')
        .eq('id', areaId)
        .eq('status', 'active')
        .single()
      customerArea = area

      if (area?.zone_id) {
        const { data: zone } = await admin
          .from('zones')
          .select('id, name')
          .eq('id', area.zone_id)
          .eq('is_active', true)
          .single()
        customerZone = zone
      }
    }

    // 2. Load vendor (must be open, approved, not deactivated, and have a lat/lng)
    const { data: vendor, error: vendorErr } = await admin
      .from('vendors')
      .select('*')
      .eq('id', cart.vendorId)
      .eq('is_open', true)
      .eq('is_active', true)
      .eq('is_verified', true)
      .single()

    if (vendorErr || !vendor) {
      return NextResponse.json({ error: 'Vendor is not currently available' }, { status: 400 })
    }

    if (vendor.lat == null || vendor.lng == null) {
      return NextResponse.json({ error: 'Vendor location not configured — cannot accept orders yet', code: 'VENDOR_LOCATION_MISSING' }, { status: 400 })
    }

    // 3. Recompute prices from DB
    const itemIds = Array.from(new Set(cart.items.map((ci: CartItem) => ci.item?.id)))
    const { data: dbItems, error: itemsErr } = await admin
      .from('menu_items')
      .select(`
        id, name, base_price, is_available, is_sold_out,
        option_groups(id, name, min_select, max_select, options(id, name, price_delta, is_available))
      `)
      .in('id', itemIds)
      .eq('vendor_id', vendor.id)
      .eq('status', 'live')

    if (itemsErr) {
      console.error('Checkout item load failed:', itemsErr.message)
      return NextResponse.json({ error: 'Could not check your items. Please try again.' }, { status: 500 })
    }

    const priced = priceCart(cart.items, (dbItems ?? []) as DbItem[])
    if (!priced.ok) return NextResponse.json({ error: priced.error }, { status: 400 })
    const { subtotal, lines: orderItems } = priced

    // 4. Load service fee, delivery pricing settings, and active areas for coverage check
    const [{ data: feeRows }, { data: pricingSettings }, { data: areaRows }] = await Promise.all([
      admin.from('app_settings').select('key, value').in('key', [
        'service_fee_enabled', 'service_fee_type', 'service_fee_percent',
        'service_fee_min', 'service_fee_max', 'service_fee_flat',
      ]),
      admin.from('delivery_pricing_settings').select('*').eq('id', 1).single(),
      admin.from('areas').select('*').eq('is_active', true).eq('status', 'active'),
    ])

    // Coverage check using circle-based areas
    const areas = (areaRows ?? []) as Area[]
    if (areas.length > 0) {
      const covering = findCoveringArea(pinLat, pinLng, areas)
      if (!covering) {
        return NextResponse.json({ error: 'Delivery spot is outside our coverage area', code: 'OUTSIDE_COVERAGE' }, { status: 400 })
      }
    }

    if (!pricingSettings) {
      return NextResponse.json({ error: 'Pricing settings not configured' }, { status: 500 })
    }

    const feeSettings = parseServiceFeeSettings(feeRows ?? [])

    // 5. Compute delivery price via road distance
    const { distance_m, source } = await getRoadDistance(
      vendor.lat, vendor.lng, pinLat, pinLng
    )

    const settings = pricingSettings as DeliveryPricingSettings
    if (distance_m > settings.max_distance_m) {
      return NextResponse.json({ error: 'Delivery spot is too far from the vendor' }, { status: 400 })
    }

    const { okada_fare, rider_pay, delivery_fee: platformDeliveryCost } = calcDeliveryPrice(distance_m, settings)

    const serviceFee = calcServiceFee(subtotal, feeSettings)
    const rawTotal = subtotal + okada_fare + serviceFee
    const commissionAmount = Math.round(subtotal * vendor.commission_rate)

    // Compute wallet balance from ledger (only if client requested it)
    let walletApplied = 0
    if (useWallet) {
      const { data: ledger } = await admin
        .from('ledger_entries')
        .select('amount, kind')
        .eq('party_id', user.id)
        .eq('party_type', 'customer')
      const walletBalance = Math.max(0, (ledger ?? []).reduce((sum: number, e: { amount: number; kind: string }) => {
        if (e.kind === 'refund' || e.kind === 'topup') return sum + e.amount
        if (e.kind === 'payout' || e.kind === 'adjustment') return sum - e.amount
        return sum
      }, 0))
      walletApplied = Math.min(walletBalance, rawTotal)
    }

    const total = rawTotal - walletApplied

    // 6. Generate delivery PIN and order code
    const deliveryPin = String(Math.floor(1000 + Math.random() * 9000))
    const { data: orderCode, error: codeErr } = await admin.rpc('generate_order_code').single()
    if (codeErr || !orderCode) {
      console.error('generate_order_code failed:', codeErr)
      return NextResponse.json({ error: 'Failed to generate order code' }, { status: 500 })
    }

    // 7. Create order with snapshot columns
    const { data: order, error: orderErr } = await admin
      .from('orders')
      .insert({
        customer_id: user.id,
        vendor_id: vendor.id,
        zone_id: customerZone?.id ?? null,
        area_id: customerArea?.id ?? null,
        area_name: customerArea?.name ?? null,
        is_gate_pickup: customerArea?.gate_pickup ?? false,
        address_zone: customerZone?.name ?? 'Custom location',
        address_landmark: landmark,
        address_details: details,
        address_phone: phone,
        status: 'pending_payment',
        subtotal,
        delivery_fee: okada_fare,   // what customer pays (existing column)
        service_fee: serviceFee,
        total,
        commission_amount: commissionAmount,
        rider_pay: rider_pay,       // existing column = rider_pay (okada_fare + extra)
        delivery_pin: deliveryPin,
        code: orderCode,
        // New snapshot columns
        pin_lat: pinLat,
        pin_lng: pinLng,
        distance_m,
        distance_source: source,
        okada_fare_kobo: okada_fare,
        rider_pay_kobo: rider_pay,
        delivery_fee_kobo: platformDeliveryCost,
        wallet_applied_kobo: walletApplied,
        pricing_snapshot: {
          base_fare_kobo: settings.base_fare_kobo,
          per_km_kobo: settings.per_km_kobo,
          min_fare_kobo: settings.min_fare_kobo,
          round_to_kobo: settings.round_to_kobo,
          rider_extra_kobo: settings.rider_extra_kobo,
          gocart_extra_kobo: settings.gocart_extra_kobo,
          distance_m,
          source,
          computed_at: new Date().toISOString(),
        },
      })
      .select()
      .single()

    if (orderErr || !order) {
      console.error('Order create error:', orderErr)
      return NextResponse.json({ error: 'Failed to create order' }, { status: 500 })
    }

    // An order that can't be completed is closed straight away, which also
    // returns any wallet credit it was holding.
    const abandon = (note: string) => admin.rpc('transition_order', {
      p_order_id: order.id,
      p_to_status: 'cancelled',
      p_actor_id: user.id,
      p_note: note,
    })

    // 8. Insert order items
    const { error: orderItemsErr } = await admin.from('order_items').insert(
      orderItems.map(oi => ({ ...oi, order_id: order.id }))
    )
    if (orderItemsErr) {
      console.error('Order items insert failed:', orderItemsErr.message)
      await abandon('Checkout failed: items not saved')
      return NextResponse.json({ error: 'Failed to create order' }, { status: 500 })
    }

    // 9. Log initial event
    await admin.from('order_events').insert({
      order_id: order.id,
      from_status: null,
      to_status: 'pending_payment',
      actor_id: user.id,
      note: 'Order created',
    })

    // 10. Hold the wallet credit. This re-checks the balance under a lock, so the
    // same credit can't be used on two orders. It is returned if the order expires.
    if (walletApplied > 0) {
      const { data: reserved, error: reserveErr } = await admin.rpc('reserve_order_wallet', {
        p_order_id: order.id,
      })
      if (reserveErr || !reserved) {
        if (reserveErr) console.error('reserve_order_wallet failed:', reserveErr.message)
        await abandon('Checkout failed: wallet credit unavailable')
        return NextResponse.json(
          { error: 'Your GoCart credit has changed. Refresh the page and try again.' },
          { status: 409 }
        )
      }
    }

    // Full wallet coverage — no Monnify needed
    if (walletApplied > 0 && total === 0) {
      await admin.from('payments').insert({
        order_id: order.id,
        reference: `GCW-FULL-${order.id.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`,
        provider: 'wallet',
        amount: 0,
        status: 'paid',
        type: 'order',
      })
      const { error: paidErr } = await admin.rpc('transition_order', {
        p_order_id: order.id,
        p_to_status: 'paid',
        p_note: 'Paid in full with GoCart wallet credit',
      })
      if (paidErr) {
        console.error('Wallet order transition failed:', paidErr.message)
        await abandon('Checkout failed: could not confirm wallet payment')
        return NextResponse.json({ error: 'Failed to create order' }, { status: 500 })
      }
      return NextResponse.json({ orderId: order.id, orderCode: order.code, paid: true })
    }

    // Partial wallet or no wallet — pay via Monnify
    const reference = `GC-${order.id.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`

    const { error: paymentErr } = await admin.from('payments').insert({
      order_id: order.id,
      reference,
      provider: 'monnify',
      amount: total,  // reduced amount after wallet deduction
      status: 'pending',
      type: 'order',
    })
    if (paymentErr) {
      console.error('Payment row insert failed:', paymentErr.message)
      await abandon('Checkout failed: payment not recorded')
      return NextResponse.json({ error: 'Payment initialisation failed' }, { status: 500 })
    }

    const monnifyRes = await initMonnifyTransaction({
      reference,
      orderId: order.id,
      amount: total / 100,
      orderCode: order.code,
      customerEmail: user.email ?? 'orders@gocartng.com',
    })

    if (!monnifyRes.checkoutUrl) {
      await abandon('Checkout failed: payment provider unavailable')
      return NextResponse.json({ error: 'Payment initialisation failed' }, { status: 500 })
    }

    return NextResponse.json({
      orderId: order.id,
      orderCode: order.code,
      checkoutUrl: monnifyRes.checkoutUrl,
    })
  } catch (err) {
    console.error('Checkout error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// In-process Monnify token cache — one auth call is reused across all concurrent
// requests until the token is 60 s from expiry, then lazily refreshed.
let _monnifyCache: { token: string; expiresAt: number } | null = null

async function getMonnifyToken(baseUrl: string, apiKey: string, secretKey: string): Promise<string | null> {
  if (_monnifyCache && _monnifyCache.expiresAt > Date.now() + 60_000) {
    return _monnifyCache.token
  }

  const encoded = Buffer.from(`${apiKey}:${secretKey}`).toString('base64')
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Authorization: `Basic ${encoded}`, 'Content-Type': 'application/json' },
  })

  if (!res.ok) {
    console.error('Monnify auth failed:', await res.text())
    return null
  }

  const { responseBody } = await res.json()
  _monnifyCache = {
    token: responseBody.accessToken,
    // expiresIn is in seconds; default to 1 h if absent
    expiresAt: Date.now() + (responseBody.expiresIn ?? 3600) * 1000,
  }
  return _monnifyCache.token
}

async function initMonnifyTransaction({
  reference,
  orderId,
  amount,
  orderCode,
  customerEmail,
}: {
  reference: string
  orderId: string
  amount: number
  orderCode: string
  customerEmail: string
}) {
  const apiKey = process.env.MONNIFY_API_KEY!
  const secretKey = process.env.MONNIFY_SECRET_KEY!
  const contractCode = process.env.MONNIFY_CONTRACT_CODE!
  const baseUrl = process.env.MONNIFY_BASE_URL!

  const accessToken = await getMonnifyToken(baseUrl, apiKey, secretKey)
  if (!accessToken) return { checkoutUrl: null }

  const txRes = await fetch(`${baseUrl}/api/v1/merchant/transactions/init-transaction`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount,
      customerName: 'Customer',
      customerEmail,
      paymentDescription: `GoCart Order ${orderCode}`,
      paymentReference: reference,
      currencyCode: 'NGN',
      contractCode,
      redirectUrl: `${process.env.NEXT_PUBLIC_APP_URL}/track/${orderId}?confirm=1`,
      paymentMethods: ['CARD', 'ACCOUNT_TRANSFER', 'USSD'],
    }),
  })

  if (!txRes.ok) {
    console.error('Monnify tx init failed:', await txRes.text())
    return { checkoutUrl: null }
  }

  const { responseBody: { checkoutUrl } } = await txRes.json()
  return { checkoutUrl }
}
