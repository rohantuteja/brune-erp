-- Supabase free plan, 15 Dec 2026: the project was over its egress allowance in the last billing cycle (7.1 GB of 5 GB, grace period
-- to 31 Dec 2026) and its log ingestion was heading past 1 GB. The two Unicommerce sweeps now run once an hour instead of twice.
--   myntra-velocity: 7 past the hour (was 7 and 37)         -- migration 038
--   myntra-returns:  17 past the hour (was 17 and 47)       -- migration 039
-- Applied to the project on 15 Dec 2026 as the migration "myntra_velocity_and_returns_hourly" (same statements; safe to run again).
-- Pipeline Health turns the Myntra sync orange only after 3 hours without a good run (SYNC_STALE_MS), so hourly cannot raise a false alarm.
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'myntra-velocity'), schedule := '7 * * * *');
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'myntra-returns'), schedule := '17 * * * *');
