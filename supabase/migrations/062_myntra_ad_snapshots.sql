-- Myntra Ads spend snapshots (15 Dec 2026): the always-on Windows PC reads each campaign's and ad group's cumulative spend from the signed-in
-- Ads portal every 10 minutes and sends it to the ERP, so the spend in any window (hourly curve, peak vs non-peak) is the difference between
-- two readings. Design, install and operation: docs/myntra-ads-snapshots.md. Applied to the project on 15 Dec 2026 as the migration
-- "myntra_ad_snapshots"; this file is the final shape (an overlapping index that migration had was dropped the same day, see 063) and is safe
-- to run again. Nothing here touches existing tables.

CREATE TABLE IF NOT EXISTS public.myntra_ad_snapshots (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  taken_at     timestamptz NOT NULL,                       -- when the PC read the portal
  received_at  timestamptz NOT NULL DEFAULT now(),
  level        text NOT NULL CHECK (level IN ('campaign', 'ad_group')),
  campaign_id  text NOT NULL,
  ad_group_id  text NOT NULL DEFAULT '',                   -- '' for a campaign row
  name         text,
  status       text,
  spent        numeric(14,2) NOT NULL,                      -- the portal's "utilised budget": cumulative, rupees
  budget       numeric(14,2),
  daily_limit  numeric(14,2),                               -- ad groups only
  CONSTRAINT myntra_ad_snapshots_uniq UNIQUE (level, campaign_id, ad_group_id, taken_at)
);
CREATE INDEX IF NOT EXISTS myntra_ad_snapshots_taken_idx ON public.myntra_ad_snapshots (taken_at);

-- One heartbeat row per run, including runs that could not read the portal (ok = false, note says why: signed out, portal changed, ...).
CREATE TABLE IF NOT EXISTS public.myntra_ad_snapshot_runs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  taken_at     timestamptz NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  ok           boolean NOT NULL,
  note         text,
  campaigns    integer NOT NULL DEFAULT 0,
  ad_groups    integer NOT NULL DEFAULT 0,
  source       text                                          -- 'windows-chrome' for the PC's extension
);
CREATE INDEX IF NOT EXISTS myntra_ad_snapshot_runs_taken_idx ON public.myntra_ad_snapshot_runs (taken_at);

-- Rows are written only by public.myntra_ads_ingest (063, SECURITY DEFINER); the app may read them as an admin.
ALTER TABLE public.myntra_ad_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.myntra_ad_snapshot_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "admin read" ON public.myntra_ad_snapshots;
CREATE POLICY "admin read" ON public.myntra_ad_snapshots FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles p WHERE p.id = auth.uid() AND p.role = 'admin'));
DROP POLICY IF EXISTS "admin read" ON public.myntra_ad_snapshot_runs;
CREATE POLICY "admin read" ON public.myntra_ad_snapshot_runs FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_profiles p WHERE p.id = auth.uid() AND p.role = 'admin'));

-- Spend between two consecutive readings of the same campaign / ad group (the first reading has no previous one, so its delta is null).
CREATE OR REPLACE VIEW public.myntra_ad_spend_intervals WITH (security_invoker = true) AS
SELECT level, campaign_id, ad_group_id, name, status,
       lag(taken_at) OVER w AS from_at,
       taken_at AS to_at,
       spent - lag(spent) OVER w AS delta_spent
FROM public.myntra_ad_snapshots
WINDOW w AS (PARTITION BY level, campaign_id, ad_group_id ORDER BY taken_at);

COMMENT ON TABLE public.myntra_ad_snapshots IS
  'Cumulative live spend (portal utilised budget) per Myntra Ads campaign and ad group, one row per reading, written by myntra_ads_ingest from the Windows PC''s Chrome extension. Spend in a window = difference between two readings (view myntra_ad_spend_intervals).';
COMMENT ON TABLE public.myntra_ad_snapshot_runs IS
  'Heartbeat of the Myntra Ads snapshot job: ok = false means the job ran but could not read the portal (note says why). A missing run means Chrome was closed, the PC was off or it had no internet.';
