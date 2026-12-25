-- 070_unlisted_finished_stock.sql
--
-- "Made, not listed yet": finished pieces (completed batches) that have not
-- reached stock because their product is not live on Shopify. The Shopify stock
-- figure counts live products only, so these were in no total.
--
-- A (batch, size) has reached stock once its row in shopify_batch_inventory_sync
-- is applied; updated_at says when, so past dates can be asked too.

CREATE OR REPLACE FUNCTION public.unlisted_finished_stock(
  p_date date DEFAULT (now() AT TIME ZONE 'Asia/Kolkata')::date
) RETURNS TABLE (style_code text, pcs integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT b.style_code, SUM(s.value::integer)::integer
  FROM production_batches b
  CROSS JOIN LATERAL jsonb_each_text(COALESCE(b.issued_sizes, '{}'::jsonb)) AS s(key, value)
  WHERE b.status = 'completed'
    AND b.completed_date <= p_date
    AND s.value::integer > 0
    AND (
      NOT EXISTS (
        SELECT 1 FROM shopify_batch_inventory_sync x
        WHERE x.batch_id = b.id AND x.size = s.key AND x.applied
          AND (x.updated_at AT TIME ZONE 'Asia/Kolkata')::date <= p_date
      )
      -- Just gone live: in stock, but the Shopify list (refreshed once a day)
      -- does not have the product yet, so it is in neither figure without this.
      OR (
        p_date >= (now() AT TIME ZONE 'Asia/Kolkata')::date
        AND NOT EXISTS (
          SELECT 1 FROM shopify_inventory si WHERE upper(si.style_code) = upper(b.style_code)
        )
        AND EXISTS (
          SELECT 1 FROM unicommerce_sku_sync u
          WHERE u.sku = b.style_code || '-' || s.key
            AND u.created_at > now() - interval '36 hours'
        )
      )
    )
  GROUP BY b.style_code
$$;

REVOKE ALL ON FUNCTION public.unlisted_finished_stock(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unlisted_finished_stock(date) TO authenticated, service_role;

-- Month-end snapshots keep the two apart: total_value stays the listed (Shopify)
-- figure. NULL on snapshots taken before this = not recorded.
ALTER TABLE public.shopify_stock_snapshots
  ADD COLUMN IF NOT EXISTS unlisted_value numeric,
  ADD COLUMN IF NOT EXISTS unlisted_breakdown jsonb;

-- The function as it was, plus the two new columns.
CREATE OR REPLACE FUNCTION public.take_shopify_stock_snapshot(p_force boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_month           text    := to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM');
  v_date            date    := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_total_value     numeric := 0;
  v_style_breakdown jsonb   := '[]';
  v_uncosted_styles jsonb   := '[]';
  v_unlisted_value  numeric := 0;
  v_unlisted        jsonb   := '[]';
  v_existing_id     bigint;
BEGIN
  SELECT id INTO v_existing_id FROM shopify_stock_snapshots WHERE month = v_month;

  IF v_existing_id IS NOT NULL AND NOT p_force THEN
    RETURN jsonb_build_object('error', 'Snapshot already exists for ' || v_month || '. Use force to overwrite.');
  END IF;

  WITH fabric_max_cpm AS (
    SELECT
      ft.id   AS fabric_type_id,
      ft.format,
      MAX(
        CASE
          WHEN ft.format = 'roll' AND r.cost_per_kg IS NOT NULL AND r.chadti > 0
            THEN r.cost_per_kg / r.chadti
          WHEN ft.format != 'roll' AND r.cost_per_m IS NOT NULL
            THEN r.cost_per_m
          ELSE NULL
        END
      ) AS max_cpm
    FROM fabric_types ft
    LEFT JOIN fabric_type_supplier_rates r ON r.fabric_type_id = ft.id
    GROUP BY ft.id, ft.format
  ),
  costing_fabric_cost AS (
    SELECT
      c.style_code,
      CASE
        WHEN c.fabric_cost_override IS NOT NULL THEN c.fabric_cost_override
        ELSE COALESCE((
          SELECT SUM(cfl.avg_meters * COALESCE(fmc.max_cpm, 0))
          FROM costing_fabric_lines cfl
          LEFT JOIN fabric_max_cpm fmc ON fmc.fabric_type_id = cfl.fabric_type_id
          WHERE cfl.costing_id = c.id
        ), 0)
      END AS fabric_cost_per_pc
    FROM costings c
  ),
  shopify_with_cost AS (
    SELECT
      si.style_code,
      si.title,
      -- Sum GREATEST(0, variant.qty) per variant so negative sizes are treated
      -- as 0 rather than dragging down the whole product total
      CASE
        WHEN jsonb_array_length(COALESCE(si.variants, '[]'::jsonb)) > 0 THEN (
          SELECT COALESCE(SUM(GREATEST(0, (v->>'qty')::numeric)), 0)
          FROM jsonb_array_elements(si.variants) AS v
        )
        ELSE GREATEST(0, si.total_inventory::numeric)
      END AS total_pcs,
      cfc.fabric_cost_per_pc
    FROM shopify_inventory si
    LEFT JOIN costing_fabric_cost cfc ON UPPER(cfc.style_code) = UPPER(si.style_code)
  ),
  listed AS (
    SELECT
      COALESCE(SUM(CASE WHEN fabric_cost_per_pc IS NOT NULL THEN total_pcs * fabric_cost_per_pc ELSE 0 END), 0) AS total_value,
      COALESCE(
        jsonb_agg(jsonb_build_object(
          'style_code', style_code,
          'title', title,
          'total_pcs', total_pcs,
          'fabric_cost_per_pc', fabric_cost_per_pc,
          'total_value', total_pcs * fabric_cost_per_pc
        )) FILTER (WHERE fabric_cost_per_pc IS NOT NULL),
        '[]'::jsonb
      ) AS costed,
      COALESCE(
        jsonb_agg(jsonb_build_object(
          'style_code', style_code,
          'title', title,
          'total_pcs', total_pcs
        )) FILTER (WHERE fabric_cost_per_pc IS NULL),
        '[]'::jsonb
      ) AS uncosted
    FROM shopify_with_cost
    WHERE total_pcs > 0
  ),
  unlisted AS (
    SELECT
      COALESCE(SUM(u.pcs * cfc.fabric_cost_per_pc), 0) AS total_value,
      COALESCE(
        jsonb_agg(jsonb_build_object(
          'style_code', u.style_code,
          'total_pcs', u.pcs,
          'fabric_cost_per_pc', cfc.fabric_cost_per_pc,
          'total_value', u.pcs * cfc.fabric_cost_per_pc
        ) ORDER BY u.style_code),
        '[]'::jsonb
      ) AS styles
    FROM unlisted_finished_stock(v_date) u
    LEFT JOIN costing_fabric_cost cfc ON UPPER(cfc.style_code) = UPPER(u.style_code)
  )
  SELECT listed.total_value, listed.costed, listed.uncosted, unlisted.total_value, unlisted.styles
  INTO v_total_value, v_style_breakdown, v_uncosted_styles, v_unlisted_value, v_unlisted
  FROM listed, unlisted;

  IF v_existing_id IS NOT NULL THEN
    DELETE FROM shopify_stock_snapshots WHERE id = v_existing_id;
  END IF;

  INSERT INTO shopify_stock_snapshots
    (month, snapshot_date, total_value, style_breakdown, uncosted_styles, unlisted_value, unlisted_breakdown)
  VALUES
    (v_month, v_date, v_total_value, v_style_breakdown, v_uncosted_styles, v_unlisted_value, v_unlisted);

  RETURN jsonb_build_object(
    'success', true,
    'month', v_month,
    'total_value', v_total_value,
    'unlisted_value', v_unlisted_value,
    'costed_styles', jsonb_array_length(v_style_breakdown),
    'uncosted_styles', jsonb_array_length(v_uncosted_styles)
  );
END;
$function$;
