-- Supabase free plan, 15 Dec 2026 (log ingestion; the allowance is 1 GB a month): store-credit-guard ran every 2 minutes, 720 times a day,
-- about 10 log lines a run. It looks back over 48 hours of Return Prime refunds, so a slower schedule still catches every double store
-- credit; only the time between the extra credit landing and being taken back grows. The owner said on 15 Dec 2026 that even once a day
-- would do; hourly keeps most of the protection and costs almost the same in logs. 23 minutes past every hour, clear of the other jobs.
-- Applied to the project on 15 Dec 2026 as the migration "store_credit_guard_hourly" (same statement; safe to run again).
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'store-credit-guard'), schedule := '23 * * * *');
