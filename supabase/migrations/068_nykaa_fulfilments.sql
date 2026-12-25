-- 068_nykaa_fulfilments.sql
--
-- Nykaa Fashion's orders are invoiced, labelled and dispatched in Unicommerce automatically, exactly as Myntra's are (migration 037,
-- docs/myntra-fulfilment.md, docs/nykaa-fashion.md): the function nykaa-fulfil runs the same job as myntra-fulfil
-- (_shared/fulfil-job.ts) on Nykaa's orders. It gets a table, settings and schedule of its own, so nothing of Myntra's changes and
-- neither job ever sees the other's packages.

-- One row per Unicommerce shipping package, column for column Myntra's table (statuses and their meaning: migration 037).
CREATE TABLE IF NOT EXISTS public.nykaa_fulfilments (LIKE public.myntra_fulfilments INCLUDING ALL);

-- Written only by the nykaa-fulfil function (service role); admins may read.
ALTER TABLE public.nykaa_fulfilments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "admin read" ON public.nykaa_fulfilments;
CREATE POLICY "admin read" ON public.nykaa_fulfilments FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles p WHERE p.id = auth.uid() AND p.role = 'admin'));
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.nykaa_fulfilments FROM anon, authenticated;
GRANT SELECT ON public.nykaa_fulfilments TO authenticated;
GRANT ALL ON public.nykaa_fulfilments TO service_role;

-- Settings, as Myntra's: dry (reads Unicommerce, writes nothing) until nykaa_fulfil_mode is "live"; nykaa_fulfil_limit caps the
-- packages one run touches; nykaa_fulfil_from is the first order date it may act on.
INSERT INTO public.app_settings (key, value) VALUES
  ('nykaa_fulfil_mode',  to_jsonb('dry'::text)),
  ('nykaa_fulfil_limit', to_jsonb(1)),
  ('nykaa_fulfil_from',  to_jsonb('2026-12-25'::text))
ON CONFLICT (key) DO NOTHING;

-- Schedule: every 5 minutes like Myntra's, a minute after it (1, 6, 11 ...), when no other job calls Unicommerce.
SELECT cron.schedule('nykaa-fulfil', '1-59/5 * * * *', $$
  SELECT net.http_post(
    url     := 'https://nexhqmdplnxqypjydslg.supabase.co/functions/v1/nykaa-fulfil',
    body    := '{}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (SELECT value FROM public.private_secrets WHERE key = 'erp_stock_cron_key')),
    timeout_milliseconds := 150000
  )
$$);
