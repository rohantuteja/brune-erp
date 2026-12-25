// The job that receives a marketplace's returns in Unicommerce once its courier position says the parcel is back with us. Two
// functions run it, each on its own orders, tables, settings and schedule:
//   myntra-returns   channel MYNTRAPPMP      docs/myntra-returns.md
//   nykaa-returns    channel NYKAA_FASHION   docs/nykaa-fashion.md
// Everything that differs between them is in RETURNS_MARKETS below (and the marketplace's rules in _shared/myntra-returns.ts).
// `<settings>` is myntra_returns or nykaa_returns.
//
// Owner's rule (17 Nov 2026): the team is small and cannot check every parcel; whatever the courier has brought back is
// received as good stock, and the odd wrong or damaged piece is fixed by hand afterwards.
//
// Each run:
//   1. takes the Myntra orders that still have a return open (myntra_order_lines.return_state = 'expected', kept by myntra-velocity)
//   2. reads each from Unicommerce (oms/saleorder/get), a rotating share of them when there are more than fit in the run
//   3. a return that is RETURN_EXPECTED / COURIER_ALLOCATED and whose tracking is RTO_DELIVERED_TO_SELLER or
//      CIR_DELIVERED_TO_SELLER is claimed in public.myntra_returns (exactly once), received through oms/returns/complete as
//      GOOD_INVENTORY, then the order is read again to prove Unicommerce took it. Proven → 'received'. Unicommerce refused →
//      'failed' (back-off, five tries). Unicommerce said yes but the order still shows it open → 'unverified' (never retried:
//      a second receive could add the piece twice). Anything odd about the return → 'attention'.
//   4. myntra_order_lines is refreshed for the order, so Pipeline Health's Myntra velocity sees the return at once; the accounting
//      ledger reads Unicommerce's return invoice at its next run (every open Myntra order is re-read each hour).
//   5. (v2) every return still open is kept in myntra_open_returns (the list on the Myntra returns panel): tracking, parcel, pieces,
//      and, asked once per return through oms/return/get, the day Myntra opened it and the customer's reason. A run asks for at most
//      DETAIL_MAX of these, so the first runs fill the list in while later ones only move the tracking on.
//
// Every Unicommerce call goes through public.uc_post (ucPost), never straight from here. Nothing but Unicommerce's own
// receive call changes anything there, and the ERP never adds stock itself (Unicommerce puts the piece back).
//
// Dry mode: until app_settings.<settings>_mode is "live" a run only READS Unicommerce and reports what it would do.
// app_settings.<settings>_limit caps the returns one live run receives (default 1: first live run, check it, then raise).
//
// Schedule: 17 minutes past every hour (pg_cron, migration 039; 17 and 47 until migration 057 on 15 Dec 2026, header x-cron-key matching private_secrets.erp_stock_cron_key).
//
// Actions (POST { action }; admin user's JWT, or for the ones marked * the x-cron-key header too):
//   status *      — mode, limit, counts per status, open returns by where they are, the last run, rows needing a person
//   sweep *       — { dry?: false } run now; dry (default) only reports. Acts only when the mode is live and dry is false
//   receive *     — { order, return_code } receive ONE return now, whatever the mode (for a first test); only a return the
//                   rules would receive on their own
//   retry *       — { return_code } a failed / attention return is tried again at the next run
//   resolve       — { return_code, note? } a person handled it in Unicommerce: close it here (admin JWT only)
//   set_mode      — { mode: "dry"|"live", limit? } (admin JWT only)
// With the cron key and no action a run is made; with a JWT and no action the status is returned.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { CORS, cronKeyValid, json, requireAdmin, setting } from './shopify-admin.ts';
import { completeReturn, ORDERS_PER_CALL, readSaleOrders, ucErrorText, ucPost } from './unicommerce.ts';
import { linesFromOrder } from './channel-velocity.ts';
import { marketplaceById, marketplaceByChannel, type Marketplace } from './marketplaces.ts';
import {
  MAX_ATTEMPTS, MYNTRA_RULES, NYKAA_RULES, decide, detailRequest, needsDetail, openReturnsOf, openRow, parseDetail, readReturns, receivedIn, remarksFor, retryAt,
  returnInvoiceOf, staleCodes, unsettledOrders,
  type Known, type OpenReturn, type OpenRow, type ReturnDetail, type ReturnRules, type SeenOpen,
} from './myntra-returns.ts';

export type ReturnsMarket = Marketplace & {
  log: string;          // one row per return the job has acted on
  open: string;         // one row per return still open
  settings: string;     // its app_settings: <settings>_mode, _limit, _cursor, _last_run
  rules: ReturnRules;
};

export const RETURNS_MARKETS: Record<'myntra' | 'nykaa', ReturnsMarket> = {
  myntra: { ...marketplaceById('myntra')!, log: 'myntra_returns', open: 'myntra_open_returns', settings: 'myntra_returns', rules: MYNTRA_RULES },
  nykaa: { ...marketplaceById('nykaa')!, log: 'nykaa_returns', open: 'nykaa_open_returns', settings: 'nykaa_returns', rules: NYKAA_RULES },
};

// An edge function run is cut off at 150 s. Reading orders stops at 85 s so the summary is always saved.
const READ_BUDGET_MS = 85_000;
// A receive takes a few seconds (the call, a second read, the log); none is started after 115 s, so the run always ends in time and
// whatever is left is received by the next one.
const RECEIVE_BUDGET_MS = 115_000;
// Returns whose opening date and reason are asked for in one run (one Unicommerce call each). 40 fits well inside the read budget; the
// first runs fill the whole list in, and after that only a new return costs a call.
const DETAIL_MAX = 40;
const MAX_LIMIT = 200;

type Row = Known & { return_code: string; order_code: string; status: string };

// What a function serves (its own marketplace's returns).
export function returnsJob(m: ReturnsMarket) {
  return {
    handle: (req: Request) => handle(m, req),
    sweep: (admin: SupabaseClient, opts: { act: boolean; record: boolean }) => sweep(admin, m, opts),
  };
}

async function handle(m: ReturnsMarket, req: Request): Promise<Response> {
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
      if (!body.action) return json(await sweep(admin, m, { act: true, record: true }));
      if (!['status', 'sweep', 'receive', 'retry'].includes(body.action)) return json({ error: 'that action needs an admin user' }, 403);
      return json(await dispatch(admin, m, body));
    }
    const denied = await requireAdmin(admin, req);
    if (denied) return denied;
    return json(await dispatch(admin, m, { action: 'status', ...body }));
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

async function dispatch(admin: SupabaseClient, m: ReturnsMarket, body: any) {
  switch (body.action) {
    case 'status':   return await status(admin, m);
    case 'sweep':    return await sweep(admin, m, { act: body.dry === false, record: body.dry === false });
    case 'receive':  return await receiveOne(admin, m, String(body.order ?? ''), String(body.return_code ?? ''));
    case 'retry':    return await retry(admin, m, String(body.return_code ?? ''));
    case 'resolve':  return await resolve(admin, m, String(body.return_code ?? ''), String(body.note ?? ''));
    case 'set_mode': return await setMode(admin, m, body);
    default: throw new Error('action must be status, sweep, receive, retry, resolve or set_mode');
  }
}

// ── Settings ──────────────────────────────────────────────────────────────────────────────────

async function config(admin: SupabaseClient, m: ReturnsMarket) {
  return {
    mode: await setting(admin, `${m.settings}_mode`, 'dry'),
    limit: Math.max(0, Math.floor(Number(await setting(admin, `${m.settings}_limit`, '1')) || 0)),
  };
}

async function setMode(admin: SupabaseClient, m: ReturnsMarket, body: any) {
  const mode = String(body.mode ?? '');
  if (mode !== 'dry' && mode !== 'live') throw new Error('mode must be dry or live');
  const writes: Array<{ key: string; value: unknown }> = [{ key: `${m.settings}_mode`, value: mode }];
  if (body.limit !== undefined) {
    const limit = Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error(`limit must be a whole number from 1 to ${MAX_LIMIT}`);
    writes.push({ key: `${m.settings}_limit`, value: limit });
  }
  const { error } = await admin.from('app_settings').upsert(writes, { onConflict: 'key' });
  if (error) throw new Error(error.message);
  return await status(admin, m);
}

// ── Reading Unicommerce ───────────────────────────────────────────────────────────────────────

async function readOrder(admin: SupabaseClient, code: string): Promise<any> {
  const r = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code });
  if (!r?.successful || !r.saleOrderDTO) throw new Error(`Unicommerce order ${code}: ${ucErrorText(r)}`);
  return r.saleOrderDTO;
}

// The Myntra orders that still have a return open, by Unicommerce order code.
async function openOrders(admin: SupabaseClient, m: ReturnsMarket): Promise<string[]> {
  const codes = new Set<string>();
  for (let from = 0; ; from += 1000) {
    // The table holds every marketplace's pieces (migration 056): only Myntra's returns are received by this job.
    const { data, error } = await admin.from('myntra_order_lines').select('order_code')
      .eq('channel', m.id).eq('return_state', 'expected').eq('cancelled', false).order('item_code').range(from, from + 999);
    if (error) throw new Error(`could not read the open Myntra returns: ${error.message}`);
    for (const r of data ?? []) codes.add(String(r.order_code));
    if ((data ?? []).length < 1000) break;
  }
  return [...codes].sort();
}

async function knownRows(admin: SupabaseClient, m: ReturnsMarket): Promise<Map<string, Row>> {
  const { data, error } = await admin.from(m.log).select('return_code, order_code, status, attempts, next_try_at, claimed_at');
  if (error) throw new Error(`could not read the returns log: ${error.message}`);
  return new Map((data ?? []).map(r => [String(r.return_code), r as Row]));
}

// ── The list of open returns (v2) ─────────────────────────────────────────────────────────────

type OpenKnown = SeenOpen & { order_code: string };

// What the list holds now. null when it cannot be read (the table is missing, a database hiccup): the run then leaves the list alone.
async function knownOpen(admin: SupabaseClient, m: ReturnsMarket): Promise<Map<string, OpenKnown> | null> {
  const out = new Map<string, OpenKnown>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from(m.open).select('return_code, order_code, opened_at, reason, detail_fetched_at')
      .order('return_code').range(from, from + 999);
    if (error) return null;
    for (const r of data ?? []) out.set(String(r.return_code), r as OpenKnown);
    if ((data ?? []).length < 1000) break;
  }
  return out;
}

// When Myntra opened the return and why (oms/return/get, through uc_post). A failed call is simply tried again by a later run.
async function fetchDetail(admin: SupabaseClient, ret: OpenReturn): Promise<ReturnDetail | null> {
  try { return parseDetail(await ucPost(admin, '/services/rest/v1/oms/return/get', detailRequest(ret))); }
  catch { return null; }
}

// Writes the rows seen open and drops the ones that are not open any more. Returns an error text instead of throwing: the list never
// stops a run, and the returns that are back are received before this is reached.
async function saveOpen(admin: SupabaseClient, m: ReturnsMarket, rows: OpenRow[], stale: string[]): Promise<string | null> {
  try {
    for (let i = 0; i < rows.length; i += 100) {
      const { error } = await admin.from(m.open).upsert(rows.slice(i, i + 100), { onConflict: 'return_code' });
      if (error) return `could not save the open returns: ${error.message}`;
    }
    for (let i = 0; i < stale.length; i += 100) {
      const { error } = await admin.from(m.open).delete().in('return_code', stale.slice(i, i + 100));
      if (error) return `could not drop returns that are no longer open: ${error.message}`;
    }
    return null;
  } catch (e) { return e instanceof Error ? e.message : String(e); }
}

// ── Sweep ─────────────────────────────────────────────────────────────────────────────────────

async function sweep(admin: SupabaseClient, m: ReturnsMarket, opts: { act: boolean; record: boolean }) {
  const startedAt = Date.now();
  const cfg = await config(admin, m);
  const act = opts.act && cfg.mode === 'live';
  try {
    const codes = await openOrders(admin, m);
    const known = await knownRows(admin, m);
    // The list of open returns (v2): what it holds now, so a return whose opening date was already read is not asked for again.
    // The list is secondary: if its table is missing or unreadable the returns are still received, and the run says so.
    const listedOrNull = opts.record ? await knownOpen(admin, m) : null;
    const listOn = listedOrNull !== null;
    const listed = listedOrNull ?? new Map<string, OpenKnown>();
    const rows: OpenRow[] = [];
    const seen = new Set<string>();
    const readOrders = new Set<string>();
    // Rotate through the orders so every one is read in turn when there are more than fit in one run.
    const cursor = codes.length ? Math.max(0, Math.floor(Number(await setting(admin, `${m.settings}_cursor`, '0')) || 0)) % codes.length : 0;

    const out = {
      at: new Date().toISOString(), mode: cfg.mode, acted: act, limit: cfg.limit,
      open_orders: codes.length, looked_at: 0,
      would_receive: [] as Array<{ order: string; return_code: string; kind: string; awb: string | null; skus: string[] }>,
      received: [] as string[], failed: [] as string[], unverified: [] as string[],
      waiting: {} as Record<string, number>, attention: [] as string[], already_done: 0, already_logged: 0,
      deferred: 0, unreadable: [] as string[], listed: 0, details: 0, list_error: null as string | null,
      settled_read: 0, closed: [] as string[], ms: 0,
    };

    // Log rows that never finished whose order no longer has a return open: a receive that timed out after Unicommerce took it (RP0037,
    // 19 Nov 2026) leaves the order cancelled / returned, so the loop below never reads it and the row would stay failed for ever.
    // Read those orders too, only to close the rows Unicommerce shows received; nothing is ever called to receive them again.
    if (act) {
      for (const orderCode of unsettledOrders([...known.values()], new Set(codes))) {
        if (Date.now() - startedAt > READ_BUDGET_MS / 2) break;
        let so: any;
        try { so = await readOrder(admin, orderCode); }
        catch (err) { out.unreadable.push(err instanceof Error ? err.message : String(err)); continue; }
        out.settled_read++;
        for (const rc of readReturns(so, m.rules).receivedCodes) if (await closeIfReceived(admin, m, so, rc, known.get(rc))) out.closed.push(rc);
      }
    }

    let attempted = 0;
    for (let k = 0; k < codes.length;) {
      if (Date.now() - startedAt > READ_BUDGET_MS) break;
      // The orders are read ORDERS_PER_CALL at a time (one Supabase API request, trimmed answers), then handled one by one as before.
      const chunk: string[] = [];
      for (let j = k; j < codes.length && chunk.length < ORDERS_PER_CALL; j++) chunk.push(codes[(cursor + j) % codes.length]);
      k += chunk.length;
      const reads = await readSaleOrders(admin, chunk);
      for (const code of chunk) {
      const read = reads.get(code);
      if (!read || !('so' in read)) { out.unreadable.push(`Unicommerce order ${code}: ${read && 'error' in read ? read.error : 'not read'}`); out.looked_at++; continue; }
      const so: any = read.so;
      out.looked_at++;

      const reading = readReturns(so, m.rules);
      out.already_done += reading.received;
      if (listOn) {
        readOrders.add(String(so.code));
        for (const ret of openReturnsOf(reading)) {
          seen.add(ret.code);
          const before = listed.get(ret.code);
          let detail: ReturnDetail | null = null;
          if (needsDetail(before) && out.details < DETAIL_MAX && Date.now() - startedAt < READ_BUDGET_MS) { detail = await fetchDetail(admin, ret); out.details++; }
          rows.push(openRow(String(so.code), ret, before, detail, new Date().toISOString()));
        }
      }
      // A log row that says failed / working / unverified for a return Unicommerce now shows received (a call that timed out after
      // Unicommerce took it, a slow answer, or a person receiving it by hand) is closed, so nothing waits on it for nothing.
      if (act) for (const code of reading.receivedCodes) await closeIfReceived(admin, m, so, code, known.get(code));
      for (const w of reading.waiting) out.waiting[w.tracking || '(none)'] = (out.waiting[w.tracking || '(none)'] ?? 0) + 1;

      for (const a of reading.attention) {
        out.attention.push(`${a.code}: ${a.reason}`);
        if (act && !known.has(a.code) && a.ret) await logAttention(admin, m, so.code, a.ret, a.reason);
      }

      for (const ret of reading.receive) {
        const decision = decide(known.get(ret.code), Date.now());
        if (decision === 'skip') { out.already_logged++; continue; }
        if (!act) { out.would_receive.push({ order: so.code, return_code: ret.code, kind: ret.kind, awb: ret.awb, skus: ret.items.map(i => i.sku) }); continue; }
        if (attempted >= cfg.limit || Date.now() - startedAt > RECEIVE_BUDGET_MS) { out.deferred++; continue; }
        attempted++;
        const res = await receiveReturn(admin, m, so, ret, known.get(ret.code));
        if (res.status === 'received') out.received.push(ret.code);
        else if (res.status === 'failed' || res.status === 'attention') out.failed.push(`${ret.code}: ${res.detail}`);
        else if (res.status === 'unverified') out.unverified.push(`${ret.code}: ${res.detail}`);
      }
      }
    }

    // The list: what was seen open (minus what this run just received) is kept, what is no longer open is dropped.
    if (listOn) {
      const justReceived = new Set(out.received);
      const keep = rows.filter(r => !justReceived.has(r.return_code));
      const stale = staleCodes([...listed.entries()].map(([return_code, v]) => ({ return_code, order_code: v.order_code })), new Set(codes), readOrders, new Set(keep.map(r => r.return_code)));
      const err = await saveOpen(admin, m, keep, stale);
      if (err) out.list_error = err; else out.listed = keep.length;
    }

    // A manual dry check changes nothing, not even where the rotation stands.
    if (codes.length && opts.record) await admin.from('app_settings').upsert({ key: `${m.settings}_cursor`, value: (cursor + out.looked_at) % codes.length }, { onConflict: 'key' });
    out.ms = Date.now() - startedAt;
    if (opts.record) await record(admin, m, { ...out, ok: true, would_receive: out.would_receive.length, attention: out.attention.length, unreadable: out.unreadable.length });
    return out;
  } catch (err) {
    if (opts.record) await record(admin, m, { at: new Date().toISOString(), ok: false, error: err instanceof Error ? err.message : String(err), ms: Date.now() - startedAt });
    throw err;
  }
}

async function record(admin: SupabaseClient, m: ReturnsMarket, value: Record<string, unknown>) {
  await admin.from('app_settings').upsert({ key: `${m.settings}_last_run`, value }, { onConflict: 'key' });
}

// ── Receiving one return ──────────────────────────────────────────────────────────────────────

type Result = { status: 'received' | 'failed' | 'attention' | 'unverified' | 'skipped'; detail: string };

async function logAttention(admin: SupabaseClient, m: ReturnsMarket, orderCode: string, ret: OpenReturn, why: string) {
  await admin.from(m.log).upsert({
    return_code: ret.code, order_code: orderCode, kind: ret.kind, status: 'attention',
    item_codes: ret.items.map(i => i.code), skus: ret.items.map(i => i.sku), awb: ret.awb, courier: ret.courier, tracking_status: ret.tracking,
    detail: why.slice(0, 300), updated_at: new Date().toISOString(),
  }, { onConflict: 'return_code', ignoreDuplicates: true });
}

async function receiveReturn(admin: SupabaseClient, m: ReturnsMarket, so: any, ret: OpenReturn, known: Row | undefined): Promise<Result> {
  const now = new Date().toISOString();
  const base = {
    order_code: String(so.code), kind: ret.kind, item_codes: ret.items.map(i => i.code), skus: ret.items.map(i => i.sku),
    awb: ret.awb, courier: ret.courier, tracking_status: ret.tracking,
  };
  const attempts = (known?.attempts ?? 0) + 1;

  // Claim it, so two runs (or a run and a person clicking) can never receive the same return twice.
  if (!known) {
    const { error } = await admin.from(m.log).insert({ return_code: ret.code, ...base, status: 'working', attempts, claimed_at: now, updated_at: now });
    if (error) return { status: 'skipped', detail: 'another run has it' };
  } else {
    const { data, error } = await admin.from(m.log).update({ ...base, status: 'working', attempts, claimed_at: now, updated_at: now })
      .eq('return_code', ret.code).eq('status', known.status).eq('attempts', known.attempts).select('return_code');
    if (error || !data?.length) return { status: 'skipped', detail: 'another run has it' };
  }

  const finish = async (status: Result['status'], detail: string, extra: Record<string, unknown> = {}): Promise<Result> => {
    await admin.from(m.log).update({ status, detail: detail.slice(0, 300), claimed_at: null, updated_at: new Date().toISOString(), ...extra }).eq('return_code', ret.code);
    return { status, detail };
  };

  let err: string | null;
  try { err = await completeReturn(admin, String(so.code), ret.items.map(i => i.code), remarksFor(ret, m.rules)); }
  catch (e) { err = e instanceof Error ? e.message : String(e); }
  if (err) {
    // Whether it never reached Unicommerce or failed there is not always clear (a timeout after Unicommerce took it looks like a
    // failure): the next run reads the order first, and a return that turns out received is closed by closeIfReceived, not called again.
    return attempts >= MAX_ATTEMPTS
      ? await finish('attention', `Unicommerce refused ${attempts} times: ${err}`)
      : await finish('failed', err, { next_try_at: retryAt(attempts, Date.now()) });
  }

  // Unicommerce said yes. Read the order again to prove it, and refresh what the ERP keeps about its pieces.
  let fresh: any;
  try { fresh = await readOrder(admin, String(so.code)); }
  catch (e) { return await finish('unverified', `Unicommerce accepted the receive but the order could not be read afterwards: ${e instanceof Error ? e.message : String(e)}`); }
  await refreshLines(admin, m, fresh);
  if (!receivedIn(fresh, ret)) {
    return await finish('unverified', 'Unicommerce accepted the receive but still shows the return open: check it in Unicommerce (it was not retried)');
  }
  const invoice = returnInvoiceOf(fresh, ret.code);
  // It is received: off the list of open returns at once (best effort; the next sweep would drop it anyway).
  await admin.from(m.open).delete().eq('return_code', ret.code);
  return await finish('received', `received as good stock${invoice ? `, return invoice ${invoice}` : ''}`,
    { received_at: new Date().toISOString(), return_invoice: invoice, next_try_at: null });
}

// True when it closed a log row.
async function closeIfReceived(admin: SupabaseClient, m: ReturnsMarket, so: any, returnCode: string, known: Row | undefined): Promise<boolean> {
  if (!known || !['failed', 'working', 'unverified', 'attention'].includes(known.status)) return false;
  const invoice = returnInvoiceOf(so, returnCode);
  // One a person received in Unicommerce by hand after we flagged it is theirs ('resolved'); the rest are ours.
  const byPerson = known.status === 'attention';
  const { data } = await admin.from(m.log).update({
    status: byPerson ? 'resolved' : 'received', claimed_at: null, next_try_at: null, return_invoice: invoice, updated_at: new Date().toISOString(),
    ...(byPerson ? {} : { received_at: new Date().toISOString() }),
    detail: `Unicommerce shows it received${invoice ? `, return invoice ${invoice}` : ''} (seen on a later read)`,
  }).eq('return_code', returnCode).eq('status', known.status).select('return_code');
  return !!data?.length;
}

// The pieces of the order as Unicommerce shows them now (the same rows myntra-velocity keeps), so the velocity and the list of
// open returns follow at once instead of at the next velocity run.
async function refreshLines(admin: SupabaseClient, m: ReturnsMarket, so: any) {
  const parsed = linesFromOrder(so, marketplaceByChannel(so?.channel)?.id ?? m.id);
  if (!parsed.lines.length) return;
  const now = new Date().toISOString();
  await admin.from('myntra_order_lines').upsert(parsed.lines.map(l => ({ ...l, synced_at: now })), { onConflict: 'item_code' });
}

// Receive one named return now, whatever the mode: for the first test of a kind. Only a return the rules would receive anyway.
async function receiveOne(admin: SupabaseClient, m: ReturnsMarket, orderCode: string, returnCode: string) {
  if (!orderCode || !returnCode) throw new Error('order (the Unicommerce order code) and return_code are required');
  const so = await readOrder(admin, orderCode);
  // The rules read this marketplace's tracking codes: another marketplace's order is not received by this job.
  if (so?.channel && so.channel !== m.ucChannel) return { received: false, reason: `order ${orderCode} is a ${so.channel} order, not ${m.rules.name}'s: this job only receives ${m.rules.name} returns` };
  const reading = readReturns(so, m.rules);
  const ret = reading.receive.find(r => r.code === returnCode);
  if (!ret) {
    const w = reading.waiting.find(r => r.code === returnCode);
    const a = reading.attention.find(r => r.code === returnCode);
    return { received: false, reason: a ? a.reason : w ? `it is not back yet (tracking ${w.tracking || 'none'})` : 'Unicommerce shows no open return with that code on this order (already received?)' };
  }
  const known = (await knownRows(admin, m)).get(ret.code);
  if (decide(known, Date.now()) === 'skip') return { received: false, reason: `already logged as ${known?.status}` };
  const res = await receiveReturn(admin, m, so, ret, known);
  const { data: row } = await admin.from(m.log).select('*').eq('return_code', ret.code).maybeSingle();
  return { received: res.status === 'received', result: res, row };
}

// ── People's actions ──────────────────────────────────────────────────────────────────────────

async function retry(admin: SupabaseClient, m: ReturnsMarket, code: string) {
  if (!code) throw new Error('return_code is required');
  const { data, error } = await admin.from(m.log).update({ status: 'failed', attempts: 0, next_try_at: null, claimed_at: null, detail: 'retry asked for', updated_at: new Date().toISOString() })
    .eq('return_code', code).in('status', ['failed', 'attention']).select('return_code');
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error('only a failed or attention return can be retried (an unverified one may already be received: check it in Unicommerce, then resolve it)');
  return await status(admin, m);
}

async function resolve(admin: SupabaseClient, m: ReturnsMarket, code: string, note: string) {
  if (!code) throw new Error('return_code is required');
  const { data, error } = await admin.from(m.log).update({ status: 'resolved', claimed_at: null, detail: `handled by a person${note ? `: ${note.slice(0, 200)}` : ''}`, updated_at: new Date().toISOString() })
    .eq('return_code', code).neq('status', 'received').select('return_code');
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error('no such return, or it is already received');
  return await status(admin, m);
}

// ── Status ────────────────────────────────────────────────────────────────────────────────────

async function status(admin: SupabaseClient, m: ReturnsMarket) {
  const cfg = await config(admin, m);
  const { data: rows } = await admin.from(m.log).select('status, kind');
  const counts: Record<string, number> = {};
  for (const r of rows ?? []) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const { data: attention } = await admin.from(m.log)
    .select('return_code, order_code, kind, status, attempts, detail, awb, skus, updated_at').in('status', ['failed', 'attention', 'unverified'])
    .order('updated_at', { ascending: false }).limit(30);
  const { count: expected } = await admin.from('myntra_order_lines').select('item_code', { count: 'exact', head: true }).eq('channel', m.id).eq('return_state', 'expected').eq('cancelled', false);
  const { data: last } = await admin.from('app_settings').select('value').eq('key', `${m.settings}_last_run`).maybeSingle();
  return { mode: cfg.mode, limit: cfg.limit, counts, open_pieces: expected ?? 0, attention: attention ?? [], last_run: last?.value ?? null };
}
