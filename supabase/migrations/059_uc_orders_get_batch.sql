-- Supabase free plan, 15 Dec 2026 (log ingestion and egress): reading Unicommerce orders one by one cost one Supabase API request,
-- and one whole Unicommerce answer sent back through the API, per order (about 200 a sweep). uc_orders_get reads up to 40 orders in ONE
-- call, from the database's whitelisted address exactly like uc_post, and sends back only the fields the ERP uses.
--
-- uc_trim_sale_order keeps what _shared/channel-velocity.ts and _shared/myntra-returns.ts read from oms/saleorder/get:
--   order: code, channel, status, created, updated
--   saleOrderItems[]: code, itemSku, sellerSkuCode, statusCode
--   returns[]: code, type, statusCode, trackingStatus, trackingNumber, shippingProvider, inventoryReceivedDate, returnCompletedDate,
--              returnInvoiceDisplayCode, returnItems[]: saleOrderItemCode, itemSku
-- A caller that needs another field adds it here. JSON nulls are dropped (the callers treat null and missing alike).
--
-- uc_orders_get stops after p_budget_ms (4.5 s by default) and lists the codes it did not reach in "pending": PostgREST cuts a request at
-- 8 s, so one slow Unicommerce answer (3 s limit each) cannot lose the orders already read. Each order comes back as
-- { code, ok: true, order } or { code, ok: false, status, errors } (status 401 means the token needs renewing).
-- Only the service role may call it, as for uc_post.
-- Applied to the project on 15 Dec 2026 as the migration "uc_orders_get_batch" (same statements; safe to run again).
-- Checked on 11 real open Myntra returns that day: 0.7 KB per order instead of 6.4 KB, and identical to the trimmed full answer.

CREATE OR REPLACE FUNCTION public.uc_trim_sale_order(p_so jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'code', p_so->'code',
    'channel', p_so->'channel',
    'status', p_so->'status',
    'created', p_so->'created',
    'updated', p_so->'updated',
    'saleOrderItems', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'code', i->'code', 'itemSku', i->'itemSku', 'sellerSkuCode', i->'sellerSkuCode', 'statusCode', i->'statusCode'))
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'saleOrderItems') = 'array' THEN p_so->'saleOrderItems' ELSE '[]'::jsonb END) AS i
    ), '[]'::jsonb),
    'returns', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'code', r->'code', 'type', r->'type', 'statusCode', r->'statusCode', 'trackingStatus', r->'trackingStatus',
        'trackingNumber', r->'trackingNumber', 'shippingProvider', r->'shippingProvider',
        'inventoryReceivedDate', r->'inventoryReceivedDate', 'returnCompletedDate', r->'returnCompletedDate',
        'returnInvoiceDisplayCode', r->'returnInvoiceDisplayCode',
        'returnItems', coalesce((
          SELECT jsonb_agg(jsonb_build_object('saleOrderItemCode', ri->'saleOrderItemCode', 'itemSku', ri->'itemSku'))
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'returnItems') = 'array' THEN r->'returnItems' ELSE '[]'::jsonb END) AS ri
        ), '[]'::jsonb)))
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'returns') = 'array' THEN p_so->'returns' ELSE '[]'::jsonb END) AS r
    ), '[]'::jsonb)
  ));
$$;

CREATE OR REPLACE FUNCTION public.uc_orders_get(p_codes text[], p_budget_ms integer DEFAULT 4500)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_token   text;
  v_res     extensions.http_response;
  v_started timestamptz := clock_timestamp();
  v_code    text;
  v_content jsonb;
  v_orders  jsonb := '[]'::jsonb;
  v_pending text[] := '{}';
  v_stop    boolean := false;
BEGIN
  IF p_codes IS NULL OR coalesce(array_length(p_codes, 1), 0) = 0 THEN
    RETURN jsonb_build_object('orders', '[]'::jsonb, 'pending', '[]'::jsonb);
  END IF;
  IF array_length(p_codes, 1) > 40 THEN
    RAISE EXCEPTION 'uc_orders_get: at most 40 order codes per call';
  END IF;

  SELECT access_token INTO v_token FROM public.unicommerce_token;
  IF v_token IS NULL THEN
    RAISE EXCEPTION 'uc_orders_get: no Unicommerce token cached';
  END IF;

  -- 3 s per call and a 4.5 s budget before the next one starts: at most 7.5 s, inside PostgREST's 8 s statement timeout.
  PERFORM extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '3000');

  FOREACH v_code IN ARRAY p_codes LOOP
    IF v_stop OR extract(epoch FROM clock_timestamp() - v_started) * 1000 > p_budget_ms THEN
      v_stop := true;
      v_pending := v_pending || v_code;
      CONTINUE;
    END IF;
    BEGIN
      v_res := extensions.http((
        'POST',
        'https://brune.unicommerce.com/services/rest/v1/oms/saleorder/get',
        ARRAY[
          extensions.http_header('Authorization', 'bearer ' || v_token),
          extensions.http_header('Facility', 'brune')
        ],
        'application/json',
        jsonb_build_object('code', v_code)::text
      )::extensions.http_request);
      BEGIN
        v_content := v_res.content::jsonb;
      EXCEPTION WHEN others THEN
        v_content := NULL;
      END;
      IF v_res.status = 200 AND coalesce((v_content->>'successful')::boolean, false) AND v_content ? 'saleOrderDTO' THEN
        v_orders := v_orders || jsonb_build_array(jsonb_build_object(
          'code', v_code, 'ok', true, 'order', public.uc_trim_sale_order(v_content->'saleOrderDTO')));
      ELSE
        v_orders := v_orders || jsonb_build_array(jsonb_build_object(
          'code', v_code, 'ok', false, 'status', v_res.status,
          'errors', coalesce(v_content->'errors', jsonb_build_array(jsonb_build_object('description', 'HTTP ' || v_res.status::text)))));
      END IF;
    EXCEPTION WHEN others THEN
      v_orders := v_orders || jsonb_build_array(jsonb_build_object(
        'code', v_code, 'ok', false, 'status', 0,
        'errors', jsonb_build_array(jsonb_build_object('description', 'Unicommerce call failed: ' || SQLERRM))));
    END;
  END LOOP;

  RETURN jsonb_build_object('orders', v_orders, 'pending', to_jsonb(v_pending));
END;
$$;

REVOKE ALL ON FUNCTION public.uc_trim_sale_order(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.uc_trim_sale_order(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.uc_orders_get(text[], integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.uc_orders_get(text[], integer) TO service_role;
