-- 069_nykaa_returns.sql
--
-- Nykaa Fashion's returns are received in Unicommerce by the ERP exactly as Myntra's are (migrations 039 and 041, docs/myntra-returns.md,
-- docs/nykaa-fashion.md): the function nykaa-returns runs the same job as myntra-returns (_shared/returns-job.ts) on Nykaa's orders, with
-- tables, settings and a schedule of its own.
--
-- Nykaa says where a returned parcel is in the return's providerStatus (its trackingStatus stays *_STATUS_NOT_DEFINED), so the trimmed
-- order read (migration 059, last changed in 065) now keeps that field too. Nothing else in it changes.

CREATE OR REPLACE FUNCTION public.uc_trim_sale_order(p_so jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'code', p_so->'code',
    'channel', p_so->'channel',
    'status', p_so->'status',
    'created', p_so->'created',
    'updated', p_so->'updated',
    'displayOrderDateTime', p_so->'displayOrderDateTime',
    'billingAddress', CASE WHEN jsonb_typeof(p_so->'billingAddress') = 'object' THEN jsonb_build_object(
      'id', p_so->'billingAddress'->'id', 'state', p_so->'billingAddress'->'state', 'stateName', p_so->'billingAddress'->'stateName') END,
    'addresses', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', a->'id', 'state', a->'state', 'stateName', a->'stateName') ORDER BY n)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'addresses') = 'array' THEN p_so->'addresses' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(a, n)
    ), '[]'::jsonb),
    'shippingPackages', coalesce((
      SELECT jsonb_agg(jsonb_build_object('code', p->'code', 'invoiceDisplayCode', p->'invoiceDisplayCode') ORDER BY n)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'shippingPackages') = 'array' THEN p_so->'shippingPackages' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(p, n)
    ), '[]'::jsonb),
    'saleOrderItems', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'code', i->'code', 'itemSku', i->'itemSku', 'sellerSkuCode', i->'sellerSkuCode', 'statusCode', i->'statusCode',
        'sellingPrice', i->'sellingPrice') ORDER BY n)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'saleOrderItems') = 'array' THEN p_so->'saleOrderItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(i, n)
    ), '[]'::jsonb),
    'returns', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'code', r->'code', 'type', r->'type', 'statusCode', r->'statusCode', 'trackingStatus', r->'trackingStatus', 'providerStatus', r->'providerStatus',
        'trackingNumber', r->'trackingNumber', 'shippingProvider', r->'shippingProvider',
        'inventoryReceivedDate', r->'inventoryReceivedDate', 'returnCompletedDate', r->'returnCompletedDate',
        'returnInvoiceDisplayCode', r->'returnInvoiceDisplayCode',
        'returnItems', coalesce((
          SELECT jsonb_agg(jsonb_build_object('saleOrderItemCode', ri->'saleOrderItemCode', 'itemSku', ri->'itemSku') ORDER BY m)
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'returnItems') = 'array' THEN r->'returnItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS u(ri, m)
        ), '[]'::jsonb)) ORDER BY n)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'returns') = 'array' THEN p_so->'returns' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(r, n)
    ), '[]'::jsonb)
  ));
$$;

CREATE TABLE IF NOT EXISTS public.nykaa_returns (LIKE public.myntra_returns INCLUDING ALL);
CREATE TABLE IF NOT EXISTS public.nykaa_open_returns (LIKE public.myntra_open_returns INCLUDING ALL);

-- Written only by the nykaa-returns function (service role); admins may read.
ALTER TABLE public.nykaa_returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nykaa_open_returns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "admin read" ON public.nykaa_returns;
CREATE POLICY "admin read" ON public.nykaa_returns FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles p WHERE p.id = auth.uid() AND p.role = 'admin'));
DROP POLICY IF EXISTS "admin read" ON public.nykaa_open_returns;
CREATE POLICY "admin read" ON public.nykaa_open_returns FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles p WHERE p.id = auth.uid() AND p.role = 'admin'));
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.nykaa_returns, public.nykaa_open_returns FROM anon, authenticated;
GRANT SELECT ON public.nykaa_returns, public.nykaa_open_returns TO authenticated;
GRANT ALL ON public.nykaa_returns, public.nykaa_open_returns TO service_role;

-- Settings, as Myntra's: dry (reads Unicommerce, receives nothing) until nykaa_returns_mode is "live"; nykaa_returns_limit caps the
-- returns one run receives.
INSERT INTO public.app_settings (key, value) VALUES
  ('nykaa_returns_mode',  to_jsonb('dry'::text)),
  ('nykaa_returns_limit', to_jsonb(1))
ON CONFLICT (key) DO NOTHING;

-- Schedule: every 2 hours like Myntra's is now, at 52 past (no other job calls Unicommerce then).
SELECT cron.schedule('nykaa-returns', '52 */2 * * *', $$
  SELECT net.http_post(
    url     := 'https://nexhqmdplnxqypjydslg.supabase.co/functions/v1/nykaa-returns',
    body    := '{}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (SELECT value FROM public.private_secrets WHERE key = 'erp_stock_cron_key')),
    timeout_milliseconds := 150000
  )
$$);
