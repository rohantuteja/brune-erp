# Myntra Ads spend snapshots (from 15 Dec 2026)

## Why
The Myntra Ads portal shows only **cumulative** spend per campaign and ad group (its "Product Listing Ads" report lags by a day or more;
Manage Campaign is live but a running total). There is no hourly spend anywhere in the portal or its API. To see **when in the day** the
budget is spent (peak vs non-peak CPC bids), something has to read the live total on a schedule: the spend in any window is the
difference between two readings.

## How it works
```
Windows PC (always on, signed in to Myntra Ads in Chrome)
  Chrome extension "Brune Myntra Ads snapshot"  (tools/myntra-ads-snapshot/)
    every 10 minutes, inside the signed-in advertising.myntra.com tab (so the portal's own session is used, no password or token is kept):
      getCampaignDetails + getAdgroupDetails  (spectrum-advertising-api.myntra.com, the same calls the portal makes)
      -> utilised_budget (cumulative spend) per live campaign and ad group; finished ones (expired, aborted...) are skipped
    POST  <supabase>/rest/v1/rpc/myntra_ads_ingest   (publishable key + the ingest key in the body)
Supabase
  public.myntra_ads_ingest(p_key, p_payload)  (migration 063, SECURITY DEFINER)
  -> myntra_ad_snapshots (one row per campaign / ad group per reading), myntra_ad_snapshot_runs (one heartbeat row per run)
  -> view myntra_ad_spend_intervals (spend between consecutive readings)
```
There is **no edge function** on the path on purpose: one API request per post and no function logs, because the Free plan's log
ingestion allowance is tight (see `docs/log-ingestion-savings-dec-2026.md`).

## Database (migrations 062, 063; both already applied to the project)
- `myntra_ad_snapshots`: `taken_at`, `level` ('campaign' / 'ad_group'), `campaign_id`, `ad_group_id` ('' for a campaign), `name`, `status`,
  `spent` (cumulative, rupees), `budget`, `daily_limit`; unique on (level, campaign_id, ad_group_id, taken_at), so a resent reading adds nothing.
- `myntra_ad_snapshot_runs`: one row per run; `ok = false` with a `note` when the portal could not be read (signed out, portal changed).
  A **missing** run means Chrome was closed, the PC was off or it had no internet. `source` = 'windows-chrome'.
- Row level security is on; admins may read both tables, nothing else can. Writes happen only through `myntra_ads_ingest`.
- `myntra_ads_ingest` checks the secret `private_secrets.myntra_ads_ingest_key` (compared with the `p_key` argument), then validates the payload
  (1 to 60 readings per call, at most 100 campaigns and 400 ad groups per reading, ids `[A-Za-z0-9_-]{1,40}`, spend between 0 and 1e9,
  `taken_at` not older than 14 days nor more than 10 minutes ahead) and inserts. It is executable by `anon` and `service_role` only;
  Supabase's security advisor will flag an anon-callable SECURITY DEFINER function: that is intentional, the secret is the gate.
- **The secret is not in this repository.** To rotate it: write a new 64-hex-character value to that `private_secrets` row, put the same value
  in `config.js` on the PC and reload the extension.
- Size: about 9 rows per reading (2 campaigns, 7 ad groups on 15 Dec 2026), about 1,300 rows a day, roughly 8 MB a month; about 150 API log
  lines a day. If it ever matters, roll readings older than 60 days up to hourly.

## Reading the data
Hourly spend across the account (IST), ignoring the first reading of each entity:
```sql
SELECT date_trunc('hour', to_at AT TIME ZONE 'Asia/Kolkata') AS hour_ist, round(sum(delta_spent), 2) AS spent
FROM public.myntra_ad_spend_intervals
WHERE level = 'campaign' AND delta_spent IS NOT NULL AND delta_spent >= 0
GROUP BY 1 ORDER BY 1;
```
Caveats: an interval that spans a gap (PC off, signed out) lumps its spend into the hour it ends in; look at `myntra_ad_snapshot_runs`
for the gaps first. For hour-of-day patterns use several days of readings, and compare with the hourly order profile in the Myntra notes.

## Installing the extension on the PC
1. Copy `tools/myntra-ads-snapshot/` to the PC. Copy `config.example.js` to `config.js` and paste the ingest key into `ingestKey`
   (the key never goes into the repository; `config.js` is git-ignored).
2. Chrome: `chrome://extensions` -> Developer mode on -> Load unpacked -> pick the folder. The first reading is sent about 30 seconds later.
3. Chrome must stay signed in to Myntra Ads. After a Chrome restart Windows may show a "disable developer mode extensions" popup: close it,
   never click Disable.
4. Check: `SELECT * FROM public.myntra_ad_snapshot_runs ORDER BY taken_at DESC LIMIT 5;` shows a row every 10 minutes.
To change the code, edit the files on the PC and press the reload arrow on the extension's card.

What was set up on the PC on 15 Dec 2026 (account `Brune`, a local account with no password):
- Extension loaded from `C:\Users\Brune\BruneAds\ext`.
- Startup shortcut `Chrome - Myntra Ads.lnk` in the Startup folder: `chrome.exe "<Ads portal URL>"`, so Chrome starts at every login on the Ads portal.
  (The extension also opens an Ads tab in the background itself if none is open.) Delete the shortcut to undo.
- Windows automatic sign-in (registry `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon`: `AutoAdminLogon` = 1, `DefaultUserName` = Brune,
  `DefaultDomainName` = the PC's name, `DefaultPassword` empty; before: `AutoAdminLogon` = 0 and no `DefaultDomainName`). It works only while the
  account has no password. Undo: set `AutoAdminLogon` back to 0. Anyone who can switch the PC on gets its desktop, which has Chrome signed in to
  the seller portals. Not yet tested by a real restart: a gap in the readings after a restart means it did not work.

## Operating notes
- A gap in the readings = Chrome closed, PC off / asleep, no internet, or the Myntra login expired (nothing signs it back in: someone must log in
  through the Partner portal; the run note says "signed out"). Unsent readings (up to 300, about 50 hours) are kept in the browser and sent later.
- The PC is reached through AnyDesk. The free licence closes every session after about 5 minutes ("Session will be closed in N min"): reconnect
  with Retry. In the remote session paste with Ctrl+V (Cmd+V opens Windows' clipboard history); typing long text line by line works,
  and `'x' | clip` clears the Windows clipboard when `Set-Clipboard` fails because AnyDesk holds it. Typing "powershell" into the taskbar
  search can drop letters and open an Edge web search: check the best match before pressing Enter.
- The Myntra Ads endpoints are internal to the portal and can change without notice; if the runs turn `ok = false` with an "unexpected ... answer"
  note, the portal changed and `collect()` in `background.js` needs updating.

## History
- The first version of the receiver was an edge function `myntra-ads-snapshot` (header `x-ingest-key`, 15 Dec 2026). It was replaced the same day by
  the database function `myntra_ads_ingest` (no function logs) and **deleted from the project on 15 Dec 2026** (it was never in this repository).
  If a receiver is ever needed as an edge function again, call `myntra_ads_ingest` from it rather than rewriting the inserts.

## Tests
- `node --test tools/myntra-ads-snapshot/background.test.mjs` (queue logic against a fake Chrome); the portal read and the database function
  were tested live on 15 Dec 2026.
