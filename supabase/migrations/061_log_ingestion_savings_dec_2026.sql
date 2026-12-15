-- Supabase free plan, 15 Dec 2026: temporary schedule cuts to keep log ingestion under the 1 GB allowance for the billing cycle that ends
-- 8 Jan 2027 (owner approved on 15 Dec 2026). Nothing is deleted. The old values, the reasons and the steps to put everything back are in
-- docs/log-ingestion-savings-dec-2026.md. Applied to the project on 15 Dec 2026 as the migration "log_ingestion_savings_dec_2026".
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'cod-paid-on-delivery'),   schedule := '13 * * * *');   -- was */15
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'returnprime-sweep'),      schedule := '28 * * * *');   -- was */15
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'shopify-returns-settle'), schedule := '43 * * * *');   -- was */15
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'shipment-watch'),         schedule := '35 */2 * * *'); -- was */30
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'myntra-returns'),         schedule := '17 */2 * * *'); -- was 17,47 until 15 Dec, then 17
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'myntra-velocity'),        schedule := '7 */2 * * *');  -- was 7,37 until 15 Dec, then 7

-- The ledger is paused (ledger_sync_mode off, its 10-minute job inactive) once the full recalculation running on 15 Dec has finished, or at
-- 09:30 UTC at the latest (an unfinished run simply continues where it stopped when the ledger is switched back on). The pause job removes
-- itself after pausing. Not meant to be replayed on a rebuilt database.
SELECT cron.schedule('ledger-pause-after-full-run', '*/5 * * * *', $cmd$
  DO $body$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.ledger_runs WHERE status = 'running') OR now() > timestamptz '2026-12-15 09:30:00+00' THEN
      UPDATE public.app_settings SET value = to_jsonb('off'::text) WHERE key = 'ledger_sync_mode';
      PERFORM cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'accounting-ledger-sync'), active := false);
      PERFORM cron.unschedule('ledger-pause-after-full-run');
    END IF;
  END
  $body$
$cmd$);
