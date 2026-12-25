# Log-ingestion savings, 15 Dec 2026 to 8 Jan 2027

**Why.** The Supabase Free plan allows 1 GB of log ingestion a billing cycle (this cycle: 8 Dec 2026 to 8 Jan 2027) and 5 GB of egress. On
15 Dec the project was at 0.51 GB of logs after 7 days, about 70 MB a day, which would have ended the cycle near 2 GB. The owner asked on
15 Dec 2026 to stay under 1 GB whatever it takes, to delete no ERP data, to be told before each change, and to be able to ask later for
everything to be put back ("revert"). Nothing below deletes data: every item is a schedule, a setting, or a way of reading.

Logs are written by Supabase itself (every API request, every function run, every database event); they cannot be switched off on the Free
plan, so the only lever is making fewer calls. The aim for the rest of the cycle was about 18 MB a day (about 0.52 GB was used on 15 Dec).

## What was changed, and how to put it back

| # | What | Before | Now | Effect while changed |
|---|------|--------|-----|----------------------|
| 1 | Accounting ledger (`accounting-ledger-sync`, `app_settings.ledger_sync_mode`) | every 10 min: an incremental run each hour and a full run each night; mode `live` | **paused** (mode `off`, job inactive) after the full run of 15 Dec finished | Accounting and Ledger pages update only on "Refresh now" or after an upload. Press Refresh now before a Tally or GST export. Stored rows are untouched. |
| 2 | `cod-paid-on-delivery` | `*/15 * * * *` | `13 * * * *` | COD orders are marked paid up to an hour after delivery |
| 3 | `returnprime-sweep` (function `returnprime-webhook`) | `*/15 * * * *` | `28 * * * *` | Backup sweep for missed Return Prime notifications runs hourly; the notification itself is still instant |
| 4 | `shopify-returns-settle` (function `shopify-order-webhook`, job settle) | `*/15 * * * *` | `43 * * * *` | Return lines waiting for Unicommerce settle up to an hour later |
| 5 | `shipment-watch` | `*/30 * * * *` | `35 */2 * * *` | Parcel statuses up to 2 hours old |
| 6 | `myntra-returns` | `17,47 * * * *` (every 30 min) until 15 Dec, then `17 * * * *` | `17 */2 * * *` | A returned parcel goes back into stock up to 2 hours after it arrives |
| 7 | `myntra-velocity` | `7,37 * * * *` (every 30 min) until 15 Dec, then `7 * * * *` | `7 */2 * * *` | New Myntra and Nykaa orders reach the ERP's sales speed up to 2 hours later (the screen warns after 3 hours) |
| 8 | `store-credit-guard` | `*/2 * * * *` | `23 * * * *` | An extra store credit can sit on a customer's account up to an hour (agreed with the owner) |

Not changed: `myntra-fulfil` stays at `*/5 * * * *` (dispatch speed is scored by Myntra; the owner chose to keep it).

Added since: `nykaa-fulfil`, every 5 minutes (migration 068; its cost is in the last section).

Kept after the cycle (not part of the revert): the Unicommerce token check once every 5 minutes (`_shared/unicommerce.ts`), the batched order
reads (`public.uc_orders_get`, `readSaleOrders`), the nightly cleanup of pg_cron's history (`cron-history-cleanup`, migration 058).

### Put everything back (when the owner asks, on or after 8 Jan 2027)

Check the Supabase usage page first (Organization, Usage) and say how much room the new cycle has; the table below shows what each item costs.

```sql
update public.app_settings set value = to_jsonb('live'::text) where key = 'ledger_sync_mode';
select cron.alter_job((select jobid from cron.job where jobname = 'accounting-ledger-sync'), active := true);   -- its schedule is still */10 * * * *
select cron.alter_job((select jobid from cron.job where jobname = 'cod-paid-on-delivery'),   schedule := '*/15 * * * *');
select cron.alter_job((select jobid from cron.job where jobname = 'returnprime-sweep'),      schedule := '*/15 * * * *');
select cron.alter_job((select jobid from cron.job where jobname = 'shopify-returns-settle'), schedule := '*/15 * * * *');
select cron.alter_job((select jobid from cron.job where jobname = 'shipment-watch'),         schedule := '*/30 * * * *');
select cron.alter_job((select jobid from cron.job where jobname = 'myntra-returns'),         schedule := '17,47 * * * *');
select cron.alter_job((select jobid from cron.job where jobname = 'myntra-velocity'),        schedule := '7,37 * * * *');
select cron.alter_job((select jobid from cron.job where jobname = 'store-credit-guard'),      schedule := '*/2 * * * *');
```
After switching the ledger back on, an unfinished run continues where it stopped, and the next tick starts the usual hourly and nightly runs.
Record the change in a new migration and in this file.

### What each item costs in logs (estimates from a 20-hour sample on 14 to 15 Dec 2026, about 0.95 KB a log line)

| Item | At the old setting | Now |
|------|--------------------|-----|
| Ledger (hourly incremental about 400 lines a run, nightly full run of about 2,100 orders about 8,400 extra lines, 10-minute checks) | about 18 MB a day | 0 |
| `myntra-fulfil` every 5 min (about 22 lines a run) | about 6 MB a day | unchanged |
| `store-credit-guard` every 2 min (about 10 lines a run) | about 6.8 MB a day | 0.2 |
| The three 15-minute jobs (about 17 lines a run each) | about 4.6 MB a day | 1.2 |
| `shipment-watch` every 30 min (about 48 lines a run) | about 2.2 MB a day | 0.5 |
| `myntra-returns` and `myntra-velocity` every 30 min, batched reads (about 85 lines a pair) | about 3.9 MB a day | 1 |
| The same two jobs before the batched reads and token fix (14 Dec) | about 31 MB a day | |

Expected rate with all measures: about 12 to 13 MB a day, so about 0.82 GB at the end of the cycle. Checks planned for 16 Dec and about 18 Dec;
if the measured rate is above about 19 MB a day a further cut is needed (`myntra-fulfil` to every 10 minutes saves about 3 MB a day).

## 16 Dec 2026: the ledger refresh itself (stays after the cycle, not part of any revert)

One "Refresh now" that morning (1,042 orders, plus the Accounting pages loading) wrote about 9,500 log lines. `accounting-ledger`
had not been redeployed with the 15 Dec token fix and read sale orders one at a time. Deployment 25 fixes both (migration 065
extends `uc_trim_sale_order`; `uc_orders_get` is shared with the Myntra jobs, which only gain fields they ignore). Expected: about
a third fewer lines for a large refresh. Checked before deploying on 120 real Myntra, Nykaa and Shopify orders (same facts, notes,
entries and invoice requests from the old and new code) and after it on the live function (6 single orders and a 39-order report
equal to the stored ledger).

## 25 Dec 2026: the usage page, and Nykaa's fulfilment job

Usage page on 25 Dec, about 13:50 IST: 0.688 GB of logs, with 14 days of the cycle left. A quiet day since 17 Dec writes 9 to 11.5 MB (18 Dec 11.5,
20 Dec 8.8, 21 Dec 11.4, 24 Dec 9.7); 23 Dec, a day of deployments and ledger refreshes, wrote 40 MB.

`nykaa-fulfil` runs every 5 minutes, the same as `myntra-fulfil`. Measured on `myntra-fulfil` that morning: a run with nothing to do writes 17 log
lines, about 13 KB of billed log, so a 5-minute job costs about 4 MB a day (the 6 MB in the table above was an estimate). Expected at the end of the cycle:
about 0.83 GB without Nykaa's job and 0.89 GB with it, if there are no more days like the 23rd (each takes about 30 MB of what is left).
To save half of it: `select cron.alter_job((select jobid from cron.job where jobname = 'nykaa-fulfil'), schedule := '1-59/10 * * * *');`
