-- ============================================================
-- 055 – Hide delivery PINs and bank details from browser roles
--
-- Run AFTER deploying the app version that ships with it: from here on,
-- select('*') on these tables fails for anon / authenticated.
--
-- NEW COLUMNS on orders, vendors or riders are hidden from the browser until
-- granted:  GRANT SELECT (new_column) ON orders TO anon, authenticated;
-- ============================================================
DO $$
DECLARE
  t record;
  cols text;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('orders',  ARRAY['delivery_pin']),
    ('vendors', ARRAY['payout_bank', 'payout_bank_code', 'payout_account_no', 'payout_account_name']),
    ('riders',  ARRAY['payout_bank', 'payout_bank_code', 'payout_account_no', 'payout_account_name'])
  ) AS x(tbl, hidden)
  LOOP
    SELECT string_agg(quote_ident(column_name), ', ') INTO cols
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = t.tbl AND column_name <> ALL (t.hidden);

    EXECUTE format('REVOKE SELECT ON public.%I FROM PUBLIC, anon, authenticated', t.tbl);
    EXECUTE format('GRANT SELECT (%s) ON public.%I TO anon, authenticated', cols, t.tbl);
  END LOOP;
END $$;
