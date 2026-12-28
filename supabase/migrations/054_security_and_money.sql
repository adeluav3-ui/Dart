-- ============================================================
-- 054 – Security hardening and atomic money operations
--
-- Safe to run while the previous app version is still live.
--   1. Browser roles can no longer change privileged columns
--   2. Internal functions are callable by the server only
--   3. One earning per party per order
--   4. Wallet credit is reserved at checkout, released if unpaid
--   5. Payments are confirmed atomically; late payments are credited
--   6. Payouts are claimed before money is sent
-- ============================================================

-- ── 0. Column that 017 defines but production never received ──
ALTER TABLE riders ADD COLUMN IF NOT EXISTS bike_plate text;

-- ── 1. Privileged columns ─────────────────────────────────────
CREATE OR REPLACE FUNCTION is_admin()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = 'admin');
$$;

-- These guards are SECURITY INVOKER on purpose: current_user is the browser
-- role for direct API calls, and service_role / postgres for server code.
CREATE OR REPLACE FUNCTION guard_profile_columns()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated')
     AND (NEW.id, NEW.role, NEW.roles) IS DISTINCT FROM (OLD.id, OLD.role, OLD.roles) THEN
    RAISE EXCEPTION 'Not allowed to change account roles' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a_guard_profile_columns ON profiles;
CREATE TRIGGER a_guard_profile_columns
  BEFORE UPDATE ON profiles
  FOR EACH ROW EXECUTE FUNCTION guard_profile_columns();

CREATE OR REPLACE FUNCTION guard_vendor_columns()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') AND NOT is_admin()
     AND (NEW.id, NEW.owner_id, NEW.slug, NEW.type, NEW.is_verified, NEW.is_active,
          NEW.commission_rate, NEW.rating_avg, NEW.rating_count)
         IS DISTINCT FROM
         (OLD.id, OLD.owner_id, OLD.slug, OLD.type, OLD.is_verified, OLD.is_active,
          OLD.commission_rate, OLD.rating_avg, OLD.rating_count) THEN
    RAISE EXCEPTION 'Only GoCart admins can change this shop setting' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a_guard_vendor_columns ON vendors;
CREATE TRIGGER a_guard_vendor_columns
  BEFORE UPDATE ON vendors
  FOR EACH ROW EXECUTE FUNCTION guard_vendor_columns();

CREATE OR REPLACE FUNCTION guard_rider_columns()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') AND NOT is_admin()
     AND (NEW.id, NEW.is_active, NEW.notes) IS DISTINCT FROM (OLD.id, OLD.is_active, OLD.notes) THEN
    RAISE EXCEPTION 'Only GoCart admins can change this rider setting' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a_guard_rider_columns ON riders;
CREATE TRIGGER a_guard_rider_columns
  BEFORE UPDATE ON riders
  FOR EACH ROW EXECUTE FUNCTION guard_rider_columns();

-- Vendors must go through the API (banned words, price cap) to publish or reprice.
CREATE OR REPLACE FUNCTION guard_menu_item_columns()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') AND NOT is_admin() THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.status = 'live' THEN
        RAISE EXCEPTION 'Items must be submitted before going live' USING ERRCODE = '42501';
      END IF;
    ELSIF (NEW.vendor_id, NEW.status, NEW.base_price)
          IS DISTINCT FROM (OLD.vendor_id, OLD.status, OLD.base_price) THEN
      RAISE EXCEPTION 'Items must be submitted before going live' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS a_guard_menu_item_columns ON menu_items;
CREATE TRIGGER a_guard_menu_item_columns
  BEFORE INSERT OR UPDATE ON menu_items
  FOR EACH ROW EXECUTE FUNCTION guard_menu_item_columns();

-- Admin screens read and edit these from the browser; the policies were missing.
DROP POLICY IF EXISTS "Admins can read profiles" ON profiles;
CREATE POLICY "Admins can read profiles" ON profiles FOR SELECT USING (is_admin());
DROP POLICY IF EXISTS "Admins can update profiles" ON profiles;
CREATE POLICY "Admins can update profiles" ON profiles FOR UPDATE USING (is_admin());
DROP POLICY IF EXISTS "Admins manage menu items" ON menu_items;
CREATE POLICY "Admins manage menu items" ON menu_items FOR ALL USING (is_admin()) WITH CHECK (is_admin());

-- Reviews: only for your own delivered order, against that order's vendor.
DROP POLICY IF EXISTS "Customers can insert own review" ON reviews;
CREATE POLICY "Customers can insert own review" ON reviews FOR INSERT WITH CHECK (
  auth.uid() = customer_id
  AND EXISTS (
    SELECT 1 FROM orders o
    WHERE o.id = order_id
      AND o.customer_id = auth.uid()
      AND o.vendor_id = reviews.vendor_id
      AND o.status = 'delivered'
  )
);

-- ── 3. One earning per party per order ────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_earning_per_party
  ON ledger_entries (order_id, party_type)
  WHERE kind = 'earning' AND order_id IS NOT NULL;

-- ── 4. Wallet reservation ─────────────────────────────────────
CREATE OR REPLACE FUNCTION wallet_balance(p_user_id uuid)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(SUM(CASE
    WHEN kind::text IN ('refund', 'topup')     THEN amount
    WHEN kind::text IN ('payout', 'adjustment') THEN -amount
    ELSE 0 END), 0)
  FROM ledger_entries
  WHERE party_id = p_user_id AND party_type = 'customer';
$$;

-- Debits orders.wallet_applied_kobo. Returns false if the credit is gone.
CREATE OR REPLACE FUNCTION reserve_order_wallet(p_order_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order orders;
BEGIN
  SELECT * INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.status <> 'pending_payment' THEN RETURN false; END IF;
  IF v_order.wallet_applied_kobo <= 0 THEN RETURN true; END IF;

  -- One reservation at a time per customer
  PERFORM 1 FROM profiles WHERE id = v_order.customer_id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM ledger_entries
             WHERE order_id = p_order_id AND party_type = 'customer' AND kind = 'adjustment') THEN
    RETURN true;
  END IF;
  IF wallet_balance(v_order.customer_id) < v_order.wallet_applied_kobo THEN RETURN false; END IF;

  INSERT INTO ledger_entries (order_id, party_type, party_id, amount, kind, note)
  VALUES (p_order_id, 'customer', v_order.customer_id, v_order.wallet_applied_kobo,
          'adjustment', 'Wallet credit applied at checkout');
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION transition_order(
  p_order_id  uuid,
  p_to_status order_status,
  p_actor_id  uuid DEFAULT null,
  p_note      text DEFAULT null,
  p_prep_mins int  DEFAULT null
)
RETURNS orders LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order       orders;
  v_from_status order_status;
  v_allowed     boolean := false;
  v_reserved    bigint;
BEGIN
  SELECT * INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found: %', p_order_id;
  END IF;

  v_from_status := v_order.status;

  v_allowed := CASE
    WHEN v_order.status = 'pending_payment' AND p_to_status = 'paid'      THEN true
    WHEN v_order.status = 'pending_payment' AND p_to_status = 'expired'   THEN true
    WHEN v_order.status = 'pending_payment' AND p_to_status = 'cancelled' THEN true
    WHEN v_order.status = 'paid'            AND p_to_status = 'accepted'  THEN true
    WHEN v_order.status = 'paid'            AND p_to_status = 'cancelled' THEN true
    WHEN v_order.status = 'accepted'        AND p_to_status = 'ready'     THEN true
    WHEN v_order.status = 'accepted'        AND p_to_status = 'cancelled' THEN true
    WHEN v_order.status = 'ready'           AND p_to_status = 'picked_up' THEN true
    WHEN v_order.status = 'picked_up'       AND p_to_status = 'delivered' THEN true
    ELSE false
  END;

  IF NOT v_allowed THEN
    RAISE EXCEPTION 'Invalid transition: % -> %', v_order.status, p_to_status;
  END IF;

  UPDATE orders SET
    status       = p_to_status,
    prep_mins    = COALESCE(p_prep_mins, prep_mins),
    paid_at      = CASE WHEN p_to_status = 'paid'      THEN now() ELSE paid_at      END,
    accepted_at  = CASE WHEN p_to_status = 'accepted'  THEN now() ELSE accepted_at  END,
    ready_at     = CASE WHEN p_to_status = 'ready'     THEN now() ELSE ready_at     END,
    picked_up_at = CASE WHEN p_to_status = 'picked_up' THEN now() ELSE picked_up_at END,
    delivered_at = CASE WHEN p_to_status = 'delivered' THEN now() ELSE delivered_at END
  WHERE id = p_order_id
  RETURNING * INTO v_order;

  INSERT INTO order_events (order_id, from_status, to_status, actor_id, note)
  VALUES (p_order_id, v_from_status, p_to_status, p_actor_id, p_note);

  IF p_to_status = 'delivered' THEN
    PERFORM write_delivery_ledger(p_order_id);
  END IF;

  -- Never paid: give back wallet credit that was reserved at checkout.
  IF v_from_status = 'pending_payment' AND p_to_status IN ('expired', 'cancelled') THEN
    SELECT COALESCE(SUM(amount), 0) INTO v_reserved
    FROM ledger_entries
    WHERE order_id = p_order_id AND party_type = 'customer' AND kind = 'adjustment';

    IF v_reserved > 0 THEN
      INSERT INTO ledger_entries (order_id, party_type, party_id, amount, kind, note)
      VALUES (p_order_id, 'customer', v_order.customer_id, v_reserved, 'refund',
              'Order not completed — wallet credit returned');
    END IF;
  END IF;

  -- Paid, then cancelled: refund the full order cost to the wallet.
  -- orders.total excludes wallet credit, so add wallet_applied_kobo back.
  IF p_to_status = 'cancelled' AND v_from_status IN ('paid', 'accepted') THEN
    INSERT INTO ledger_entries (order_id, party_type, party_id, amount, kind, note)
    VALUES (
      p_order_id, 'customer', v_order.customer_id,
      v_order.total + COALESCE(v_order.wallet_applied_kobo, 0),
      'refund',
      CASE WHEN p_actor_id IS NULL THEN 'Auto-cancelled: no vendor response'
           ELSE 'Order cancelled — full refund' END
    );
    UPDATE payments SET status = 'refunded' WHERE order_id = p_order_id AND status = 'paid';
  END IF;

  RETURN v_order;
END;
$$;

-- ── 5. Payment confirmation ───────────────────────────────────
-- Used by both the webhook and verify-payment, in any order, any number of times.
-- Returns: not_found | underpaid | already | paid | topup | credited
CREATE OR REPLACE FUNCTION confirm_payment(
  p_reference   text,
  p_paid_kobo   bigint,
  p_raw         jsonb,
  p_transaction text
)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order_id uuid;
  v_status   order_status;
  v_customer uuid;
  v_code     text;
  v_email    text;
  v_payment  payments;
BEGIN
  SELECT order_id INTO v_order_id FROM payments WHERE reference = p_reference;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;

  -- Lock order before payment, the same sequence transition_order uses
  IF v_order_id IS NOT NULL THEN
    SELECT status, customer_id, code INTO v_status, v_customer, v_code
    FROM orders WHERE id = v_order_id FOR UPDATE;
  END IF;
  SELECT * INTO v_payment FROM payments WHERE reference = p_reference FOR UPDATE;

  IF v_payment.status = 'refunded' THEN RETURN 'already'; END IF;

  IF v_payment.status = 'paid' THEN
    IF v_status = 'pending_payment' THEN
      PERFORM transition_order(v_order_id, 'paid', null, 'Payment already confirmed — recovered');
      RETURN 'paid';
    END IF;
    RETURN 'already';
  END IF;

  IF p_paid_kobo IS NULL OR p_paid_kobo < v_payment.amount THEN RETURN 'underpaid'; END IF;

  UPDATE payments SET status = 'paid', raw_webhook = p_raw WHERE id = v_payment.id;

  IF v_payment.type = 'wallet_topup' THEN
    IF v_payment.topup_user_id IS NULL THEN
      RAISE EXCEPTION 'Top-up % has no owner', p_reference;
    END IF;
    INSERT INTO ledger_entries (order_id, party_type, party_id, amount, kind, note)
    VALUES (null, 'customer', v_payment.topup_user_id, v_payment.amount, 'topup',
            'Wallet top-up · ' || COALESCE(p_transaction, ''));
    RETURN 'topup';
  END IF;

  IF v_status = 'pending_payment' THEN
    PERFORM transition_order(v_order_id, 'paid', null, 'Monnify: ' || COALESCE(p_transaction, ''));
    RETURN 'paid';
  END IF;

  -- The order has expired, been cancelled, or was already paid another way.
  -- The customer's money is real, so it goes to their wallet.
  INSERT INTO ledger_entries (order_id, party_type, party_id, amount, kind, note)
  VALUES (v_order_id, 'customer', v_customer, v_payment.amount, 'refund',
          'Payment arrived after order closed — credited to wallet');
  UPDATE payments SET status = 'refunded' WHERE id = v_payment.id;

  SELECT email INTO v_email FROM auth.users WHERE id = v_customer;
  BEGIN
    PERFORM enqueue_notification(
      p_event             := 'late_payment_credit',
      p_order_id          := v_order_id,
      p_recipient_user_id := v_customer,
      p_recipient_email   := v_email,
      p_recipient_role    := 'customer',
      p_channel           := 'email',
      p_title             := 'Your payment was added to your wallet',
      p_body              := 'Your payment for order ' || v_code || ' arrived after the order had closed, so the full amount is now in your GoCart wallet. You can use it on your next order.',
      p_email_subject     := 'Order ' || v_code || ': payment added to your wallet',
      p_url               := '/wallet',
      p_dedupe_key        := 'late_payment:' || p_reference
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'late payment notification failed: %', SQLERRM;
  END;
  RETURN 'credited';
END;
$$;

-- ── 6. Payout claim ───────────────────────────────────────────
-- Tags unsettled earnings with p_reference and returns their total.
-- Returns less than p_min and tags nothing when below the minimum.
CREATE OR REPLACE FUNCTION claim_payout(
  p_party_type ledger_party,
  p_party_id   uuid,
  p_reference  text,
  p_min        bigint
)
RETURNS TABLE (total bigint, entry_count int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_ids uuid[];
BEGIN
  PERFORM 1 FROM profiles WHERE id = p_party_id FOR UPDATE;

  SELECT array_agg(id), COALESCE(SUM(amount), 0), count(*)::int
  INTO v_ids, total, entry_count
  FROM ledger_entries
  WHERE party_type = p_party_type AND party_id = p_party_id
    AND kind = 'earning' AND settled_at IS NULL AND payout_ref IS NULL;

  IF total >= p_min AND total > 0 THEN
    UPDATE ledger_entries SET payout_ref = p_reference WHERE id = ANY (v_ids);
  END IF;
  RETURN NEXT;
END;
$$;

-- ── 2. Server-only functions (last, so it covers the new ones) ─
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('transition_order', 'write_delivery_ledger', 'enqueue_notification',
                        'generate_order_code', 'wallet_balance', 'reserve_order_wallet',
                        'confirm_payment', 'claim_payout')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
ALTER FUNCTION write_delivery_ledger(uuid) SET search_path = public;
REVOKE EXECUTE ON FUNCTION update_vendor_rating(uuid) FROM PUBLIC, anon;

-- ── 7. Order notifications ────────────────────────────────────
-- Same as 041, except: item options now show in emails (the snapshot key is
-- option_name), and unpaid cancelled orders no longer send a refund message.
CREATE OR REPLACE FUNCTION _notify_on_order_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order        orders;
  v_vendor       vendors;
  v_rider        profiles;
  v_items        jsonb;
  v_dlabel       text;
  v_fname        text;
  v_email        text;
  v_vendor_email text;
  v_refund_amount int;
BEGIN
  IF NEW.to_status NOT IN ('paid', 'picked_up', 'delivered', 'cancelled') THEN
    RETURN NEW;
  END IF;

  BEGIN

    SELECT * INTO v_order  FROM orders  WHERE id = NEW.order_id;
    SELECT * INTO v_vendor FROM vendors WHERE id = v_order.vendor_id;

    SELECT email INTO v_email        FROM auth.users WHERE id = v_order.customer_id;
    SELECT email INTO v_vendor_email FROM auth.users WHERE id = v_vendor.owner_id;

    v_dlabel := CONCAT_WS(', ',
      NULLIF(TRIM(COALESCE(v_order.area_name, v_order.address_zone, '')), ''),
      NULLIF(TRIM(COALESCE(v_order.address_landmark, '')), '')
    );

    SELECT jsonb_agg(
      jsonb_build_object(
        'name',       oi.name_snapshot,
        'qty',        oi.qty,
        'options',    CASE
                        WHEN oi.options_snapshot IS NOT NULL
                          AND jsonb_typeof(oi.options_snapshot) = 'array'
                          AND jsonb_array_length(oi.options_snapshot) > 0
                        THEN (SELECT string_agg(COALESCE(o->>'option_name', o->>'name'), ', ')
                              FROM jsonb_array_elements(oi.options_snapshot) o)
                        ELSE NULL
                      END,
        'line_total', oi.line_total
      )
    ) INTO v_items
    FROM order_items oi
    WHERE oi.order_id = NEW.order_id;

    -- ── paid ──────────────────────────────────────────────────────
    IF NEW.to_status = 'paid' THEN

      PERFORM enqueue_notification(
        p_event             := 'receipt',
        p_order_id          := NEW.order_id,
        p_recipient_user_id := v_order.customer_id,
        p_recipient_email   := v_email,
        p_recipient_role    := 'customer',
        p_channel           := 'email',
        p_title             := 'Order confirmed',
        p_body              := 'Your order ' || v_order.code || ' is confirmed.',
        p_url               := '/track/' || v_order.id::text,
        p_email_subject     := 'Order ' || v_order.code || ' confirmed',
        p_email_template    := 'receipt',
        p_payload           := jsonb_build_object(
          'order_code',     v_order.code,
          'vendor_name',    COALESCE(v_vendor.name, ''),
          'items',          COALESCE(v_items, '[]'::jsonb),
          'subtotal',       v_order.subtotal,
          'delivery_fee',   v_order.delivery_fee,
          'service_fee',    v_order.service_fee,
          'total',          v_order.total,
          'delivery_label', v_dlabel,
          'order_id',       v_order.id::text
        ),
        p_dedupe_key        := 'receipt:' || NEW.order_id
      );

      PERFORM enqueue_notification(
        p_event             := 'receipt',
        p_order_id          := NEW.order_id,
        p_recipient_user_id := v_order.customer_id,
        p_recipient_role    := 'customer',
        p_channel           := 'push',
        p_title             := 'Order confirmed',
        p_body              := v_order.code || ' from ' || COALESCE(v_vendor.name, 'your vendor') || ' is confirmed.',
        p_url               := '/track/' || v_order.id::text,
        p_dedupe_key        := 'receipt_push:' || NEW.order_id
      );

      PERFORM enqueue_notification(
        p_event             := 'vendor_new_order',
        p_order_id          := NEW.order_id,
        p_recipient_user_id := v_vendor.owner_id,
        p_recipient_role    := 'vendor',
        p_channel           := 'push',
        p_title             := 'New order!',
        p_body              := v_order.code,
        p_url               := '/vendor',
        p_dedupe_key        := 'vendor_new_order:' || NEW.order_id
      );

      IF v_vendor_email IS NOT NULL THEN
        PERFORM enqueue_notification(
          p_event             := 'vendor_new_order',
          p_order_id          := NEW.order_id,
          p_recipient_user_id := v_vendor.owner_id,
          p_recipient_email   := v_vendor_email,
          p_recipient_role    := 'vendor',
          p_channel           := 'email',
          p_title             := 'New order: ' || v_order.code,
          p_body              := 'A new paid order has come in.',
          p_url               := '/vendor',
          p_email_subject     := 'New order: ' || v_order.code,
          p_email_template    := 'vendor_new_order',
          p_payload           := jsonb_build_object(
            'order_code',     v_order.code,
            'items',          COALESCE(v_items, '[]'::jsonb),
            'subtotal',       v_order.subtotal,
            'total',          v_order.total,
            'delivery_label', v_dlabel,
            'phone',          COALESCE(v_order.address_phone, ''),
            'order_id',       v_order.id::text
          ),
          p_dedupe_key        := 'vendor_new_order_email:' || NEW.order_id
        );
      END IF;

    -- ── picked_up ─────────────────────────────────────────────────
    ELSIF NEW.to_status = 'picked_up' THEN

      SELECT * INTO v_rider FROM profiles WHERE id = v_order.rider_id;
      v_fname := split_part(COALESCE(v_rider.full_name, 'Your rider'), ' ', 1);

      PERFORM enqueue_notification(
        p_event             := 'on_the_way',
        p_order_id          := NEW.order_id,
        p_recipient_user_id := v_order.customer_id,
        p_recipient_email   := v_email,
        p_recipient_role    := 'customer',
        p_channel           := 'email',
        p_title             := 'Your order is on the way',
        p_body              := v_fname || ' has your order and is on the way.',
        p_url               := '/track/' || v_order.id::text,
        p_email_subject     := 'Your order ' || v_order.code || ' is on the way',
        p_email_template    := 'on_the_way',
        p_payload           := jsonb_build_object(
          'order_code',       v_order.code,
          'rider_first_name', v_fname,
          'rider_phone',      COALESCE(v_rider.phone, ''),
          'pin',              COALESCE(v_order.delivery_pin, ''),
          'delivery_label',   v_dlabel,
          'order_id',         v_order.id::text
        ),
        p_dedupe_key        := 'on_the_way:' || NEW.order_id
      );

      PERFORM enqueue_notification(
        p_event             := 'on_the_way',
        p_order_id          := NEW.order_id,
        p_recipient_user_id := v_order.customer_id,
        p_recipient_role    := 'customer',
        p_channel           := 'push',
        p_title             := 'On the way!',
        p_body              := v_fname || ' has your order and is coming to you.',
        p_url               := '/track/' || v_order.id::text,
        p_dedupe_key        := 'on_the_way_push:' || NEW.order_id
      );

    -- ── delivered ─────────────────────────────────────────────────
    ELSIF NEW.to_status = 'delivered' THEN

      PERFORM enqueue_notification(
        p_event             := 'delivered',
        p_order_id          := NEW.order_id,
        p_recipient_user_id := v_order.customer_id,
        p_recipient_email   := v_email,
        p_recipient_role    := 'customer',
        p_channel           := 'email',
        p_title             := 'Delivered!',
        p_body              := 'Your order ' || v_order.code || ' has been delivered.',
        p_url               := '/rate/' || v_order.id::text,
        p_email_subject     := 'Order ' || v_order.code || ' delivered — how was it?',
        p_email_template    := 'delivered',
        p_payload           := jsonb_build_object(
          'order_code',   v_order.code,
          'vendor_name',  COALESCE(v_vendor.name, ''),
          'items',        COALESCE(v_items, '[]'::jsonb),
          'subtotal',     v_order.subtotal,
          'delivery_fee', v_order.delivery_fee,
          'service_fee',  v_order.service_fee,
          'total',        v_order.total,
          'delivered_at', to_char(now() AT TIME ZONE 'Africa/Lagos', 'HH12:MI AM'),
          'order_id',     v_order.id::text
        ),
        p_dedupe_key        := 'delivered:' || NEW.order_id
      );

      PERFORM enqueue_notification(
        p_event             := 'delivered',
        p_order_id          := NEW.order_id,
        p_recipient_user_id := v_order.customer_id,
        p_recipient_role    := 'customer',
        p_channel           := 'push',
        p_title             := 'Delivered!',
        p_body              := v_order.code || ' has been delivered. Enjoy!',
        p_url               := '/rate/' || v_order.id::text,
        p_dedupe_key        := 'delivered_push:' || NEW.order_id
      );

    -- ── cancelled ─────────────────────────────────────────────────
    -- Only orders that had been paid for get a refund message.
    ELSIF NEW.to_status = 'cancelled' AND NEW.from_status IN ('paid', 'accepted') THEN

      -- True refund amount = Monnify portion + any wallet credit used at checkout
      v_refund_amount := v_order.total + COALESCE(v_order.wallet_applied_kobo, 0);

      PERFORM enqueue_notification(
        p_event             := 'cancelled_refund',
        p_order_id          := NEW.order_id,
        p_recipient_user_id := v_order.customer_id,
        p_recipient_email   := v_email,
        p_recipient_role    := 'customer',
        p_channel           := 'email',
        p_title             := 'Order cancelled',
        p_body              := 'Your order ' || v_order.code || ' was cancelled.',
        p_url               := '/track/' || v_order.id::text,
        p_email_subject     := 'Order ' || v_order.code || ' was cancelled',
        p_email_template    := 'cancelled_refund',
        p_payload           := jsonb_build_object(
          'order_code',         v_order.code,
          'vendor_name',        COALESCE(v_vendor.name, ''),
          'amount',             v_refund_amount,
          'refund_destination', 'wallet',
          'order_id',           v_order.id::text
        ),
        p_dedupe_key        := 'cancelled_refund:' || NEW.order_id
      );

      -- Auto-cancel (actor_id NULL) → notify vendor they missed an order
      IF NEW.actor_id IS NULL AND v_vendor_email IS NOT NULL THEN
        PERFORM enqueue_notification(
          p_event             := 'vendor_missed',
          p_order_id          := NEW.order_id,
          p_recipient_user_id := v_vendor.owner_id,
          p_recipient_email   := v_vendor_email,
          p_recipient_role    := 'vendor',
          p_channel           := 'email',
          p_title             := 'Order timed out',
          p_body              := 'Order ' || v_order.code || ' was auto-cancelled.',
          p_email_subject     := 'Order ' || v_order.code || ' timed out',
          p_email_template    := 'vendor_missed',
          p_payload           := jsonb_build_object(
            'order_code',       v_order.code,
            'vendor_name',      COALESCE(v_vendor.name, ''),
            'auto_rejected_at', to_char(now() AT TIME ZONE 'Africa/Lagos', 'DD Mon YYYY, HH12:MI AM')
          ),
          p_dedupe_key        := 'vendor_missed:' || NEW.order_id
        );
      END IF;

    END IF;

  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '_notify_on_order_event failed for order %, status %: %',
      NEW.order_id, NEW.to_status, SQLERRM;
  END;

  RETURN NEW;
END;
$$;
