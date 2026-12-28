-- Every check raises on failure.
CREATE FUNCTION pg_temp.ok(c boolean, name text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF c IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', name; END IF; END $$;
-- Runs q as a browser user and expects it to be refused.
CREATE FUNCTION pg_temp.denied(role text, uid text, q text, name text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.uid', uid, true);
  EXECUTE format('SET LOCAL ROLE %I', role);
  BEGIN
    EXECUTE q;
  EXCEPTION WHEN insufficient_privilege THEN RESET ROLE; RETURN;
  END;
  RESET ROLE;
  RAISE EXCEPTION 'FAIL (was allowed): %', name;
END $$;
CREATE FUNCTION pg_temp.allowed(uid text, q text, n int, name text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE c int;
BEGIN
  PERFORM set_config('request.uid', uid, true);
  SET LOCAL ROLE authenticated;
  EXECUTE q; GET DIAGNOSTICS c = ROW_COUNT;
  RESET ROLE;
  IF c <> n THEN RAISE EXCEPTION 'FAIL (% rows, wanted %): %', c, n, name; END IF;
END $$;
CREATE FUNCTION pg_temp.new_order(o uuid, total int, wallet int) RETURNS void LANGUAGE sql AS $$
  INSERT INTO orders(id,code,customer_id,vendor_id,rider_id,address_zone,address_landmark,address_phone,status,subtotal,delivery_fee,service_fee,total,wallet_applied_kobo,commission_amount,rider_pay,delivery_pin)
  VALUES (o,'T-'||left(o::text,8),'00000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-00000000000c','z','l','0801','pending_payment',400000,50000,10000,total,wallet,20000,40000,'1234');
  INSERT INTO payments(order_id,reference,amount) SELECT o,'R-'||left(o::text,8),total WHERE total > 0;
$$;

BEGIN;
\set A '00000000-0000-0000-0000-00000000000a'
\set V '00000000-0000-0000-0000-00000000000b'
\set R '00000000-0000-0000-0000-00000000000c'
\set M '00000000-0000-0000-0000-00000000000d'
INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES
 (:'A','a@x.test','{"phone":"+2341"}'),(:'V','v@x.test','{"phone":"+2342"}'),(:'R','r@x.test','{"phone":"+2343"}'),(:'M','m@x.test','{"phone":"+2344","role":"admin"}');
SELECT pg_temp.ok((SELECT role='customer' FROM profiles WHERE id=:'M'),'signup metadata cannot grant admin');
UPDATE profiles SET roles='{customer,admin}' WHERE id=:'M';
UPDATE profiles SET roles='{customer,vendor}' WHERE id=:'V';
UPDATE profiles SET roles='{customer,rider}' WHERE id=:'R';
INSERT INTO riders(id) VALUES (:'R');
INSERT INTO vendors(id,owner_id,name,slug,type,is_open,payout_account_no) VALUES ('00000000-0000-0000-0000-0000000000f0',:'V','S','s','restaurant',true,'0123456789');
INSERT INTO menu_items(id,vendor_id,name,base_price,status) VALUES ('00000000-0000-0000-0000-0000000000e0','00000000-0000-0000-0000-0000000000f0','Rice',400000,'live');

-- Privileges
SELECT pg_temp.denied('authenticated',:'A',$$UPDATE profiles SET roles='{admin}' WHERE id=auth.uid()$$,'self-promote via roles');
SELECT pg_temp.denied('authenticated',:'A',$$UPDATE profiles SET role='admin' WHERE id=auth.uid()$$,'self-promote via role');
SELECT pg_temp.allowed(:'A',$$UPDATE profiles SET full_name='Ada' WHERE id=auth.uid()$$,1,'edit own name');
SELECT pg_temp.allowed(:'A',$$SELECT id FROM profiles$$,1,'customer sees only own profile');
SELECT pg_temp.allowed(:'M',$$SELECT id FROM profiles$$,4,'admin sees all profiles');
SELECT pg_temp.denied('authenticated',:'V',$$UPDATE vendors SET commission_rate=0$$,'vendor commission');
SELECT pg_temp.denied('authenticated',:'V',$$UPDATE vendors SET is_verified=true$$,'vendor self-verify');
SELECT pg_temp.allowed(:'V',$$UPDATE vendors SET is_open=true,name='Shop',payout_account_no='999' WHERE owner_id=auth.uid()$$,1,'vendor edits own shop');
SELECT pg_temp.allowed(:'M',$$UPDATE vendors SET commission_rate=0.05,is_verified=true WHERE slug='s'$$,1,'admin edits vendor');
SELECT pg_temp.denied('authenticated',:'V',$$UPDATE menu_items SET base_price=1$$,'vendor direct reprice');
SELECT pg_temp.allowed(:'V',$$UPDATE menu_items SET is_sold_out=true$$,1,'vendor marks sold out');
SELECT pg_temp.denied('authenticated',:'R',$$UPDATE riders SET is_active=false WHERE id=auth.uid()$$,'rider is_active');
SELECT pg_temp.denied(r,:'V',q,q||' as '||r) FROM unnest(ARRAY['anon','authenticated']) r, unnest(ARRAY[
  $$SELECT transition_order('00000000-0000-0000-0000-000000000001','paid')$$,
  $$SELECT write_delivery_ledger('00000000-0000-0000-0000-000000000001')$$,
  $$SELECT enqueue_notification('x')$$,
  $$SELECT confirm_payment('R',1,'{}','t')$$,
  $$SELECT reserve_order_wallet('00000000-0000-0000-0000-000000000001')$$,
  $$SELECT * FROM claim_payout('vendor','00000000-0000-0000-0000-00000000000b','x',1)$$,
  $$SELECT wallet_balance('00000000-0000-0000-0000-00000000000a')$$,
  $$SELECT delivery_pin FROM orders$$,
  $$SELECT payout_account_no FROM vendors$$,
  $$SELECT payout_account_no FROM riders$$]) q;
SELECT pg_temp.allowed(:'A',$$SELECT id,name,is_open FROM vendors$$,1,'public vendor columns');
SET LOCAL ROLE service_role; SELECT count(delivery_pin) FROM orders \g /dev/null
RESET ROLE;

-- Paid order, delivered once
SELECT pg_temp.new_order('10000000-0000-0000-0000-000000000000',460000,0);
SELECT pg_temp.ok(confirm_payment('nope',1,'{}','t')='not_found','unknown reference');
SELECT pg_temp.ok(confirm_payment('R-10000000',1,'{}','t')='underpaid','underpaid');
SELECT pg_temp.ok(confirm_payment('R-10000000',460000,'{}','t')='paid','paid');
SELECT pg_temp.ok(confirm_payment('R-10000000',460000,'{}','t')='already','repeat webhook');
SELECT transition_order('10000000-0000-0000-0000-000000000000',s::order_status) FROM unnest(ARRAY['accepted','ready','picked_up','delivered']) s \g /dev/null
DO $$ BEGIN PERFORM write_delivery_ledger('10000000-0000-0000-0000-000000000000'); RAISE EXCEPTION 'FAIL: duplicate earnings'; EXCEPTION WHEN unique_violation THEN NULL; END $$;

-- Payout can be claimed once
SELECT pg_temp.ok((SELECT total=380000 AND entry_count=1 FROM claim_payout('vendor',:'V','P0',500000)),'below minimum reports total');
SELECT pg_temp.ok((SELECT total=380000 FROM claim_payout('vendor',:'V','P1',50000)),'first claim, minimum left it untouched');
SELECT pg_temp.ok((SELECT total=0 FROM claim_payout('vendor',:'V','P2',50000)),'second claim gets nothing');

-- Wallet credit: reserved once, released on expiry, cannot be spent twice
INSERT INTO ledger_entries(party_type,party_id,amount,kind) VALUES ('customer',:'A',100000,'topup');
SELECT pg_temp.new_order('20000000-0000-0000-0000-000000000000',360000,100000);
SELECT pg_temp.new_order('30000000-0000-0000-0000-000000000000',360000,100000);
SELECT pg_temp.ok(reserve_order_wallet('20000000-0000-0000-0000-000000000000'),'reserve');
SELECT pg_temp.ok(reserve_order_wallet('20000000-0000-0000-0000-000000000000'),'reserve is idempotent');
SELECT pg_temp.ok(NOT reserve_order_wallet('30000000-0000-0000-0000-000000000000'),'same credit twice');
SELECT pg_temp.ok(wallet_balance(:'A')=0,'credit held');
SELECT transition_order('20000000-0000-0000-0000-000000000000','expired') \g /dev/null
SELECT transition_order('30000000-0000-0000-0000-000000000000','expired') \g /dev/null
SELECT pg_temp.ok(wallet_balance(:'A')=100000,'credit released once');

-- Late payment is credited, once
SELECT pg_temp.ok(confirm_payment('R-20000000',360000,'{}','t')='credited','late payment');
SELECT pg_temp.ok(confirm_payment('R-20000000',360000,'{}','t')='already','late payment repeat');
SELECT pg_temp.ok(wallet_balance(:'A')=460000,'late payment credited once');

-- Part-wallet order, paid then cancelled, returns everything
SELECT pg_temp.new_order('40000000-0000-0000-0000-000000000000',360000,100000);
SELECT pg_temp.ok(reserve_order_wallet('40000000-0000-0000-0000-000000000000'),'reserve 2');
SELECT pg_temp.ok(confirm_payment('R-40000000',360000,'{}','t')='paid','part-wallet paid');
SELECT pg_temp.ok(wallet_balance(:'A')=360000,'credit spent');
SELECT transition_order('40000000-0000-0000-0000-000000000000','cancelled') \g /dev/null
SELECT pg_temp.ok(wallet_balance(:'A')=820000,'full refund');

-- Top-up
INSERT INTO payments(reference,amount,type,topup_user_id) VALUES ('TU',50000,'wallet_topup',:'A');
SELECT pg_temp.ok(confirm_payment('TU',50000,'{}','t')='topup','topup');
SELECT pg_temp.ok(confirm_payment('TU',50000,'{}','t')='already','topup repeat');
SELECT pg_temp.ok(wallet_balance(:'A')=870000,'topup once');

-- Notifications still fire
SELECT pg_temp.ok((SELECT count(*)=2 FROM notifications WHERE event='receipt' AND channel='email'),'receipts');
SELECT pg_temp.ok((SELECT count(*)=1 FROM notifications WHERE event='cancelled_refund'),'refund email only for paid orders');
SELECT pg_temp.ok((SELECT count(*)=1 FROM notifications WHERE event='late_payment_credit'),'late payment email');
ROLLBACK;
\echo all database tests passed
