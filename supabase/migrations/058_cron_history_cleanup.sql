-- Supabase free plan, 15 Dec 2026 (database 283 MB of the 500 MB allowance): pg_cron keeps a row for every run of every job and never
-- deletes any (99,461 rows, 72 MB, growing about 1.2 MB a day). Nothing in the ERP reads cron.job_run_details, so keep a week:
-- deleted nightly at 03:10 IST (21:40 UTC).
-- Applied to the project on 15 Dec 2026 as the migration "cron_history_cleanup" (same statement; safe to run again: cron.schedule
-- updates the job of the same name).
SELECT cron.schedule('cron-history-cleanup', '40 21 * * *', $$
  DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days'
$$);

-- Done once, by hand, on 15 Dec 2026 (not repeated here: a migration must not empty tables). The database went from 283 MB to 57 MB.
--   * cron.job_run_details was compacted to its last 7 days (lock, copy the last 7 days, TRUNCATE, put them back, in one transaction):
--     99,461 rows / 72 MB became 11,100 rows / 5.5 MB.
--   * net._http_response (pg_net's mailbox of replies to the scheduler's web calls; pg_net deletes entries after 6 hours) was TRUNCATEd:
--     it held 402 rows (70 KB of replies) in 144 MB of space that autovacuum had not reclaimed since August.
-- The postgres role may DELETE and TRUNCATE both tables but not VACUUM FULL them (they belong to supabase_admin). Nothing in the app,
-- the functions or the other migrations reads either table.
