// myntra-velocity v2
// Keeps public.myntra_order_lines current: one row per piece of every marketplace order in Unicommerce (Myntra, channel MYNTRAPPMP,
// and Nykaa Fashion, channel NYKAA_FASHION: the list is _shared/marketplaces.ts), so pipeline_health() can add the marketplaces' sales
// to Shopify's when it works out the days of stock left (migrations 038, 056). The table keeps its name; `channel` says which.
// Rules (which orders to read, how an order becomes rows): _shared/channel-velocity.ts (tested).
//
// Each run, for each marketplace on its own (a problem with one is recorded and the others still run):
//   1. lists the orders created in the last 75 days (30 days of velocity + 45 days in which an old order can still be returned):
//      Myntra by its order search; Nykaa by its shipping packages (_shared/marketplace-orders.ts: Unicommerce's order search fails on
//      Nykaa orders), all of them on the first run and afterwards only those updated since the last good run, plus the stored ones
//   2. reads from Unicommerce only the orders that need it: new ones, ones Unicommerce says changed, and young ones that could still
//      be returned and were last read over 6 hours ago (a return does not necessarily change the order's own `updated` time)
//   3. saves one row per piece: marketplace, SKU, order date, cancelled or not, and whether a return is expected or has been received
//   Orders not read in a run (more than 60 a marketplace, or out of time) wait for the next one.
//
// Every Unicommerce call goes through public.uc_post (ucPost), never straight from here. This function only READS Unicommerce.
//
// Schedule: 7 minutes past every hour (pg_cron, migration 038; 7 and 37 until migration 057 on 15 Dec 2026, header x-cron-key matching private_secrets.erp_stock_cron_key).
//
// Actions (POST { action } with the cron key, or with an admin user's JWT):
//   sync     — the scheduled run; { days? } widens the search (up to 120) for a backfill
//   status   — what is stored and how the last run went
// With the cron key and no action a run is made; with a JWT and no action the status is returned.
//
// The summary saved in app_settings.myntra_velocity_last_run: { at, ok, days, channels: { myntra: {...}, nykaa: {...} }, error?, ms },
// and Myntra's own figures at the top level as before (found, read, pieces, waiting, failed, skipped_items).

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { CORS, cronKeyValid, json, requireAdmin } from '../_shared/shopify-admin.ts';
import { ORDERS_PER_CALL, readSaleOrders, ucPost } from '../_shared/unicommerce.ts';
import { MARKETPLACES, type Marketplace, type MarketplaceId } from '../_shared/marketplaces.ts';
import { listOrders } from '../_shared/marketplace-orders.ts';
import {
  DAY_MS, LOOKBACK_DAYS, MAX_FETCH, isOpen, linesFromOrder, ordersToFetch, packageListing, withStored,
  type KnownOrder, type Line,
} from '../_shared/channel-velocity.ts';

// An edge function run is cut off at 150 s: stop reading orders at 100 s so the summary is always saved.
const RUN_BUDGET_MS = 100_000;
const MAX_DAYS = 120;
const LAST_RUN_KEY = 'myntra_velocity_last_run';

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const raw = await req.text();
  try {
    const body = raw ? JSON.parse(raw) : {};
    const cronKey = req.headers.get('x-cron-key');
    if (cronKey) {
      if (!(await cronKeyValid(admin, cronKey))) return json({ error: 'bad cron key' }, 401);
      return json(await dispatch(admin, { action: 'sync', ...body }));
    }
    const denied = await requireAdmin(admin, req);
    if (denied) return denied;
    return json(await dispatch(admin, { action: 'status', ...body }));
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

async function dispatch(admin: SupabaseClient, body: any) {
  switch (body.action) {
    case 'sync':   return await sync(admin, Math.min(MAX_DAYS, Math.max(1, Math.floor(Number(body.days) || LOOKBACK_DAYS))));
    case 'status': return await status(admin);
    default: throw new Error('action must be sync or status');
  }
}

// ── Sync ──────────────────────────────────────────────────────────────────────────────────────

async function sync(admin: SupabaseClient, days: number) {
  const startedAt = Date.now();
  const fromMs = startedAt - days * DAY_MS;
  const { data: last } = await admin.from('app_settings').select('value').eq('key', LAST_RUN_KEY).maybeSingle();
  const channels: Record<string, ChannelRun> = {};
  // Each marketplace gets an equal share of the run's time; one that finishes early leaves the rest to the next.
  for (const [i, mp] of MARKETPLACES.entries()) {
    const deadline = startedAt + Math.round(RUN_BUDGET_MS * (i + 1) / MARKETPLACES.length);
    // A backfill (`days` other than the usual) lists everything again, whatever the last run was.
    const lastOkAt = days === LOOKBACK_DAYS ? ((last?.value as any)?.channels?.[mp.id]?.ok_at ?? null) : null;
    channels[mp.id] = await syncChannel(admin, mp, fromMs, startedAt, deadline, lastOkAt);
  }
  const bad = MARKETPLACES.filter(m => !channels[m.id].ok);
  const m = channels.myntra;
  const summary = {
    at: new Date().toISOString(), ok: !bad.length, days,
    // Myntra's figures where they always were (earlier runs, the status action)
    found: m.found ?? 0, read: m.read ?? 0, pieces: m.pieces ?? 0, waiting: m.waiting ?? 0, failed: m.failed ?? [], skipped_items: m.skipped_items ?? [],
    channels,
    ...(bad.length ? { error: bad.map(x => `${x.label}: ${channels[x.id].error}`).join(' · ').slice(0, 500) } : {}),
    ms: Date.now() - startedAt,
  };
  await record(admin, summary);
  return summary;
}

type ChannelRun = {
  ok: boolean; ok_at?: string | null; listed_by?: string; found?: number; read?: number; pieces?: number; waiting?: number;
  failed?: string[]; skipped_items?: string[]; error?: string;
};

async function syncChannel(admin: SupabaseClient, mp: Marketplace, fromMs: number, startedAt: number, deadline: number, lastOkAt: string | null): Promise<ChannelRun> {
  try {
    const known = await knownOrders(admin, mp.id, fromMs);
    const post = (path: string, body: unknown) => ucPost(admin, path, body);
    let elements: Array<{ code: string; created: number; updated: number }>;
    let listedBy: string;
    if (mp.listBy === 'packages') {
      const plan = packageListing(lastOkAt, known.size, fromMs, startedAt);
      elements = withStored(await listOrders(post, mp, { fromMs: plan.fromMs, toMs: startedAt, dateType: plan.dateType }), known);
      listedBy = plan.dateType === 'CREATED' ? 'every package' : `packages updated since ${new Date(plan.fromMs).toISOString()}`;
    } else {
      elements = await listOrders(post, mp, { fromMs, toMs: startedAt, dateType: 'CREATED' });
      listedBy = 'order search';
    }
    const todo = ordersToFetch(elements, known, startedAt);

    let read = 0, lines = 0;
    const failed: string[] = [];
    const skipped: string[] = [];
    // The orders are read ORDERS_PER_CALL at a time (one Supabase API request, trimmed answers) and each group's pieces are saved with one
    // upsert, instead of one request to read and one to save per order (Supabase free plan: log ingestion and egress, 15 Dec 2026).
    const queue = todo.slice(0, MAX_FETCH);
    for (let i = 0; i < queue.length; i += ORDERS_PER_CALL) {
      if (Date.now() > deadline) break;
      const chunk = queue.slice(i, i + ORDERS_PER_CALL);
      const reads = await readSaleOrders(admin, chunk);
      const rows: any[] = [];
      for (const code of chunk) {
        const got = reads.get(code);
        if (!got || !('so' in got)) { failed.push(`${code}: ${got && 'error' in got ? got.error : 'not read'}`); continue; }
        const parsed = linesFromOrder(got.so, mp.id);
        skipped.push(...parsed.skipped);
        rows.push(...parsed.lines);
        read++;
        lines += parsed.lines.length;
      }
      if (rows.length) {
        const now = new Date().toISOString();
        const { error } = await admin.from('myntra_order_lines').upsert(rows.map(l => ({ ...l, synced_at: now })), { onConflict: 'item_code' });
        if (error) throw new Error(`could not save the pieces of ${chunk.join(', ')}: ${error.message}`);
      }
    }
    // The next listing of a package-listed channel starts from this run only if this run read everything it found to read: an order
    // left for later (out of time, more than MAX_FETCH, a failed read) must still be in the next run's list.
    const complete = read === todo.length && !failed.length;
    return {
      ok: true, ok_at: complete ? new Date(startedAt).toISOString() : lastOkAt, listed_by: listedBy, found: elements.length, read, pieces: lines,
      waiting: Math.max(0, todo.length - read - failed.length), failed: failed.slice(0, 5), skipped_items: skipped.slice(0, 10),
    };
  } catch (err) {
    // The last good run stays the one the next listing starts from.
    return { ok: false, ok_at: lastOkAt, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
  }
}

async function record(admin: SupabaseClient, value: Record<string, unknown>) {
  await admin.from('app_settings').upsert({ key: LAST_RUN_KEY, value }, { onConflict: 'key' });
}

// What is already stored for one marketplace's orders in the range, one entry per order.
async function knownOrders(admin: SupabaseClient, channel: MarketplaceId, fromMs: number): Promise<Map<string, KnownOrder>> {
  const byOrder = new Map<string, Array<{ ordered_ms: number; updated_ms: number; synced_ms: number } & Pick<Line, 'cancelled' | 'return_state'>>>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from('myntra_order_lines')
      .select('order_code, ordered_at, uc_updated_at, synced_at, cancelled, return_state')
      .eq('channel', channel).gte('ordered_at', new Date(fromMs).toISOString()).order('item_code').range(from, from + 999);
    if (error) throw new Error(`could not read the stored pieces: ${error.message}`);
    for (const r of data ?? []) {
      const rows = byOrder.get(r.order_code as string) ?? [];
      rows.push({
        ordered_ms: Date.parse(r.ordered_at as string), updated_ms: Date.parse(r.uc_updated_at as string), synced_ms: Date.parse(r.synced_at as string),
        cancelled: !!r.cancelled, return_state: (r.return_state as Line['return_state']) ?? null,
      });
      byOrder.set(r.order_code as string, rows);
    }
    if ((data ?? []).length < 1000) break;
  }
  const out = new Map<string, KnownOrder>();
  for (const [code, rows] of byOrder) {
    out.set(code, {
      updated_ms: Math.max(...rows.map(r => r.updated_ms)),
      synced_ms: Math.min(...rows.map(r => r.synced_ms)),
      ordered_ms: rows[0].ordered_ms,
      open: isOpen(rows),
    });
  }
  return out;
}

// ── Status ────────────────────────────────────────────────────────────────────────────────────

async function status(admin: SupabaseClient) {
  const since30 = new Date(Date.now() - 30 * DAY_MS).toISOString();
  const channels: Record<string, unknown> = {};
  for (const mp of MARKETPLACES) {
    const count = async (apply: (q: any) => any) => {
      const { count: n, error } = await apply(admin.from('myntra_order_lines').select('item_code', { count: 'exact', head: true }).eq('channel', mp.id));
      if (error) throw new Error(error.message);
      return n ?? 0;
    };
    const edge = async (ascending: boolean) => {
      const { data } = await admin.from('myntra_order_lines').select('ordered_at').eq('channel', mp.id).order('ordered_at', { ascending }).limit(1);
      return data?.[0]?.ordered_at ?? null;
    };
    channels[mp.id] = {
      pieces: await count(q => q),
      cancelled: await count(q => q.eq('cancelled', true)),
      return_expected: await count(q => q.eq('return_state', 'expected')),
      return_received: await count(q => q.eq('return_state', 'received')),
      sold_last_30_days: await count(q => q.eq('cancelled', false).gte('ordered_at', since30)),
      first_order: await edge(true),
      last_order: await edge(false),
    };
  }
  const { data: last } = await admin.from('app_settings').select('value').eq('key', LAST_RUN_KEY).maybeSingle();
  return { channels, last_run: last?.value ?? null };
}
