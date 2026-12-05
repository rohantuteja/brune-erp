-- 056_nykaa_channel.sql
--
-- Nykaa Fashion (Unicommerce channel NYKAA_FASHION, orders since 30 Nov 2026) is a marketplace like Myntra: its orders live only in
-- Unicommerce, are invoiced to the end customer, and Nykaa collects the money and pays us later. The list of marketplaces and what
-- differs between them is supabase/functions/_shared/marketplaces.ts. This migration lets the database hold Nykaa's orders too:
--
--   myntra_order_lines.channel   which marketplace a piece was sold on ('myntra' for every row so far). The table keeps its name (the
--                                live functions write it), now one row per piece of every marketplace order, kept by myntra-velocity.
--                                myntra-returns reads only the Myntra rows.
--   pipeline_health()            velocity = Shopify + Myntra + Nykaa, with a new result column nykaa_velocity for the split on the
--                                screen. Each marketplace counts exactly as Myntra did (ordered in the window, minus cancelled, minus
--                                returns received in the window, never below zero for a SKU), so Myntra's figures do not change.
--   ledger_orders.channel        may be 'nykaa'.
--   tally_ledgers                'Nykaa receivable (order control)', the clearing account Nykaa's orders sit on until Nykaa pays
--                                (like Myntra's), to be created by the Tally file itself (status will_create).
--
-- Safe to run twice. Nothing is deleted.

ALTER TABLE public.myntra_order_lines ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'myntra';
ALTER TABLE public.myntra_order_lines DROP CONSTRAINT IF EXISTS myntra_order_lines_channel_check;
ALTER TABLE public.myntra_order_lines ADD CONSTRAINT myntra_order_lines_channel_check CHECK (channel IN ('myntra', 'nykaa'));
CREATE INDEX IF NOT EXISTS myntra_order_lines_channel ON public.myntra_order_lines (channel, ordered_at);
COMMENT ON TABLE public.myntra_order_lines IS 'One row per piece of every marketplace order in Unicommerce (channel = myntra | nykaa), kept by the myntra-velocity function; pipeline_health() adds them to the velocity (migrations 038, 056).';

ALTER TABLE public.ledger_orders DROP CONSTRAINT IF EXISTS ledger_orders_channel_check;
ALTER TABLE public.ledger_orders ADD CONSTRAINT ledger_orders_channel_check CHECK (channel IN ('shopify', 'myntra', 'nykaa'));

INSERT INTO public.tally_ledgers (name, "under", section, role, status, as_of)
VALUES ('Nykaa receivable (order control)', 'Sundry Debtors', 'Current Assets', 'other', 'will_create', DATE '2026-11-30')
ON CONFLICT (name) DO NOTHING;

-- The result gains a column, which CREATE OR REPLACE cannot do: drop and create (same transaction), same grants.
DROP FUNCTION IF EXISTS public.pipeline_health();

CREATE FUNCTION public.pipeline_health()
 RETURNS TABLE(run_id bigint, style_code text, size text, shopify_stock integer, daily_velocity numeric, days_of_stock numeric, effective_days numeric, cuttings_available integer, cuttings_in_production integer, alert_level text, has_active_run boolean, fabric_available boolean, shopify_velocity numeric, myntra_velocity numeric, nykaa_velocity numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_prod_lead    integer;
  v_cut_lead     integer;
  v_fabric_lead  integer;
  v_buffer       integer;
  v_lookback     integer;
  v_issue_thresh integer;
  v_cut_thresh   integer;
  v_order_thresh integer;
  v_days         integer;
  v_since        timestamptz;
BEGIN
  SELECT COALESCE((value#>>'{}')::integer, 3)  INTO v_prod_lead   FROM app_settings WHERE key = 'pipeline_production_lead_days';
  IF NOT FOUND THEN v_prod_lead   := 3;  END IF;
  SELECT COALESCE((value#>>'{}')::integer, 3)  INTO v_cut_lead    FROM app_settings WHERE key = 'pipeline_cutting_lead_days';
  IF NOT FOUND THEN v_cut_lead    := 3;  END IF;
  SELECT COALESCE((value#>>'{}')::integer, 7)  INTO v_fabric_lead FROM app_settings WHERE key = 'pipeline_fabric_lead_days';
  IF NOT FOUND THEN v_fabric_lead := 7;  END IF;
  SELECT COALESCE((value#>>'{}')::integer, 1)  INTO v_buffer      FROM app_settings WHERE key = 'pipeline_safety_buffer_days';
  IF NOT FOUND THEN v_buffer      := 1;  END IF;
  SELECT COALESCE((value#>>'{}')::integer, 30) INTO v_lookback    FROM app_settings WHERE key = 'velocity_lookback_days';
  IF NOT FOUND THEN v_lookback    := 30; END IF;

  v_issue_thresh := v_prod_lead + v_buffer;
  v_cut_thresh   := v_cut_lead  + v_prod_lead + v_buffer;
  v_order_thresh := v_fabric_lead + v_cut_lead + v_prod_lead + v_buffer;

  -- The same window shopify-sync keeps for Shopify (7, 14 or else 30 days), counted back from the start of today in IST.
  v_days  := CASE v_lookback WHEN 7 THEN 7 WHEN 14 THEN 14 ELSE 30 END;
  v_since := (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') - make_interval(days => v_days)) AT TIME ZONE 'Asia/Kolkata';

  RETURN QUERY
  WITH
  discontinued_styles AS (
    SELECT UPPER(sc.code) AS style_code
    FROM style_codes sc
    WHERE sc.discontinued = true
  ),
  active_runs AS (
    SELECT r.id, r.style_code
    FROM runs r
    WHERE
      (
        EXISTS (
          SELECT 1 FROM production_batches pb
          WHERE pb.run_id = r.id AND pb.status != 'completed'
        )
        OR
        EXISTS (
          SELECT 1 FROM run_pieces rp
          WHERE rp.run_id = r.id
            AND rp.quantity > COALESCE((
              SELECT SUM(s.value::integer)
              FROM production_batches pb
              CROSS JOIN LATERAL jsonb_each_text(COALESCE(pb.issued_sizes, '{}'::jsonb)) s
              WHERE pb.run_id = r.id AND s.key = rp.size
            ), 0)
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM discontinued_styles ds
        WHERE ds.style_code = UPPER(r.style_code)
      )
  ),
  active_run_sizes AS (
    SELECT
      ar.id                        AS run_id,
      ar.style_code,
      v->>'size'                   AS size,
      COALESCE(rp.quantity, 0)     AS total_cut
    FROM active_runs ar
    INNER JOIN shopify_inventory si ON UPPER(si.style_code) = UPPER(ar.style_code)
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(si.variants, '[]'::jsonb)) v
    LEFT JOIN run_pieces rp
           ON rp.run_id = ar.id AND UPPER(rp.size) = UPPER(v->>'size')
    WHERE jsonb_array_length(COALESCE(si.variants, '[]'::jsonb)) > 0
  ),
  issued_all AS (
    SELECT pb.run_id, s.key AS size, SUM(s.value::integer) AS total_issued
    FROM production_batches pb
    INNER JOIN active_runs ar ON ar.id = pb.run_id
    CROSS JOIN LATERAL jsonb_each_text(COALESCE(pb.issued_sizes, '{}'::jsonb)) s
    GROUP BY pb.run_id, s.key
  ),
  issued_in_prod AS (
    SELECT pb.run_id, s.key AS size, SUM(s.value::integer) AS in_production
    FROM production_batches pb
    INNER JOIN active_runs ar ON ar.id = pb.run_id
    CROSS JOIN LATERAL jsonb_each_text(COALESCE(pb.issued_sizes, '{}'::jsonb)) s
    WHERE pb.status != 'completed'
    GROUP BY pb.run_id, s.key
  ),
  shopify_by_size AS (
    SELECT
      si.style_code,
      v->>'size'           AS size,
      (v->>'qty')::integer AS stock
    FROM shopify_inventory si
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(si.variants, '[]'::jsonb)) v
    WHERE jsonb_array_length(COALESCE(si.variants, '[]'::jsonb)) > 0
      AND NOT EXISTS (
        SELECT 1 FROM discontinued_styles ds
        WHERE ds.style_code = UPPER(si.style_code)
      )
  ),
  run_fabric AS (
    SELECT
      ar.id AS run_id,
      CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM run_entries re WHERE re.run_id = ar.id
        ) THEN NULL
        WHEN NOT EXISTS (
          SELECT 1 FROM run_entries re
          JOIN run_entry_usage reu ON reu.entry_id = re.id
          WHERE re.run_id = ar.id
        ) THEN NULL
        WHEN EXISTS (
          SELECT inv2.fabric_type_id, inv2.color
          FROM run_entries re2
          JOIN run_entry_usage reu2 ON reu2.entry_id = re2.id
          JOIN inventory inv2 ON inv2.id = reu2.inventory_id
          WHERE re2.run_id = ar.id
          EXCEPT
          SELECT inv3.fabric_type_id, inv3.color
          FROM inventory inv3
          WHERE inv3.status = 'available'
            AND (
              (inv3.format = 'roll' AND COALESCE(inv3.current_weight_kg, 0) > 0)
              OR
              (inv3.format = 'than' AND COALESCE(inv3.current_length_m,  0) > 0)
            )
        ) THEN FALSE
        ELSE TRUE
      END AS fabric_available
    FROM active_runs ar
  ),
  latest_run_per_style AS (
    SELECT DISTINCT ON (UPPER(r.style_code)) r.id AS run_id, r.style_code
    FROM runs r
    ORDER BY UPPER(r.style_code), r.id DESC
  ),
  style_fabric_fallback AS (
    SELECT
      lr.style_code,
      CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM run_entries re WHERE re.run_id = lr.run_id
        ) THEN NULL
        WHEN NOT EXISTS (
          SELECT 1 FROM run_entries re
          JOIN run_entry_usage reu ON reu.entry_id = re.id
          WHERE re.run_id = lr.run_id
        ) THEN NULL
        WHEN EXISTS (
          SELECT inv2.fabric_type_id, inv2.color
          FROM run_entries re2
          JOIN run_entry_usage reu2 ON reu2.entry_id = re2.id
          JOIN inventory inv2 ON inv2.id = reu2.inventory_id
          WHERE re2.run_id = lr.run_id
          EXCEPT
          SELECT inv3.fabric_type_id, inv3.color
          FROM inventory inv3
          WHERE inv3.status = 'available'
            AND (
              (inv3.format = 'roll' AND COALESCE(inv3.current_weight_kg, 0) > 0)
              OR
              (inv3.format = 'than' AND COALESCE(inv3.current_length_m,  0) > 0)
            )
        ) THEN FALSE
        ELSE TRUE
      END AS fabric_available
    FROM latest_run_per_style lr
  ),
  shopify_vel AS (
    SELECT
      sv.style_code,
      sv.size,
      CASE v_lookback
        WHEN 7  THEN COALESCE(sv.daily_velocity_7d,  0)
        WHEN 14 THEN COALESCE(sv.daily_velocity_14d, 0)
        ELSE         COALESCE(sv.daily_velocity,      0)
      END AS vel
    FROM shopify_sales_velocity sv
  ),
  -- Each marketplace counted on its own (a SKU's net is never below zero within a channel), then side by side.
  channel_vel AS (
    SELECT
      l.channel,
      UPPER(l.style_code) AS style_code,
      UPPER(l.size)       AS size,
      ROUND(
        GREATEST(0,
          COUNT(*) FILTER (WHERE NOT l.cancelled AND l.ordered_at >= v_since)
          - COUNT(*) FILTER (WHERE l.returned_at >= v_since)
        )::numeric / v_days, 4
      ) AS vel
    FROM myntra_order_lines l
    WHERE l.ordered_at >= v_since OR l.returned_at >= v_since
    GROUP BY l.channel, UPPER(l.style_code), UPPER(l.size)
  ),
  market_vel AS (
    SELECT
      cv.style_code,
      cv.size,
      COALESCE(SUM(cv.vel) FILTER (WHERE cv.channel = 'myntra'), 0) AS myntra,
      COALESCE(SUM(cv.vel) FILTER (WHERE cv.channel = 'nykaa'),  0) AS nykaa
    FROM channel_vel cv
    GROUP BY cv.style_code, cv.size
  ),
  velocity_effective AS (
    SELECT
      COALESCE(sv.style_code, mv.style_code)                              AS style_code,
      COALESCE(sv.size,       mv.size)                                    AS size,
      COALESCE(sv.vel, 0)                                                 AS shopify_vel,
      COALESCE(mv.myntra, 0)                                              AS myntra_vel,
      COALESCE(mv.nykaa, 0)                                               AS nykaa_vel,
      COALESCE(sv.vel, 0) + COALESCE(mv.myntra, 0) + COALESCE(mv.nykaa, 0) AS vel
    FROM shopify_vel sv
    FULL JOIN market_vel mv
           ON UPPER(sv.style_code) = mv.style_code
          AND UPPER(sv.size)       = mv.size
  ),
  base_rows AS (
    SELECT ars.run_id, ars.style_code, ars.size, TRUE AS has_active_run, ars.total_cut
    FROM active_run_sizes ars
    UNION
    SELECT NULL::bigint, sbs.style_code, sbs.size, FALSE, 0
    FROM shopify_by_size sbs
    WHERE NOT EXISTS (
      SELECT 1 FROM active_run_sizes ars
      WHERE UPPER(ars.style_code) = UPPER(sbs.style_code)
        AND UPPER(ars.size)       = UPPER(sbs.size)
    )
    AND EXISTS (
      SELECT 1 FROM shopify_by_size sbs2
      WHERE UPPER(sbs2.style_code) = UPPER(sbs.style_code)
        AND sbs2.stock > 0
    )
  )
  SELECT
    br.run_id,
    br.style_code,
    br.size,
    COALESCE(sbs.stock, 0)::integer                                      AS shopify_stock,
    COALESCE(ve.vel, 0)                                                  AS daily_velocity,
    CASE
      WHEN COALESCE(ve.vel, 0) = 0 THEN NULL
      ELSE ROUND(GREATEST(0, COALESCE(sbs.stock, 0))::numeric / ve.vel, 1)
    END                                                                  AS days_of_stock,
    CASE
      WHEN COALESCE(ve.vel, 0) = 0 THEN NULL
      ELSE ROUND(
        (GREATEST(0, COALESCE(sbs.stock, 0)) + COALESCE(iip.in_production, 0))::numeric
        / ve.vel, 1
      )
    END                                                                  AS effective_days,
    GREATEST(0, br.total_cut - COALESCE(ia.total_issued, 0))::integer   AS cuttings_available,
    COALESCE(iip.in_production, 0)::integer                             AS cuttings_in_production,
    CASE
      WHEN COALESCE(ve.vel, 0) = 0 THEN 'ok'
      WHEN ROUND(
        (GREATEST(0, COALESCE(sbs.stock, 0)) + COALESCE(iip.in_production, 0))::numeric
        / ve.vel, 1
      ) < v_issue_thresh THEN 'critical'
      WHEN ROUND(
        (GREATEST(0, COALESCE(sbs.stock, 0)) + COALESCE(iip.in_production, 0))::numeric
        / ve.vel, 1
      ) < v_cut_thresh THEN 'warning'
      WHEN ROUND(
        (GREATEST(0, COALESCE(sbs.stock, 0)) + COALESCE(iip.in_production, 0))::numeric
        / ve.vel, 1
      ) < v_order_thresh THEN 'watch'
      ELSE 'ok'
    END                                                                  AS alert_level,
    br.has_active_run,
    COALESCE(rf.fabric_available, sfb.fabric_available)                  AS fabric_available,
    COALESCE(ve.shopify_vel, 0)                                          AS shopify_velocity,
    COALESCE(ve.myntra_vel, 0)                                           AS myntra_velocity,
    COALESCE(ve.nykaa_vel, 0)                                            AS nykaa_velocity
  FROM base_rows br
  LEFT JOIN shopify_by_size sbs
         ON UPPER(sbs.style_code) = UPPER(br.style_code)
        AND UPPER(sbs.size)       = UPPER(br.size)
  LEFT JOIN velocity_effective ve
         ON UPPER(ve.style_code)  = UPPER(br.style_code)
        AND UPPER(ve.size)        = UPPER(br.size)
  LEFT JOIN issued_all ia
         ON ia.run_id = br.run_id AND UPPER(ia.size) = UPPER(br.size)
  LEFT JOIN issued_in_prod iip
         ON iip.run_id = br.run_id AND UPPER(iip.size) = UPPER(br.size)
  LEFT JOIN run_fabric rf ON rf.run_id = br.run_id
  LEFT JOIN style_fabric_fallback sfb ON UPPER(sfb.style_code) = UPPER(br.style_code);
END;
$function$;

GRANT EXECUTE ON FUNCTION public.pipeline_health() TO anon, authenticated, service_role;
