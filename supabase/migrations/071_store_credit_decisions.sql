-- 071_store_credit_decisions.sql
--
-- Store credit that Shopify's report shows and the ledger does not (mostly credit added by hand in Shopify). The daily job
-- store-credit-sync decides each customer's net amount by the owner's rules (_shared/store-credit-match.ts) and writes it here:
--   goodwill     a gesture: the ledger books it to "Goodwill credits" on the named order
--   credit_note  goods of the named order came back: the ledger issues the ERP's own credit note for it
--   ignored      nothing to book (an order from before the books, or credit taken back that the books never gave)
-- Written only by the job (service role). What no rule can settle is kept in app_settings.store_credit_review.

CREATE TABLE IF NOT EXISTS public.store_credit_decisions (
  id           bigserial     PRIMARY KEY,
  customer_id  text          NOT NULL,                     -- Shopify customer id
  kind         text          NOT NULL CHECK (kind IN ('goodwill', 'credit_note', 'ignored')),
  order_name   text,
  amount       numeric(12,2) NOT NULL,                     -- net store credit given (negative = taken back; only 'ignored')
  credit_date  date          NOT NULL,                     -- the day of the credit: the date the ledger books it on
  qty          integer       NOT NULL DEFAULT 1 CHECK (qty > 0),   -- pieces that came back (credit notes)
  decided_by   text          NOT NULL,
  reason       text          NOT NULL DEFAULT '',
  created_at   timestamptz   NOT NULL DEFAULT now(),
  CHECK (kind = 'ignored' OR (order_name IS NOT NULL AND amount > 0))
);

ALTER TABLE public.store_credit_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "finance admins read" ON public.store_credit_decisions FOR SELECT TO authenticated USING (public.finance_admin());

-- Daily at 06:40 IST.
SELECT cron.schedule('store-credit-sync', '10 1 * * *', $$
  SELECT net.http_post(
    url     := 'https://nexhqmdplnxqypjydslg.supabase.co/functions/v1/store-credit-sync',
    body    := '{}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (SELECT value FROM public.private_secrets WHERE key = 'erp_stock_cron_key')),
    timeout_milliseconds := 150000
  )
$$);
