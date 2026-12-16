-- 16 Dec 2026 (Supabase free plan, log ingestion): accounting-ledger now reads sale orders 10 at a time through
-- public.uc_orders_get, like the Myntra jobs (migration 059). The trimmed order must therefore also keep what the ledger reads
-- (_shared/order-facts.ts and accounting-ledger's unicommerce()):
--   order: displayOrderDateTime
--   saleOrderItems[]: sellingPrice
--   shippingPackages[]: code, invoiceDisplayCode
--   addresses[]: id, state, stateName        (place of supply; no names, streets or phone numbers)
--   billingAddress: id, state, stateName
-- Only fields are added, so myntra-velocity and myntra-returns read what they read before.
-- The list is checked by _shared/ledger-uc-fields.test.ts: a new field the ledger reads has to be added here.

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
    'displayOrderDateTime', p_so->'displayOrderDateTime',
    'billingAddress', CASE WHEN jsonb_typeof(p_so->'billingAddress') = 'object' THEN jsonb_build_object(
      'id', p_so->'billingAddress'->'id', 'state', p_so->'billingAddress'->'state', 'stateName', p_so->'billingAddress'->'stateName') END,
    'addresses', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', a->'id', 'state', a->'state', 'stateName', a->'stateName') ORDER BY n)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'addresses') = 'array' THEN p_so->'addresses' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(a, n)
    ), '[]'::jsonb),
    'shippingPackages', coalesce((
      SELECT jsonb_agg(jsonb_build_object('code', p->'code', 'invoiceDisplayCode', p->'invoiceDisplayCode') ORDER BY n)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'shippingPackages') = 'array' THEN p_so->'shippingPackages' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(p, n)
    ), '[]'::jsonb),
    'saleOrderItems', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'code', i->'code', 'itemSku', i->'itemSku', 'sellerSkuCode', i->'sellerSkuCode', 'statusCode', i->'statusCode',
        'sellingPrice', i->'sellingPrice') ORDER BY n)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'saleOrderItems') = 'array' THEN p_so->'saleOrderItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(i, n)
    ), '[]'::jsonb),
    'returns', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'code', r->'code', 'type', r->'type', 'statusCode', r->'statusCode', 'trackingStatus', r->'trackingStatus',
        'trackingNumber', r->'trackingNumber', 'shippingProvider', r->'shippingProvider',
        'inventoryReceivedDate', r->'inventoryReceivedDate', 'returnCompletedDate', r->'returnCompletedDate',
        'returnInvoiceDisplayCode', r->'returnInvoiceDisplayCode',
        'returnItems', coalesce((
          SELECT jsonb_agg(jsonb_build_object('saleOrderItemCode', ri->'saleOrderItemCode', 'itemSku', ri->'itemSku') ORDER BY m)
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'returnItems') = 'array' THEN r->'returnItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS u(ri, m)
        ), '[]'::jsonb)) ORDER BY n)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_so->'returns') = 'array' THEN p_so->'returns' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(r, n)
    ), '[]'::jsonb)
  ));
$$;

REVOKE ALL ON FUNCTION public.uc_trim_sale_order(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.uc_trim_sale_order(jsonb) TO service_role;
