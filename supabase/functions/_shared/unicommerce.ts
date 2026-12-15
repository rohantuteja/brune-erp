// Unicommerce (Uniware) REST client shared by edge functions.
//
// Auth: OAuth2 against the tenant's /oauth/token (client_id "my-trusted-client").
// Credentials come from the UNICOMMERCE_USERNAME / UNICOMMERCE_PASSWORD function
// secrets. The token is cached in public.unicommerce_token: reused while valid,
// renewed with the refresh token when expired, and only replaced by a password
// login when the refresh fails (refresh tokens last ~30 days).
//
// API calls go out from the database, not from here (see ucPost).
//
// Stock lives in one facility on one shelf, as set up by the opening stock load.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

const TENANT = Deno.env.get('UNICOMMERCE_TENANT') ?? 'brune';
const SHELF = 'DEFAULT';
const BASE = `https://${TENANT}.unicommerce.com`;
const CLIENT_ID = 'my-trusted-client';
const EXPIRY_MARGIN_MS = 10 * 60 * 1000;

type Token = { access_token: string; refresh_token?: string; expires_in?: number };

async function requestToken(params: Record<string, string>): Promise<Token | null> {
  const res = await fetch(`${BASE}/oauth/token`, {
    method: 'POST',
    // Form body, not query params, so the password never lands in a URL or log.
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  const tok = await res.json().catch(() => null);
  return res.ok && tok?.access_token ? tok : null;
}

async function getAccessToken(admin: SupabaseClient, forceRenew = false): Promise<string> {
  const { data: cached } = await admin.from('unicommerce_token').select('*').maybeSingle();
  if (!forceRenew && cached && Date.parse(cached.expires_at) - EXPIRY_MARGIN_MS > Date.now()) {
    return cached.access_token;
  }

  let tok = cached?.refresh_token
    ? await requestToken({ grant_type: 'refresh_token', refresh_token: cached.refresh_token })
    : null;
  if (!tok) {
    const username = Deno.env.get('UNICOMMERCE_USERNAME');
    const password = Deno.env.get('UNICOMMERCE_PASSWORD');
    if (!username || !password) throw new Error('Unicommerce login not configured');
    tok = await requestToken({ grant_type: 'password', username, password });
    if (!tok) throw new Error('Unicommerce login failed — check the username/password secrets');
  }

  await admin.from('unicommerce_token').upsert({
    id: true,
    access_token: tok.access_token,
    refresh_token: tok.refresh_token ?? cached?.refresh_token ?? null,
    expires_at: new Date(Date.now() + (tok.expires_in ?? 3600) * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  });
  return tok.access_token;
}

// The token's expiry is only checked once every TOKEN_RECHECK_MS, not before every call: getAccessToken renews it
// EXPIRY_MARGIN_MS (10 minutes) before it expires and public.uc_post reads the token from the table itself, so a check
// before each call only added one Supabase API request per Unicommerce call (about 22,000 a day on 15 Dec 2026, a third of
// the API gateway log lines on the free plan). A 401 still forces a renewal at once.
export const TOKEN_RECHECK_MS = 5 * 60 * 1000;
let tokenCheckedAt = 0;

async function ensureToken(admin: SupabaseClient, force = false): Promise<void> {
  if (force || Date.now() - tokenCheckedAt > TOKEN_RECHECK_MS) {
    await getAccessToken(admin, force);
    tokenCheckedAt = Date.now();
  }
}

// POST to the Uniware REST API. Retries once with a renewed token on 401.
// Network failures throw; API-level failures come back as { successful: false }.
//
// Uniware only accepts its API from whitelisted IP addresses and edge functions
// have no fixed one, so the request is made by the database (public.uc_post,
// migration 009) from its whitelisted address, with the token cached in
// unicommerce_token. The host and facility are fixed there.
// A 403 "Access Denied" page is Uniware refusing the caller's IP address (its
// IP restriction), not a token problem, so it isn't retried.
export async function ucPost(admin: SupabaseClient, path: string, body: unknown): Promise<any> {
  const call = async () => {
    const { data, error } = await admin.rpc('uc_post', { p_path: path, p_body: body });
    if (error) throw new Error(`Unicommerce call failed: ${error.message}`);
    const text = String(data?.content ?? '');
    let parsed: any = {};
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: Number(data?.status), data: parsed, text };
  };
  await ensureToken(admin);
  let r = await call();
  if (r.status === 401) {
    await ensureToken(admin, true);
    r = await call();
  }
  if (r.status >= 400 && r.data?.successful === undefined) {
    const why = r.status === 403 && /Access Denied/i.test(r.text)
      ? "Unicommerce refused the database's IP address (Access Denied) — check the IP restriction in Unicommerce"
      : (r.data?.error_description || r.data?.error || '').toString().slice(0, 150);
    return { successful: false, errors: [{ description: `HTTP ${r.status}${why ? `: ${why}` : ''}` }] };
  }
  return r.data;
}

export function ucErrorText(data: any): string {
  const errs = (data?.errors ?? []).map((e: any) => e.description || e.message).filter(Boolean);
  return errs.join('; ') || 'Unicommerce rejected the request';
}

// ── Reading many sale orders at once ────────────────────────────────────────────────────────────────────────────────
// public.uc_orders_get (migration 059) reads up to ORDERS_PER_CALL orders in ONE Supabase API request, from the database's whitelisted
// address like uc_post, and sends back only the fields the ERP uses (public.uc_trim_sale_order). Reading them one by one cost one API
// request and one whole Unicommerce answer (about 6 KB) per order: a returns sweep of 200 orders was 200 requests and 1.3 MB, and is
// now about 20 requests and 0.15 MB (Supabase free plan: log ingestion and egress, 15 Dec 2026).
export const ORDERS_PER_CALL = 10;
export type SaleOrderRead = { so: any } | { error: string };

// One order the old way (a whole Unicommerce answer through uc_post): the fallback when the batch call itself fails.
async function readOneSaleOrder(admin: SupabaseClient, code: string): Promise<SaleOrderRead> {
  try {
    const r = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code });
    return r?.successful && r.saleOrderDTO ? { so: r.saleOrderDTO } : { error: ucErrorText(r) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// Reads the sale orders with these codes. Every code gets an answer: { so } (the order, trimmed to the fields the ERP reads) or
// { error } (what Unicommerce or the call said). Never throws: a problem with one order, or with the batch call, only shows in the
// answers, so a job goes on with the rest. The token is checked like ucPost does; a 401 renews it once and asks again.
export async function readSaleOrders(admin: SupabaseClient, codes: string[]): Promise<Map<string, SaleOrderRead>> {
  const out = new Map<string, SaleOrderRead>();
  let todo = [...new Set(codes.map(String))];
  let renewed = false;
  const maxRounds = Math.ceil(todo.length / ORDERS_PER_CALL) * 3 + 3;
  for (let round = 0; todo.length && round < maxRounds; round++) {
    const slice = todo.slice(0, ORDERS_PER_CALL);
    todo = todo.slice(ORDERS_PER_CALL);
    try { await ensureToken(admin); }
    catch (err) { for (const code of slice) out.set(code, { error: err instanceof Error ? err.message : String(err) }); continue; }

    const { data, error } = await admin.rpc('uc_orders_get', { p_codes: slice });
    if (error || !Array.isArray(data?.orders)) {
      for (const code of slice) out.set(code, await readOneSaleOrder(admin, code));
      continue;
    }
    const again: string[] = [];
    const slow: string[] = [];
    for (const o of data.orders) {
      const code = String(o?.code);
      if (o?.ok) out.set(code, { so: o.order });
      else if (o?.status === 401 && !renewed) again.push(code);
      else if (o?.status === 0) slow.push(code); // the call failed or timed out inside the database (3 s limit there)
      else out.set(code, { error: ucErrorText({ errors: o?.errors }) });
    }
    // A slow Unicommerce answer gets one more try the one-by-one way (7 s limit), as before batching, so it is not skipped for a whole run.
    for (const code of slow) out.set(code, await readOneSaleOrder(admin, code));
    if (again.length) {
      renewed = true;
      try { await ensureToken(admin, true); }
      catch (err) { for (const code of again.splice(0)) out.set(code, { error: err instanceof Error ? err.message : String(err) }); }
    }
    const pending = (Array.isArray(data.pending) ? data.pending : []).map(String);
    for (const code of slice) if (!out.has(code) && !again.includes(code) && !pending.includes(code)) out.set(code, { error: 'no answer from Unicommerce' });
    todo = [...again, ...pending, ...todo];
  }
  for (const code of todo) if (!out.has(code)) out.set(code, { error: 'not read in time' });
  return out;
}

// Whether a SKU exists in the Unicommerce catalog. (The inventory snapshot API
// can't answer this: it reports SKUs that never held stock as invalid.)
// Throws if the lookup itself fails, so an outage isn't mistaken for "missing".
export async function skuExists(admin: SupabaseClient, sku: string): Promise<boolean> {
  const data = await ucPost(admin, '/services/rest/v1/catalog/itemType/get', { skuCode: sku });
  if (data?.successful === true && data.itemTypeDTO) return true;
  if ((data?.errors ?? []).some((e: any) => e.message === 'INVALID_ITEM_TYPE')) return false;
  throw new Error(`Unicommerce SKU lookup failed: ${ucErrorText(data)}`);
}

// Create (or edit) a catalog SKU. Returns null on success, or the error text.
export async function createOrEditItemType(admin: SupabaseClient, itemType: Record<string, unknown>): Promise<string | null> {
  const data = await ucPost(admin, '/services/rest/v1/catalog/itemType/createOrEdit', { itemType });
  return data?.successful ? null : ucErrorText(data);
}

// Create (or edit) a product category. Returns null on success, or the error text.
export async function addOrEditCategory(
  admin: SupabaseClient, code: string, name: string, gstTaxTypeCode: string,
): Promise<string | null> {
  const data = await ucPost(admin, '/services/rest/v1/product/category/addOrEdit', { category: { code, name, gstTaxTypeCode } });
  return data?.successful ? null : ucErrorText(data);
}

// A sale order by code (for Shopify orders, the numeric Shopify order ID), or
// null if Unicommerce doesn't have it. Throws if the lookup itself fails.
export async function getSaleOrder(admin: SupabaseClient, code: string): Promise<{ status: string } | null> {
  const data = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code });
  if (data?.successful && data.saleOrderDTO) return { status: data.saleOrderDTO.status };
  if ((data?.errors ?? []).some((e: any) => e.message === 'INVALID_SALE_ORDER_CODE')) return null;
  throw new Error(`Unicommerce order lookup failed: ${ucErrorText(data)}`);
}

// A sale order with its items and returns, or null if Unicommerce doesn't have
// it. Item codes are the Shopify line item IDs (suffixed per unit when a line
// has more than one). Throws if the lookup itself fails.
export type UcOrder = {
  status: string;
  items: Array<{ code: string; sku: string; status: string }>;
  returns: Array<{ code: string; type: string; status: string; received: boolean; items: Array<{ code: string; sku: string }> }>;
};

export async function getSaleOrderDetail(admin: SupabaseClient, code: string): Promise<UcOrder | null> {
  const data = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code });
  const so = data?.successful ? data.saleOrderDTO : null;
  if (!so) {
    if ((data?.errors ?? []).some((e: any) => e.message === 'INVALID_SALE_ORDER_CODE')) return null;
    throw new Error(`Unicommerce order lookup failed: ${ucErrorText(data)}`);
  }
  return {
    status: so.status,
    items: (so.saleOrderItems ?? []).map((i: any) => ({ code: String(i.code), sku: i.itemSku, status: i.statusCode })),
    returns: (so.returns ?? []).map((r: any) => ({
      code: r.code,
      type: r.type,
      status: r.statusCode,
      received: r.statusCode === 'RETURNED' || !!r.inventoryReceivedDate || !!r.returnCompletedDate,
      items: (r.returnItems ?? []).map((i: any) => ({ code: String(i.saleOrderItemCode), sku: i.itemSku })),
    })),
  };
}

// Receive a return in Unicommerce (as an RTO or customer return would be at
// the warehouse): every item of the return at once, as good stock on the
// shelf. Unicommerce completes the putaway itself and issues its return
// invoice. Returns null on success, or the error text.
export async function completeReturn(
  admin: SupabaseClient, saleOrderCode: string, itemCodes: string[], reason: string,
): Promise<string | null> {
  const data = await ucPost(admin, '/services/rest/v1/oms/returns/complete', {
    saleOrderCode,
    saleOrderItems: itemCodes.map(code => ({ code, status: 'GOOD_INVENTORY', shelfCode: SHELF, reason: reason.slice(0, 100) })),
  });
  return data?.successful ? null : ucErrorText(data);
}

// Sellable stock per SKU: available (inventory) and reserved for open orders
// (inventoryBlocked). SKUs that never held stock are absent.
export async function stockSnapshot(admin: SupabaseClient, skus: string[]) {
  const data = await ucPost(admin, '/services/rest/v1/inventory/inventorySnapshot/get', { itemTypeSKUs: skus });
  const out: Record<string, { available: number; reserved: number }> = {};
  for (const s of data?.inventorySnapshots ?? []) {
    out[s.itemTypeSKU] = { available: s.inventory ?? 0, reserved: s.inventoryBlocked ?? 0 };
  }
  return out;
}

// Add or remove sellable stock. Returns null on success, or the error text.
export async function adjustStock(
  admin: SupabaseClient, sku: string, qty: number, type: 'ADD' | 'REMOVE', remarks: string,
): Promise<string | null> {
  const data = await ucPost(admin, '/services/rest/v1/inventory/adjust', {
    inventoryAdjustment: {
      itemSKU: sku,
      quantity: qty,
      shelfCode: SHELF,
      inventoryType: 'GOOD_INVENTORY',
      adjustmentType: type,
      remarks: remarks.slice(0, 200),
    },
  });
  return data?.successful ? null : ucErrorText(data);
}
