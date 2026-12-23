-- 066_finance_buckets_own_entries.sql
--
-- The owner, 23 Dec 2026: whatever had been done for him in the database must be doable on the screen, and the ERP books everything, wholesale included.
--   * four headings (three of the accountant's ledgers, and "Personal (not a company expense)" for card charges that are not the company's);
--     a customer's own ledger is added as a heading in the database, not listed here;
--   * finance_bucket_add: a heading of his own (the Tally ledger of that name; one Tally lacks is listed to be created by the next export);
--   * finance_rule_delete: a saved payee rule can be removed;
--   * a payment from the company bank can no longer be filed where it makes no entry (only a returned or reversed pair): the bank would not agree;
--   * manual_entries: his own journals and wholesale sale invoices, which join the month's Tally file;
--   * note words "shipping" (Velocity wallet) and "packaging" (Packaging Expenses), and the two payee rules that would contradict them.
-- The list below is BUCKETS in supabase/functions/_shared/bank-match.ts (bank-match.test.ts checks they are the same). Safe to run twice.

CREATE TEMP TABLE new_buckets (name text PRIMARY KEY, kind text NOT NULL, needs_bill boolean NOT NULL, note text NOT NULL, sort integer NOT NULL) ON COMMIT DROP;
INSERT INTO new_buckets (name, kind, needs_bill, note, sort) VALUES
  ('Marketing Expenses', 'expense', true, 'Advertising other than Meta', 10),
  ('Salary Payable', 'liability', false, 'Staff salary: the expense is your month-end journal, each payment settles it', 20),
  ('Director Salary Payable- Rohan Tuteja', 'liability', false, '₹50,000 a month', 30),
  ('Director Salary Payable- Adrija Halder', 'liability', false, '₹50,000 a month', 40),
  ('Staff Welfare Expenses', 'expense', false, '', 50),
  ('Labour Charges', 'expense', false, 'Karigar piece-rate, cutting, marker', 60),
  ('Rent Payable', 'liability', false, 'Rent to the Sector 63 landlord: the expense is your month-end journal to Rent Sector 63 Noida', 70),
  ('Rent - Director Resident', 'expense', false, '', 80),
  ('Software Expenses @ 18%', 'expense', true, 'Software with a GST invoice', 90),
  ('Software Expenses', 'expense', false, 'No GST invoice, or foreign (ChatGPT, Claude)', 100),
  ('Subscription Charges', 'expense', false, '', 110),
  ('Apps Charges', 'expense', false, '', 120),
  ('Payment Gateway Expenses', 'expense', true, 'Only fees paid outside a GoKwik payout; payout fees come from the order ledger', 130),
  ('Shipping Expenses @ 18%', 'expense', true, '', 140),
  ('Fabric and Consumbale', 'expense', false, 'Petty fabric, trims, zippers under ₹5,000', 150),
  ('Packaging Expenses', 'expense', false, '', 160),
  ('Travelling Expenses', 'expense', false, '', 170),
  ('Car Fuel Expenses', 'expense', false, 'Fuel', 180),
  ('CAR SERVICE EXPENSES', 'expense', false, '', 190),
  ('Repair & Maintenance', 'expense', false, '', 200),
  ('MAINTENANCE-DIR RESIDENCE', 'expense', false, '', 210),
  ('FREIGHT INWARD NON GST', 'expense', false, 'Transport and porter', 220),
  ('Cleaning Expenses Factory', 'expense', false, '', 230),
  ('Electricity Expenses', 'expense', false, '', 240),
  ('Telephone and Internet Expenses GST', 'expense', true, 'With a GST bill', 250),
  ('Telephone & Internet Expenses', 'expense', false, 'Without GST', 260),
  ('Bank Charges', 'expense', false, 'Bank and card charges, GST included', 270),
  ('FINANCE COST', 'expense', false, 'Interest and other finance costs', 280),
  ('Miscelleneous Expenses', 'expense', false, 'Spelled as in Tally today', 290),
  ('Purchase Accounts', 'expense', true, 'Fabric purchases and supplier bills of ₹5,000 and over: needs the supplier bill, and this payment settles it', 300),
  ('Easebuzz Private Limited', 'transfer', false, 'GoKwik payout: the receipt comes from the order ledger, one per payout; the bank line only proves it', 310),
  ('COD receivable (Velocity)', 'transfer', false, 'Velocity COD remittance: the receipt comes from the order ledger, one per payout; the bank line only proves it', 320),
  ('Razorpay Payment Private Limited', 'transfer', false, 'Customer receipts through another gateway: the receipt comes from the order ledger', 330),
  ('Myntra receivable (order control)', 'transfer', false, 'Myntra''s payouts: the money Myntra collected for us, paid net of its fees, TCS and TDS; the receipt comes from the order ledger', 340),
  ('Velocity Prepaid Recharge Account', 'asset', false, 'Wallet top-up: an advance, used up by freight charges', 350),
  ('Facebook India Online Services Private Limited', 'liability', false, 'Settles the Meta invoice by its number', 360),
  ('Shopify Commerce Signapore Pte. Ltd.', 'liability', false, 'Shopify subscription', 370),
  ('Goexcelsior Private Limited', 'liability', true, 'KwikChat; also the card item that reads GoKwik', 380),
  ('Returned or reversed (no entry)', 'ignore', false, 'A payment the bank returned, or a card charge reversed: nets to zero', 390),
  ('Founder card payment (no company entry)', 'ignore', false, 'The founder paying his own card bill', 400),
  ('CASH AT POS DELHI', 'transfer', false, 'Cash deposited (your wholesale vertical): Dr ICICI Bank / Cr this ledger', 410),
  ('Cash', 'transfer', false, 'Cash withdrawn from the bank: Dr Cash / Cr ICICI Bank', 411),
  ('FDR (022510011444)', 'transfer', false, 'The sweep FD: money moved between the current account and the FD (reverse sweep, sweep out, closure proceeds): Dr ICICI Bank / Cr this ledger when it comes in', 412),
  ('Wholesale (accountant books)', 'ignore', false, 'Not used from 23 Dec 2026: the ERP books wholesale too. Only the October lines the accountant booked sit here', 415),
  ('Income Tax Refund Receivable 2025-26', 'asset', false, 'An income tax refund arriving in the bank: Dr ICICI Bank / Cr this ledger', 416),
  ('Interest on FDRs', 'income', false, 'Interest the bank pays on the fixed deposit', 417),
  ('GST Credit Ledger Delhi', 'asset', false, 'The surrendered Delhi registration: nothing new should land here', 418),
  ('Sewing Machine GST', 'asset', true, 'A machine is a fixed asset. Other machines need their own ledger: tell me which', 420),
  ('Personal (not a company expense)', 'ignore', false, 'A charge on your card that is not the company''s: no entry is made. A payment from the company bank cannot go here', 421),
  ('Suspense', 'review', false, 'Parked until a person decides (Unsecured Loans From Directors when it is a director)', 430);

INSERT INTO public.finance_buckets (name, kind, needs_bill, note, sort)
SELECT name, kind, needs_bill, note, sort FROM new_buckets
ON CONFLICT (name) DO UPDATE SET kind = EXCLUDED.kind, needs_bill = EXCLUDED.needs_bill, note = EXCLUDED.note, sort = EXCLUDED.sort;


-- ── A heading of the owner's own ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.finance_bucket_add(p_name text, p_kind text, p_group text DEFAULT NULL, p_needs_bill boolean DEFAULT false)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_user text; v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')); v_tally text; v_section text;
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  IF v_name = '' OR length(v_name) > 90 THEN RAISE EXCEPTION 'give the heading a name'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('expense', 'asset', 'liability', 'income', 'transfer') THEN RAISE EXCEPTION 'choose what kind of heading it is'; END IF;
  SELECT name INTO v_tally FROM tally_ledgers WHERE lower(name) = lower(v_name) LIMIT 1;
  v_name := coalesce(v_tally, v_name);
  IF EXISTS (SELECT 1 FROM finance_buckets WHERE lower(name) = lower(v_name)) THEN RAISE EXCEPTION 'there is already a heading called %', v_name; END IF;
  SELECT coalesce(NULLIF(username, ''), name, 'user') INTO v_user FROM user_profiles WHERE id = auth.uid();
  IF v_tally IS NULL THEN
    SELECT max(section) INTO v_section FROM tally_ledgers WHERE under = p_group;
    IF v_section IS NULL THEN RAISE EXCEPTION 'choose the Tally group the new ledger goes under'; END IF;
    INSERT INTO tally_ledgers (name, under, section, role, status, as_of) VALUES (v_name, p_group, v_section, CASE WHEN p_kind = 'expense' THEN 'expense' ELSE 'other' END, 'will_create', current_date);
  END IF;
  INSERT INTO finance_buckets (name, kind, needs_bill, note, sort) VALUES (v_name, p_kind, coalesce(p_needs_bill, false), 'Added by ' || v_user, 425);
  RETURN v_name;
END $$;

CREATE OR REPLACE FUNCTION public.finance_rule_delete(p_id bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  DELETE FROM finance_rules WHERE id = p_id;
  RETURN FOUND;
END $$;

-- ── A bank payment cannot be filed where it makes no entry ───────────────────
CREATE OR REPLACE FUNCTION public.finance_line_assign(p_ids bigint[], p_bucket text, p_remember boolean DEFAULT false, p_remember_note boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_name text; v_kind text; v_count integer; v_said text;
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  SELECT kind INTO v_kind FROM finance_buckets WHERE name = p_bucket;
  IF v_kind IS NULL THEN RAISE EXCEPTION 'unknown bucket'; END IF;
  IF coalesce(array_length(p_ids, 1), 0) = 0 OR array_length(p_ids, 1) > 1000 THEN RAISE EXCEPTION 'between 1 and 1000 lines'; END IF;
  IF v_kind = 'ignore' AND p_bucket <> 'Returned or reversed (no entry)'
     AND EXISTS (SELECT 1 FROM finance_lines l JOIN finance_accounts a ON a.id = l.account_id WHERE l.id = ANY (p_ids) AND a.kind = 'bank') THEN
    RAISE EXCEPTION 'A payment in the company bank account cannot be left out of the books (the bank balance would not agree). If it was personal, file it under the director''s ledger.';
  END IF;
  SELECT coalesce(NULLIF(username, ''), name, 'user') INTO v_name FROM user_profiles WHERE id = auth.uid();

  IF p_remember THEN
    INSERT INTO finance_rules (match_type, pattern, bucket, created_by_name)
    SELECT DISTINCT 'payee', payee, p_bucket, v_name FROM finance_lines WHERE id = ANY (p_ids) AND payee IS NOT NULL AND payee <> '' AND payee !~ '^x+$'
    ON CONFLICT (match_type, pattern) DO UPDATE SET bucket = EXCLUDED.bucket, created_by_name = EXCLUDED.created_by_name, created_at = now();
  END IF;
  IF p_remember_note THEN
    INSERT INTO finance_note_rules (note, bucket, origin, created_by_name)
    SELECT DISTINCT note, p_bucket, 'learned', v_name FROM finance_lines WHERE id = ANY (p_ids) AND note IS NOT NULL AND note <> ''
    ON CONFLICT (note) DO UPDATE SET bucket = EXCLUDED.bucket, origin = 'learned', created_by_name = EXCLUDED.created_by_name, updated_at = now();
  END IF;
  v_said := CASE WHEN p_remember AND p_remember_note THEN ' (remembered for this payee and note)' WHEN p_remember THEN ' (remembered for this payee)'
                 WHEN p_remember_note THEN ' (remembered for this note)' ELSE '' END;

  WITH before AS (SELECT id, bucket FROM finance_lines WHERE id = ANY (p_ids)),
  up AS (
    UPDATE finance_lines l SET bucket = p_bucket, status = CASE WHEN v_kind = 'ignore' THEN 'ignored' ELSE 'matched' END, kind = 'manual',
      reason = 'Filed by ' || v_name || v_said,
      needs_bill = (SELECT needs_bill FROM finance_buckets WHERE name = p_bucket), decided_by = auth.uid(), decided_by_name = v_name, decided_at = now(), updated_at = now()
    WHERE l.id = ANY (p_ids) RETURNING l.id
  ), lg AS (
    INSERT INTO finance_line_log (line_id, action, bucket_from, bucket_to, by_name) SELECT up.id, 'assigned', b.bucket, p_bucket, v_name FROM up JOIN before b ON b.id = up.id RETURNING 1
  )
  SELECT count(*) INTO v_count FROM up;
  RETURN v_count;
END $$;

-- A note word applies to bank payments only, so it cannot point where no entry is made.
CREATE OR REPLACE FUNCTION public.finance_note_set(p_note text, p_bucket text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_name text; v_kind text; v_key text := lower(regexp_replace(coalesce(p_note, ''), '\s+', '', 'g'));
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  IF v_key = '' OR length(v_key) > 40 THEN RAISE EXCEPTION 'type the note word as you write it on a payment'; END IF;
  SELECT kind INTO v_kind FROM finance_buckets WHERE name = p_bucket;
  IF v_kind IS NULL THEN RAISE EXCEPTION 'unknown bucket'; END IF;
  IF v_kind = 'ignore' THEN RAISE EXCEPTION 'a payment from the company bank cannot be left out of the books: pick another heading'; END IF;
  SELECT coalesce(NULLIF(username, ''), name, 'user') INTO v_name FROM user_profiles WHERE id = auth.uid();
  INSERT INTO finance_note_rules (note, bucket, origin, created_by_name) VALUES (v_key, p_bucket, 'learned', v_name)
  ON CONFLICT (note) DO UPDATE SET bucket = EXCLUDED.bucket, origin = 'learned', created_by_name = EXCLUDED.created_by_name, updated_at = now();
END $$;

-- ── His own entries: journals and wholesale sale invoices ────────────────────
CREATE TABLE IF NOT EXISTS public.manual_entries (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind             text NOT NULL CHECK (kind IN ('journal', 'wholesale_sale')),
  entry_date       date NOT NULL,
  number           text NOT NULL,
  narration        text NOT NULL DEFAULT '',
  lines            jsonb NOT NULL,                  -- [{ account, debit, credit }], balanced
  invoice          jsonb,                           -- wholesale: { party, gstin, item, hsn, qty, rate, gstRate, taxable, cgst, sgst, igst, total }
  in_tally         boolean NOT NULL DEFAULT false,  -- already entered in Tally: counted by the ERP, not written to the file
  created_by_name  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  voided_at        timestamptz,
  voided_by_name   text
);
CREATE UNIQUE INDEX IF NOT EXISTS manual_entries_number ON public.manual_entries (kind, lower(number)) WHERE voided_at IS NULL;
ALTER TABLE public.manual_entries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "admin read" ON public.manual_entries;
CREATE POLICY "admin read" ON public.manual_entries FOR SELECT TO authenticated USING (public.finance_admin());
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.manual_entries FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.manual_entry_save(p_kind text, p_date date, p_number text, p_narration text, p_lines jsonb, p_invoice jsonb DEFAULT NULL, p_in_tally boolean DEFAULT false)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_user text; v_id bigint; v_line jsonb; v_dr numeric := 0; v_cr numeric := 0; d numeric; c numeric; v_start date; v_number text := btrim(coalesce(p_number, ''));
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('journal', 'wholesale_sale') THEN RAISE EXCEPTION 'unknown kind of entry'; END IF;
  SELECT (value #>> '{}')::date INTO v_start FROM app_settings WHERE key = 'accounting_start_date';
  IF p_date IS NULL OR p_date < coalesce(v_start, DATE '2026-10-01') THEN RAISE EXCEPTION 'the books in the ERP start on %', coalesce(v_start, DATE '2026-10-01'); END IF;
  IF p_date > current_date + 1 THEN RAISE EXCEPTION 'the date is in the future'; END IF;
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 2 AND 40 THEN RAISE EXCEPTION 'an entry needs a debit and a credit'; END IF;
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    d := coalesce((v_line ->> 'debit')::numeric, 0); c := coalesce((v_line ->> 'credit')::numeric, 0);
    IF d < 0 OR c < 0 OR (d > 0) = (c > 0) THEN RAISE EXCEPTION 'each line is either a debit or a credit'; END IF;
    IF NOT EXISTS (SELECT 1 FROM tally_ledgers WHERE name = v_line ->> 'account') AND NOT EXISTS (SELECT 1 FROM finance_buckets WHERE name = v_line ->> 'account' AND kind <> 'ignore') THEN
      RAISE EXCEPTION 'there is no ledger called %', coalesce(v_line ->> 'account', '(none)');
    END IF;
    v_dr := v_dr + d; v_cr := v_cr + c;
  END LOOP;
  IF v_dr <= 0 OR abs(v_dr - v_cr) > 0.004 THEN RAISE EXCEPTION 'debits (%) and credits (%) must be equal', v_dr, v_cr; END IF;
  IF p_kind = 'wholesale_sale' THEN
    IF p_invoice IS NULL OR v_number = '' OR coalesce(p_invoice ->> 'party', '') = '' THEN RAISE EXCEPTION 'a wholesale invoice needs its number and buyer'; END IF;
    IF abs(coalesce((p_invoice ->> 'total')::numeric, 0) - v_dr) > 0.004 THEN RAISE EXCEPTION 'the invoice total does not equal the entry'; END IF;
  END IF;
  SELECT coalesce(NULLIF(username, ''), name, 'user') INTO v_user FROM user_profiles WHERE id = auth.uid();
  INSERT INTO manual_entries (kind, entry_date, number, narration, lines, invoice, in_tally, created_by_name)
  VALUES (p_kind, p_date, CASE WHEN v_number = '' THEN 'draft-' || gen_random_uuid() ELSE v_number END, left(coalesce(p_narration, ''), 400), p_lines, p_invoice, coalesce(p_in_tally, false), v_user)
  RETURNING id INTO v_id;
  IF v_number = '' THEN UPDATE manual_entries SET number = 'ERP/MJ/2627/' || lpad(v_id::text, 4, '0') WHERE id = v_id; END IF;
  RETURN v_id;
END $$;

-- Taking an entry back keeps the row (who and when); 'in Tally already' only says whether the file should carry it.
CREATE OR REPLACE FUNCTION public.manual_entry_update(p_id bigint, p_void boolean DEFAULT false, p_in_tally boolean DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_user text;
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  SELECT coalesce(NULLIF(username, ''), name, 'user') INTO v_user FROM user_profiles WHERE id = auth.uid();
  UPDATE manual_entries SET voided_at = CASE WHEN p_void THEN now() ELSE voided_at END, voided_by_name = CASE WHEN p_void THEN v_user ELSE voided_by_name END,
         in_tally = coalesce(p_in_tally, in_tally) WHERE id = p_id AND voided_at IS NULL;
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION public.finance_bucket_add(text, text, text, boolean), public.finance_rule_delete(bigint),
  public.manual_entry_save(text, date, text, text, jsonb, jsonb, boolean), public.manual_entry_update(bigint, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finance_bucket_add(text, text, text, boolean), public.finance_rule_delete(bigint),
  public.manual_entry_save(text, date, text, text, jsonb, jsonb, boolean), public.manual_entry_update(bigint, boolean, boolean) TO authenticated;

-- ── What the bank entry says decides ─────────────────────────────────────────
INSERT INTO public.finance_note_rules (note, bucket, origin, created_by_name) VALUES
  ('shipping', 'Velocity Prepaid Recharge Account', 'learned', 'owner, 23 Dec 2026'),
  ('packaging', 'Packaging Expenses', 'learned', 'owner, 23 Dec 2026')
ON CONFLICT (note) DO UPDATE SET bucket = EXCLUDED.bucket, origin = 'learned', created_by_name = EXCLUDED.created_by_name, updated_at = now();
UPDATE public.finance_rules SET bucket = 'Packaging Expenses' WHERE match_type = 'payee' AND pattern = 'xxions' AND bucket = 'Purchase Accounts';
UPDATE public.finance_rules SET bucket = 'Purchase Accounts' WHERE match_type = 'payee' AND pattern = 'agarwaltraders' AND bucket = 'Wholesale (accountant books)';

-- ── One bill under a different expense ledger ────────────────────────────────
-- A supplier has one usual ledger; a single bill may go elsewhere (GoExcelsior's November bill sits under Marketing, as the accountant booked it).
ALTER TABLE public.vendor_invoices ADD COLUMN IF NOT EXISTS expense_ledger text;

CREATE OR REPLACE FUNCTION public.vendor_invoice_ledger_set(p_id bigint, p_ledger text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_ledger text := NULLIF(btrim(coalesce(p_ledger, '')), '');
BEGIN
  IF NOT public.finance_admin() THEN RAISE EXCEPTION 'not allowed'; END IF;
  IF v_ledger IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tally_ledgers WHERE name = v_ledger AND role = 'expense') THEN
    RAISE EXCEPTION 'there is no expense ledger called %', v_ledger;
  END IF;
  UPDATE vendor_invoices SET expense_ledger = v_ledger WHERE id = p_id AND status <> 'void';
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION public.vendor_invoice_ledger_set(bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vendor_invoice_ledger_set(bigint, text) TO authenticated;

-- ── Ledgers his Tally already has that the ERP's list lacked (from the accountant's November data) ──
INSERT INTO public.tally_ledgers (name, under, section, role, status, as_of) VALUES
  ('Commision on COD', 'Direct Expenses', 'Direct Expenses', 'expense', 'in_tally', date '2026-12-23'),
  ('GST EXPENSES', 'Indirect Expenses', 'Indirect Expenses', 'expense', 'in_tally', date '2026-12-23'),
  ('Income Tax Refund Receivable 2025-26', 'Current Assets', 'Current Assets', 'other', 'in_tally', date '2026-12-23'),
  ('Interest Received on IT Refunds', 'Indirect Incomes', 'Indirect Incomes', 'other', 'in_tally', date '2026-12-23')
ON CONFLICT (name) DO NOTHING;

