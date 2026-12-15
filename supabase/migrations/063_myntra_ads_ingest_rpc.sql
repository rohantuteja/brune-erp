-- The Windows PC's Chrome job posts Myntra Ads spend readings straight to this database function (one API request per post, no edge function:
-- the Free plan's log ingestion is tight, 15 Dec 2026). The caller must send the secret held in private_secrets 'myntra_ads_ingest_key'; the
-- publishable key alone cannot write anything. It only inserts into myntra_ad_snapshots and myntra_ad_snapshot_runs (062).
-- Applied to the project on 15 Dec 2026 as the migration "myntra_ads_ingest_rpc". Design and operation: docs/myntra-ads-snapshots.md.
--
-- Payload: { source, snapshots: [ { taken_at, ok, note, campaigns: [ { campaign_id, name, status, spent, budget } ],
--            ad_groups: [ { campaign_id, ad_group_id, name, status, spent, budget, daily_limit } ] } ] } (a single snapshot object also works).
-- Resending a snapshot adds nothing; a snapshot older than 14 days or more than 10 minutes in the future is refused.
--
-- The secret row itself is NOT in this file (never commit it). To create it on a new project:
--   INSERT INTO public.private_secrets (key, value) VALUES ('myntra_ads_ingest_key', '<64 random hex characters>');
-- and put the same value in the extension's config.js on the PC.

-- the unique constraint already serves lookups by entity and time, so the first version's extra index was dropped
DROP INDEX IF EXISTS public.myntra_ad_snapshots_entity_idx;

CREATE OR REPLACE FUNCTION public.myntra_ads_ingest(p_key text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_secret  text;
  v_source  text := left(coalesce(p_payload->>'source', ''), 60);
  v_snaps   jsonb;
  s         jsonb;
  c         jsonb;
  g         jsonb;
  v_taken   timestamptz;
  v_ok      boolean;
  v_n       integer;
  v_stored  integer;
  v_ncamp   integer;
  v_ngrp    integer;
  v_results jsonb := '[]'::jsonb;
BEGIN
  SELECT value INTO v_secret FROM public.private_secrets WHERE key = 'myntra_ads_ingest_key';
  IF v_secret IS NULL OR p_key IS DISTINCT FROM v_secret THEN
    RETURN jsonb_build_object('ok', false, 'error', 'bad key');
  END IF;

  IF jsonb_typeof(p_payload->'snapshots') = 'array' THEN
    v_snaps := p_payload->'snapshots';
  ELSE
    v_snaps := jsonb_build_array(p_payload);
  END IF;
  IF jsonb_array_length(v_snaps) < 1 OR jsonb_array_length(v_snaps) > 60 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'send 1 to 60 snapshots');
  END IF;

  FOR s IN SELECT * FROM jsonb_array_elements(v_snaps) LOOP
    BEGIN
      v_taken := (s->>'taken_at')::timestamptz;
      IF v_taken IS NULL OR v_taken < now() - interval '14 days' OR v_taken > now() + interval '10 minutes' THEN
        RAISE EXCEPTION 'taken_at is missing, too old or in the future';
      END IF;
      v_ok := coalesce((s->>'ok')::boolean, true);
      v_ncamp := coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(s->'campaigns') = 'array' THEN s->'campaigns' END), 0);
      v_ngrp  := coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(s->'ad_groups') = 'array' THEN s->'ad_groups' END), 0);
      IF v_ncamp > 100 OR v_ngrp > 400 THEN
        RAISE EXCEPTION 'too many rows';
      END IF;
      v_stored := 0;

      IF v_ok THEN
        FOR c IN SELECT * FROM jsonb_array_elements(CASE WHEN v_ncamp > 0 THEN s->'campaigns' ELSE '[]'::jsonb END) LOOP
          IF coalesce(c->>'campaign_id', '') !~ '^[A-Za-z0-9_-]{1,40}$' THEN RAISE EXCEPTION 'bad campaign_id'; END IF;
          IF (c->>'spent')::numeric < 0 OR (c->>'spent')::numeric > 1000000000 THEN RAISE EXCEPTION 'spent is not a sensible amount'; END IF;
          INSERT INTO public.myntra_ad_snapshots (taken_at, level, campaign_id, ad_group_id, name, status, spent, budget, daily_limit)
          VALUES (v_taken, 'campaign', c->>'campaign_id', '', left(c->>'name', 200), left(c->>'status', 60),
                  round((c->>'spent')::numeric, 2), round(nullif(c->>'budget', '')::numeric, 2), NULL)
          ON CONFLICT (level, campaign_id, ad_group_id, taken_at) DO NOTHING;
          GET DIAGNOSTICS v_n = ROW_COUNT;
          v_stored := v_stored + v_n;
        END LOOP;
        FOR g IN SELECT * FROM jsonb_array_elements(CASE WHEN v_ngrp > 0 THEN s->'ad_groups' ELSE '[]'::jsonb END) LOOP
          IF coalesce(g->>'campaign_id', '') !~ '^[A-Za-z0-9_-]{1,40}$' OR coalesce(g->>'ad_group_id', '') !~ '^[A-Za-z0-9_-]{1,40}$' THEN
            RAISE EXCEPTION 'bad ad group id';
          END IF;
          IF (g->>'spent')::numeric < 0 OR (g->>'spent')::numeric > 1000000000 THEN RAISE EXCEPTION 'spent is not a sensible amount'; END IF;
          INSERT INTO public.myntra_ad_snapshots (taken_at, level, campaign_id, ad_group_id, name, status, spent, budget, daily_limit)
          VALUES (v_taken, 'ad_group', g->>'campaign_id', g->>'ad_group_id', left(g->>'name', 200), left(g->>'status', 60),
                  round((g->>'spent')::numeric, 2), round(nullif(g->>'budget', '')::numeric, 2), round(nullif(g->>'daily_limit', '')::numeric, 2))
          ON CONFLICT (level, campaign_id, ad_group_id, taken_at) DO NOTHING;
          GET DIAGNOSTICS v_n = ROW_COUNT;
          v_stored := v_stored + v_n;
        END LOOP;
      END IF;

      -- one heartbeat row per run; a resent snapshot does not add a second one
      IF NOT EXISTS (SELECT 1 FROM public.myntra_ad_snapshot_runs WHERE taken_at = v_taken AND source IS NOT DISTINCT FROM nullif(v_source, '')) THEN
        INSERT INTO public.myntra_ad_snapshot_runs (taken_at, ok, note, campaigns, ad_groups, source)
        VALUES (v_taken, v_ok, left(s->>'note', 300), v_ncamp, v_ngrp, nullif(v_source, ''));
      END IF;
      v_results := v_results || jsonb_build_array(jsonb_build_object('taken_at', v_taken, 'stored', v_stored));
    EXCEPTION WHEN others THEN
      v_results := v_results || jsonb_build_array(jsonb_build_object('taken_at', NULL, 'error', SQLERRM));
    END;
  END LOOP;

  RETURN jsonb_build_object('ok', NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_results) r WHERE r ? 'error'), 'results', v_results);
END;
$$;

-- Callable with the publishable key (the secret in p_key is the gate), not by signed-in app users.
REVOKE ALL ON FUNCTION public.myntra_ads_ingest(text, jsonb) FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.myntra_ads_ingest(text, jsonb) TO anon, service_role;
