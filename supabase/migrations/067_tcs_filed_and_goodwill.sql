-- 067_tcs_filed_and_goodwill.sql
--
-- Two things the owner must be able to do on screen (23 Dec 2026):
--   * tcs_filed: the GST TCS Myntra filed for a month, as he reads it in GSTR-2A (TCS Credits). The books carry exactly that figure: what the
--     payouts already booked is topped up (or taken back) by one journal in the Tally file. Myntra files what it packed in the month less what
--     it marked returned or RTO in that month, by its own dates, which the ERP cannot reproduce order by order: the filed figure is the truth.
--   * ledger_goodwill_record: store credit a customer got beyond what they were due, approved as goodwill (ledger_adjustments, migration 018).
--     It records only the exact difference the ledger is flagging on that order.
-- Safe to run twice.

CREATE TABLE IF NOT EXISTS public.tcs_filed (
  month           text          PRIMARY KEY CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  amount          numeric(12,2) NOT NULL CHECK (amount >= 0),
  updated_by_name text,
  updated_at      timestamptz   NOT NULL DEFAULT now()
);
ALTER TABLE public.tcs_filed ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "admin read" ON public.tcs_filed;
CREATE POLICY "admin read" ON public.tcs_filed FOR SELECT TO authenticated USING (public.finance_admin());
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.tcs_filed FROM anon, authenticated;

-- An empty amount takes the month's figure away.
CREATE OR REPLACE FUNCTION public.tcs_filed_set(p_month text, p_amount numeric)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_user text;
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  IF p_month IS NULL OR p_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN RAISE EXCEPTION 'choose the month'; END IF;
  IF p_amount IS NULL THEN DELETE FROM tcs_filed WHERE month = p_month; RETURN; END IF;
  IF p_amount < 0 OR p_amount > 10000000 THEN RAISE EXCEPTION 'that is not a TCS figure'; END IF;
  SELECT coalesce(NULLIF(username, ''), name, 'user') INTO v_user FROM user_profiles WHERE id = auth.uid();
  INSERT INTO tcs_filed (month, amount, updated_by_name) VALUES (p_month, round(p_amount, 2), v_user)
  ON CONFLICT (month) DO UPDATE SET amount = EXCLUDED.amount, updated_by_name = EXCLUDED.updated_by_name, updated_at = now();
END $$;

CREATE OR REPLACE FUNCTION public.ledger_goodwill_record(p_order text)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_user text; v_extra numeric(12,2);
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  SELECT (e ->> 'amount')::numeric INTO v_extra FROM ledger_orders o, jsonb_array_elements(o.exceptions) e
   WHERE o.order_name = p_order AND e ->> 'type' = 'store_credit_differs' AND (e ->> 'amount')::numeric > 0 LIMIT 1;
  IF v_extra IS NULL THEN RAISE EXCEPTION 'order % has no extra store credit to record', p_order; END IF;
  SELECT coalesce(NULLIF(username, ''), name, 'user') INTO v_user FROM user_profiles WHERE id = auth.uid();
  INSERT INTO ledger_adjustments (order_name, kind, amount, reason, approved_by)
  VALUES (p_order, 'goodwill_credit', v_extra, 'Extra store credit left with the customer', v_user || ' on the Ledger page')
  ON CONFLICT (order_name, kind) DO UPDATE SET amount = EXCLUDED.amount, reason = EXCLUDED.reason, approved_by = EXCLUDED.approved_by, created_at = now();
  RETURN v_extra;
END $$;

REVOKE EXECUTE ON FUNCTION public.tcs_filed_set(text, numeric), public.ledger_goodwill_record(text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.tcs_filed_set(text, numeric), public.ledger_goodwill_record(text) TO authenticated;
