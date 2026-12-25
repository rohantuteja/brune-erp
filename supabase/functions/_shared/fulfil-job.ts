// The job that invoices, labels and dispatches a marketplace's orders in Unicommerce as soon as the marketplace allows, so the
// seller's dispatch time stays short. Two functions run it, each on its own orders, table, settings and schedule, so neither can touch
// the other's packages:
//   myntra-fulfil   Unicommerce channel MYNTRAPPMP      docs/myntra-fulfilment.md
//   nykaa-fulfil    Unicommerce channel NYKAA_FASHION   docs/nykaa-fashion.md
// Everything that differs between them is in FULFIL_MARKETS below. Rules: _shared/myntra-fulfil.ts (tested). `<settings>` is
// myntra_fulfil or nykaa_fulfil.
//
// Each run:
//   1. finds the marketplace's orders still open in Unicommerce (created on or after app_settings.<settings>_from)
//   2. a package with no invoice → "create invoice and allocate shipping provider" (the label comes back with it).
//      Myntra refuses this before the order's own eligibility time (its holiday "upcoming" orders); that refusal
//      names the time, the package is 'held' until then and tried again, it is not a failure
//   3. every READY_TO_SHIP package (made just now, or by a person on the dashboard) → "create and close
//      manifest", one manifest per courier = Quick Dispatch without its dispatch group (the public API has no
//      pack or dispatch group). The package becomes DISPATCHED
//   4. labels: the label PDFs of packages the job invoiced are listed on Analytics → Myntra / Nykaa until a
//      person marks them printed; the `labels` action merges the unprinted ones into one PDF
//
// Every Unicommerce call goes through public.uc_post (ucPost), never straight from here.
//
// Dry mode: until app_settings.<settings>_mode is "live" a run only READS Unicommerce and reports what it
// would do. app_settings.<settings>_limit caps the packages one live run touches (default 1: set it to 1 for the
// first live run, check that order, then raise it). Packages over the cap wait for the next run.
//
// Schedule: every 5 minutes (pg_cron, migrations 037 and 068, header x-cron-key matching private_secrets.erp_stock_cron_key).
//
// Admin actions (POST { action } with an admin user's JWT; status/sweep/retry/labels/picklist also with the x-cron-key header):
//   status          — mode, limit, start date, counts per status, unprinted labels, the last run, rows needing a person
//   sweep           — { dry?: false } run now; dry (default) only reports
//   retry           — { package_code } a failed / attention package is tried again at the next run
//   labels          — { codes?, labels_only? } one merged PDF (base64) of the unprinted labels, or of the given packages;
//                     labels_only (default true) leaves out the invoice pages, so only the courier labels print
//   picklist        — { codes? } a PDF pick list (SKU, item, qty, image, a box to tick) of the same unprinted packages as `labels`,
//                     made from the items of their orders; Unicommerce's own pick list needs an undispatched package
//   mark_printed    — { codes } / mark_unprinted — { codes }
//   set_mode        — { mode: "dry"|"live", limit? } (admin JWT only)

import { encode } from 'https://deno.land/std@0.177.0/encoding/base64.ts';
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { PDFDocument, StandardFonts, rgb, type PDFPage } from 'https://esm.sh/pdf-lib@1.17.1';
import { CORS, cronKeyValid, json, requireAdmin, setting } from './shopify-admin.ts';
import { ucErrorText, ucPost } from './unicommerce.ts';
import { marketplaceById, type Marketplace } from './marketplaces.ts';
import { ordersFromPackages } from './marketplace-orders.ts';
import { aggregatePicklist, buildPicklistPdf, type PickItem } from './picklist.ts';
import {
  MAX_ATTEMPTS, CLAIM_STALE_MS, groupByProvider, invoiceOutcome, manifestBody, manifestOutcome, paymentOf, planPackage, retryAt,
  type Known, type Pkg,
} from './myntra-fulfil.ts';

// The marketplace a function works for: its Unicommerce channel and how its orders are found come from marketplaces.ts.
export type FulfilMarket = Marketplace & {
  table: string;                  // one row per package
  settings: string;               // its app_settings: <settings>_mode, _limit, _from, _last_run
  from: string;                   // the first order date when <settings>_from is absent
  invoiceInLabelFile: boolean;    // the label link holds the invoice page before the label page (Myntra), or the label alone (Nykaa)
};

export const FULFIL_MARKETS: Record<'myntra' | 'nykaa', FulfilMarket> = {
  myntra: { ...marketplaceById('myntra')!, table: 'myntra_fulfilments', settings: 'myntra_fulfil', from: '2026-10-19', invoiceInLabelFile: true },
  nykaa: { ...marketplaceById('nykaa')!, table: 'nykaa_fulfilments', settings: 'nykaa_fulfil', from: '2026-12-25', invoiceInLabelFile: false },
};

const LOOKBACK_DAYS = 5;         // an order Myntra holds over a long holiday is still found; a wider search risks the database's 7 s limit
const MAX_LABELS = 100;          // labels in one merged PDF
const SEARCH_WINDOW_MS = 30 * 86_400_000;   // Unicommerce's order search takes at most 31 days
const PACKAGE_PAGE = 200;        // packages in one page of its package search
const MAX_PER_MANIFEST = 10;     // packages in one createclose call: the database gives a call 7 seconds
// An edge function run is cut off at 150 s. Looking up orders stops at 40 s and invoicing at 80 s into the run; whatever is
// left waits for the next run (5 minutes), and what was invoiced is always dispatched before the run ends.
const LOOKUP_BUDGET_MS = 40_000;
const INVOICE_BUDGET_MS = 80_000;

type Row = {
  package_code: string; sale_order_code: string; status: string; source: string; attempts: number;
  next_try_at: string | null; claimed_at: string | null; provider: string | null; label_url: string | null; invoiced_at: string | null;
};

// What a function serves, and the run itself for the simulation tests (myntra-fulfil/sweep.test.mjs).
export function fulfilmentJob(m: FulfilMarket) {
  return {
    handle: (req: Request) => handle(m, req),
    sweep: (admin: SupabaseClient, opts: { record: boolean }) => sweep(admin, m, opts),
  };
}

async function handle(m: FulfilMarket, req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const raw = await req.text();
  try {
    const body = raw ? JSON.parse(raw) : {};
    const cronKey = req.headers.get('x-cron-key');
    if (cronKey) {
      // The scheduled job ({}), or a read-only / retry action sent with the same secret key.
      if (!(await cronKeyValid(admin, cronKey))) return json({ error: 'bad cron key' }, 401);
      if (!body.action) return json(await sweep(admin, m, { record: true }));
      if (!['status', 'sweep', 'retry', 'labels', 'picklist'].includes(body.action)) return json({ error: 'that action needs an admin user' }, 403);
      return json(await dispatch(admin, m, body));
    }
    const denied = await requireAdmin(admin, req);
    if (denied) return denied;
    return json(await dispatch(admin, m, body));
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

async function dispatch(admin: SupabaseClient, m: FulfilMarket, body: any) {
  switch (body.action) {
    case 'status':       return await status(admin, m);
    case 'sweep':        return await sweep(admin, m, { record: body.dry === false });
    case 'retry':        return await retry(admin, m, String(body.package_code ?? ''));
    case 'labels':       return await labels(admin, m, Array.isArray(body.codes) ? body.codes.map(String) : null, body.labels_only !== false);
    case 'picklist':     return await picklist(admin, m, Array.isArray(body.codes) ? body.codes.map(String) : null);
    case 'mark_printed': return await markPrinted(admin, m, codesOf(body), true);
    case 'mark_unprinted': return await markPrinted(admin, m, codesOf(body), false);
    case 'set_mode':     return await setMode(admin, m, body);
    default: throw new Error('action must be status, sweep, retry, labels, picklist, mark_printed, mark_unprinted or set_mode');
  }
}

const codesOf = (body: any): string[] => (Array.isArray(body.codes) ? body.codes.map(String).filter(Boolean) : []);
const iso = (d = new Date()) => d.toISOString();

// ── Settings ──────────────────────────────────────────────────────────────────────────────────

async function config(admin: SupabaseClient, m: FulfilMarket) {
  return {
    mode: await setting(admin, `${m.settings}_mode`, 'dry'),
    limit: Math.max(0, Math.floor(Number(await setting(admin, `${m.settings}_limit`, '1')) || 0)),
    from: await setting(admin, `${m.settings}_from`, m.from),
  };
}

async function setMode(admin: SupabaseClient, m: FulfilMarket, body: any) {
  const mode = String(body.mode ?? '');
  if (mode !== 'dry' && mode !== 'live') throw new Error('mode must be dry or live');
  const writes = [{ key: `${m.settings}_mode`, value: mode }];
  if (body.limit !== undefined) {
    const limit = Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be a whole number from 1 to 200');
    writes.push({ key: `${m.settings}_limit`, value: limit as any });
  }
  const { error } = await admin.from('app_settings').upsert(writes, { onConflict: 'key' });
  if (error) throw new Error(error.message);
  return await status(admin, m);
}

// ── Status ────────────────────────────────────────────────────────────────────────────────────

async function status(admin: SupabaseClient, m: FulfilMarket) {
  const cfg = await config(admin, m);
  const { data: rows } = await admin.from(m.table).select('status, printed_at');
  const counts: Record<string, number> = {};
  let unprinted = 0;
  for (const r of rows ?? []) {
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    if (!r.printed_at && (r.status === 'invoiced' || r.status === 'dispatched')) unprinted++;
  }
  const { data: attention } = await admin.from(m.table)
    .select('package_code, sale_order_code, status, attempts, detail, updated_at').in('status', ['failed', 'attention'])
    .order('updated_at', { ascending: false }).limit(20);
  const { data: last } = await admin.from('app_settings').select('value').eq('key', `${m.settings}_last_run`).maybeSingle();
  return { ...cfg, counts, unprinted, last_run: last?.value ?? null, attention: attention ?? [] };
}

// ── The job ───────────────────────────────────────────────────────────────────────────────────

async function sweep(admin: SupabaseClient, m: FulfilMarket, opts: { record: boolean }) {
  const cfg = await config(admin, m);
  const live = opts.record && cfg.mode === 'live';
  const now = new Date();
  const startedAt = Date.now();
  const out = {
    mode: cfg.mode, live, record: opts.record, limit: cfg.limit, from: cfg.from,
    orders: 0, looked_at: 0,
    would_invoice: [] as string[], would_dispatch: [] as string[],
    invoiced: [] as string[], held: [] as Array<{ package: string; until: string | null }>,
    dispatched: [] as Array<{ manifest: string; courier: string; packages: string[] }>,
    failed: [] as Array<{ package: string; reason: string }>,
    deferred: 0, skipped: {} as Record<string, number>,
  };
  const skip = (why: string) => { out.skipped[why] = (out.skipped[why] ?? 0) + 1; };

  // 1. The marketplace's open orders.
  const fromMs = Math.max(Date.parse(`${cfg.from}T00:00:00+05:30`), now.getTime() - LOOKBACK_DAYS * 86_400_000);
  const orders = await openOrders(admin, m, fromMs, now.getTime());
  orders.sort((a, b) => a.created - b.created);   // oldest first: if time runs out, the newest wait
  out.orders = orders.length;

  const { data: knownRows } = orders.length
    ? await admin.from(m.table).select('*').in('sale_order_code', orders.map(o => o.code))
    : { data: [] as Row[] };
  const byOrder = new Map<string, Row[]>();
  for (const r of (knownRows ?? []) as Row[]) byOrder.set(r.sale_order_code, [...(byOrder.get(r.sale_order_code) ?? []), r]);

  // A package we invoiced whose order is no longer open was dispatched (or cancelled) outside the ERP.
  if (live) await reconcile(admin, m, new Set(orders.map(o => o.code)));

  // 2. Each order's packages and what to do with them.
  type Work = { order: { code: string; created: number }; pkg: Pkg; step: 'invoice' | 'dispatch'; known: Row | undefined };
  const work: Work[] = [];
  for (const o of orders) {
    const rows = byOrder.get(o.code) ?? [];
    // Everything we know about this order is waiting for a later time or a person: no need to ask Unicommerce.
    // (A 'failed' invoice is always looked at again: the call may have timed out after Unicommerce did it.)
    if (rows.length && rows.every(r => r.status === 'attention' || (r.next_try_at && Date.parse(r.next_try_at) > now.getTime() && (r.status === 'held' || r.status === 'invoiced')))) { skip('waiting'); continue; }
    if (Date.now() - startedAt > LOOKUP_BUDGET_MS) { out.deferred++; skip('out of time, next run'); continue; }
    out.looked_at++;
    const so = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: o.code });
    if (!so?.successful || !so.saleOrderDTO) { out.failed.push({ package: o.code, reason: `order lookup failed: ${ucErrorText(so)}` }); continue; }
    for (const p of so.saleOrderDTO.shippingPackages ?? []) {
      const pkg: Pkg = {
        code: String(p.code), status: String(p.status), shippingProvider: p.shippingProvider ?? null, shippingMethod: p.shippingMethod ?? null,
        trackingNumber: p.trackingNumber ?? null, invoiceCode: p.invoiceCode ?? null, invoiceDisplayCode: p.invoiceDisplayCode ?? null,
        labelLink: p.shippingLabelLink ?? null,
      };
      const known = rows.find(r => r.package_code === pkg.code);
      const plan = planPackage(pkg, known as Known, now, m.label);
      if (plan.step === 'skip') { skip(plan.why); continue; }
      work.push({ order: o, pkg, step: plan.step, known });
    }
  }
  work.sort((a, b) => a.order.created - b.order.created);   // oldest order first
  out.deferred += Math.max(0, work.length - cfg.limit);
  const todo = work.slice(0, cfg.limit);

  if (!live) {
    for (const w of todo) (w.step === 'invoice' ? out.would_invoice : out.would_dispatch).push(w.pkg.code);
    if (opts.record) await saveLastRun(admin, m, out, now);
    return out;
  }

  // 3. Invoice and label, then collect everything READY_TO_SHIP for dispatch.
  type Ready = { pkg: string; order: string; provider: string | null };
  const ready: Ready[] = [];
  for (let i = 0; i < todo.length; i++) {
    const w = todo[i];
    if (Date.now() - startedAt > INVOICE_BUDGET_MS) { out.deferred += todo.length - i; break; }
    const source = w.known?.source ?? (w.pkg.status === 'CREATED' ? 'erp' : 'dashboard');
    const claimed = await claim(admin, m, w, source, now);
    if (!claimed) { skip('another run is working on it'); continue; }
    if (w.step === 'dispatch') {
      // A person invoiced it on the dashboard (or an earlier run did and the dispatch failed): keep what the package says.
      const byPerson = !w.known?.invoiced_at;
      await update(admin, m, w.pkg.code, {
        ...(byPerson ? { source: 'dashboard', invoiced_at: iso() } : {}),
        invoice_code: w.pkg.invoiceCode, invoice_display: w.pkg.invoiceDisplayCode,
        tracking_number: w.pkg.trackingNumber, provider: w.pkg.shippingProvider ?? w.known?.provider ?? null,
        ...(w.pkg.labelLink ? { label_url: w.pkg.labelLink } : {}),
      });
      ready.push({ pkg: w.pkg.code, order: w.order.code, provider: w.pkg.shippingProvider ?? w.known?.provider ?? null });
      continue;
    }

    const attempts = (w.known?.attempts ?? 0) + 1;
    let res;
    try {
      res = invoiceOutcome(await ucPost(admin, '/services/rest/v1/oms/shippingPackage/createInvoiceAndAllocateShippingProvider', { shippingPackageCode: w.pkg.code }));
    } catch (err) {
      res = { ok: false as const, heldUntil: null, error: err instanceof Error ? err.message : String(err) };
    }
    if (!res.ok && !res.heldUntil) {
      // The database gives a call 7 seconds and an invoice can take longer (Myntra is told at the same time): the call "failed"
      // but Unicommerce may have done it. Look at the package before calling it a failure.
      const done = await invoicedNow(admin, w.order.code, w.pkg.code).catch(() => null);
      if (done) res = { ok: true, invoiceCode: done.invoiceCode ?? '', invoiceDisplayCode: done.invoiceDisplayCode, trackingNumber: done.trackingNumber, provider: done.shippingProvider, labelUrl: done.labelLink };
    }
    if (res.ok) {
      out.invoiced.push(w.pkg.code);
      await update(admin, m, w.pkg.code, {
        status: 'invoiced', attempts: 0, next_try_at: null, claimed_at: null, detail: null,
        invoice_code: res.invoiceCode, invoice_display: res.invoiceDisplayCode, tracking_number: res.trackingNumber,
        provider: res.provider ?? w.pkg.shippingProvider, label_url: res.labelUrl, invoiced_at: iso(),
      });
      ready.push({ pkg: w.pkg.code, order: w.order.code, provider: res.provider ?? w.pkg.shippingProvider });
    } else if (res.heldUntil) {
      out.held.push({ package: w.pkg.code, until: res.heldUntil });
      await update(admin, m, w.pkg.code, { status: 'held', next_try_at: res.heldUntil, claimed_at: null, detail: res.error });
    } else {
      out.failed.push({ package: w.pkg.code, reason: res.error });
      await update(admin, m, w.pkg.code, failure(attempts, res.error, now));
    }
  }

  // 4. Dispatch: one manifest per courier.
  const noCourier = ready.filter(r => !r.provider);
  for (const r of noCourier) {
    out.failed.push({ package: r.pkg, reason: 'no courier on the package' });
    await update(admin, m, r.pkg, { status: 'attention', claimed_at: null, detail: 'no courier on the package: dispatch it by hand' });
  }
  for (const [provider, items] of groupByProvider(ready.filter(r => r.provider) as Array<Ready & { provider: string }>)) {
    for (let k = 0; k < items.length; k += MAX_PER_MANIFEST) {
      const chunk = items.slice(k, k + MAX_PER_MANIFEST);
      const codes = chunk.map(i => i.pkg);
      let res;
      try {
        res = manifestOutcome(await ucPost(admin, '/services/rest/v1/oms/shippingManifest/createclose', manifestBody(provider, codes, m.ucChannel)));
      } catch (err) {
        res = { ok: false as const, error: err instanceof Error ? err.message : String(err) };
      }
      if (res.ok) {
        out.dispatched.push({ manifest: res.manifest, courier: provider, packages: codes });
        for (const c of codes) await update(admin, m, c, { status: 'dispatched', attempts: 0, next_try_at: null, claimed_at: null, detail: null, manifest_code: res.manifest, dispatched_at: iso() });
        continue;
      }
      // The call failed or timed out, but Unicommerce may have dispatched: look at each package before calling it a failure.
      for (const it of chunk) {
        const done = await dispatchedNow(admin, it.order, it.pkg).catch(() => null);
        if (done) {
          out.dispatched.push({ manifest: done.manifest ?? '', courier: provider, packages: [it.pkg] });
          await update(admin, m, it.pkg, { status: 'dispatched', attempts: 0, next_try_at: null, claimed_at: null, detail: null, manifest_code: done.manifest, dispatched_at: iso() });
          continue;
        }
        out.failed.push({ package: it.pkg, reason: res.error });
        const { data: cur } = await admin.from(m.table).select('attempts').eq('package_code', it.pkg).maybeSingle();
        // The invoice step already worked, so the package stays 'invoiced' (its label still prints) and only the
        // dispatch is retried, with a back-off; after too many failures a person must look.
        const f = failure((cur?.attempts ?? 0) + 1, `dispatch: ${res.error}`, now);
        await update(admin, m, it.pkg, { ...f, status: f.status === 'attention' ? 'attention' : 'invoiced' });
      }
    }
  }

  await saveLastRun(admin, m, out, now);
  return out;
}

// The package as Unicommerce has it now, if it is READY_TO_SHIP (invoiced and labelled).
async function invoicedNow(admin: SupabaseClient, orderCode: string, packageCode: string): Promise<Pkg | null> {
  const so = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: orderCode });
  const p = (so?.saleOrderDTO?.shippingPackages ?? []).find((x: any) => String(x.code) === packageCode);
  if (!p || p.status !== 'READY_TO_SHIP') return null;
  return {
    code: packageCode, status: 'READY_TO_SHIP', shippingProvider: p.shippingProvider ?? null, shippingMethod: p.shippingMethod ?? null,
    trackingNumber: p.trackingNumber ?? null, invoiceCode: p.invoiceCode ?? null, invoiceDisplayCode: p.invoiceDisplayCode ?? null,
    labelLink: p.shippingLabelLink ?? null,
  };
}

// The manifest a package is on, if Unicommerce has it DISPATCHED (a dispatch call that "failed" may still have worked).
async function dispatchedNow(admin: SupabaseClient, orderCode: string, packageCode: string): Promise<{ manifest: string | null } | null> {
  const so = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: orderCode });
  const p = (so?.saleOrderDTO?.shippingPackages ?? []).find((x: any) => String(x.code) === packageCode);
  return p?.status === 'DISPATCHED' ? { manifest: p.shippingManifestCode ?? null } : null;
}

// Rows still open in the ledger whose order left PROCESSING: a person dispatched it on the dashboard, or it was cancelled.
async function reconcile(admin: SupabaseClient, m: FulfilMarket, open: Set<string>) {
  // 'working' rows only once their claim is stale: a run that is still going owns its rows.
  const stale = iso(new Date(Date.now() - CLAIM_STALE_MS));
  const { data } = await admin.from(m.table).select('package_code, sale_order_code, status, claimed_at')
    .in('status', ['held', 'invoiced', 'failed', 'working']).limit(200);
  const gone = (data ?? []).filter(r => !open.has(r.sale_order_code as string) && (r.status !== 'working' || (r.claimed_at && String(r.claimed_at) < stale))).slice(0, 20);
  for (const r of gone) {
    const so = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: r.sale_order_code });
    const st = so?.saleOrderDTO?.status;
    const fields = st === 'COMPLETE' ? { status: 'dispatched', next_try_at: null, claimed_at: null, detail: 'dispatched outside the ERP', dispatched_at: iso() }
      : st === 'CANCELLED' ? { status: 'cancelled', next_try_at: null, claimed_at: null, detail: 'order cancelled' } : null;
    if (!fields) continue;
    // Only a row still in the state we read: never overwrite what a run finished meanwhile.
    await admin.from(m.table).update({ ...fields, updated_at: iso() }).eq('package_code', r.package_code as string).eq('status', r.status as string);
  }
}

// What a failed step leaves on the row: a back-off, and after MAX_ATTEMPTS a person must look.
function failure(attempts: number, error: string, now: Date) {
  return {
    status: attempts >= MAX_ATTEMPTS ? 'attention' : 'failed', attempts, claimed_at: null, detail: error.slice(0, 400),
    next_try_at: attempts >= MAX_ATTEMPTS ? null : retryAt(attempts, now),
  };
}

async function update(admin: SupabaseClient, m: FulfilMarket, code: string, fields: Record<string, unknown>) {
  const { error } = await admin.from(m.table).update({ ...fields, updated_at: iso() }).eq('package_code', code);
  if (error) throw new Error(`could not record ${code}: ${error.message}`);
}

async function saveLastRun(admin: SupabaseClient, m: FulfilMarket, out: any, now: Date) {
  const summary = {
    at: now.toISOString(), mode: out.mode, live: out.live, orders: out.orders,
    invoiced: out.invoiced.length, would_invoice: out.would_invoice.length, would_dispatch: out.would_dispatch.length,
    held: out.held.length, dispatched: out.dispatched.reduce((n: number, d: any) => n + d.packages.length, 0),
    failed: out.failed.length, deferred: out.deferred,
  };
  await admin.from('app_settings').upsert({ key: `${m.settings}_last_run`, value: summary }, { onConflict: 'key' });
}

// A package belongs to one run at a time: the first run to insert (or take a stale claim) wins.
async function claim(admin: SupabaseClient, m: FulfilMarket, w: { order: { code: string; created: number }; pkg: Pkg; known: Row | undefined }, source: string, now: Date): Promise<boolean> {
  if (!w.known) {
    const { error } = await admin.from(m.table).insert({
      package_code: w.pkg.code, sale_order_code: w.order.code, order_created: iso(new Date(w.order.created)),
      payment: paymentOf(w.pkg.shippingMethod), provider: w.pkg.shippingProvider, tracking_number: w.pkg.trackingNumber,
      invoice_code: w.pkg.invoiceCode, invoice_display: w.pkg.invoiceDisplayCode, label_url: w.pkg.labelLink,
      status: 'working', source, claimed_at: iso(now),
    });
    if (!error) return true;
    if (error.code !== '23505') throw new Error(`could not claim ${w.pkg.code}: ${error.message}`);
  }
  const stale = iso(new Date(now.getTime() - CLAIM_STALE_MS));
  const { data } = await admin.from(m.table).update({ status: 'working', claimed_at: iso(now), updated_at: iso() })
    .eq('package_code', w.pkg.code).or(`claimed_at.is.null,claimed_at.lt.${stale}`).select('package_code');
  return (data ?? []).length > 0;
}

// The marketplace's orders still PROCESSING in Unicommerce, created between the two instants.
async function openOrders(admin: SupabaseClient, m: FulfilMarket, fromMs: number, toMs: number): Promise<Array<{ code: string; created: number }>> {
  if (m.listBy === 'packages') return await openOrdersByPackage(admin, m, fromMs, toMs);
  const found = new Map<string, number>();
  for (let start = fromMs; start < toMs; start += SEARCH_WINDOW_MS) {
    const to = Math.min(start + SEARCH_WINDOW_MS, toMs);
    for (let displayStart = 0; ; displayStart += 500) {
      const r = await ucPost(admin, '/services/rest/v1/oms/saleOrder/search', {
        channel: m.ucChannel, dateType: 'CREATED', fromDate: new Date(start).toISOString(), toDate: new Date(to).toISOString(),
        searchOptions: { displayLength: 500, displayStart },
      });
      if (!r?.successful) throw new Error(`Unicommerce ${m.label} order search failed: ${ucErrorText(r)}`);
      for (const e of r.elements ?? []) if (e.status === 'PROCESSING') found.set(String(e.code), Number(e.created) || 0);
      if ((r.elements ?? []).length < 500) break;
    }
  }
  return [...found].map(([code, created]) => ({ code, created }));
}

// Nykaa: Unicommerce's order search fails on its orders (marketplaces.ts), so they are found through their packages that are not
// dispatched yet, each naming its order. `created` is then the package's: an order that waited for stock counts from the day it got it.
async function openOrdersByPackage(admin: SupabaseClient, m: FulfilMarket, fromMs: number, toMs: number): Promise<Array<{ code: string; created: number }>> {
  const statuses = ['CREATED', 'READY_TO_SHIP'];      // the two planPackage acts on; `status` and `statusCode` are refused by this search
  const open: any[] = [];
  for (let displayStart = 0; ; displayStart += PACKAGE_PAGE) {
    const r = await ucPost(admin, '/services/rest/v1/oms/shippingPackage/search', {
      channelCode: m.ucChannel, statuses, searchOptions: { displayLength: PACKAGE_PAGE, displayStart },
    });
    if (!r?.successful) throw new Error(`Unicommerce ${m.label} package search failed: ${ucErrorText(r)}`);
    open.push(...(r.elements ?? []).filter((e: any) => statuses.includes(String(e.status))));
    if ((r.elements ?? []).length < PACKAGE_PAGE) break;
  }
  return ordersFromPackages(open, { fromMs, dateType: 'CREATED', nowMs: toMs }).map(({ code, created }) => ({ code, created }));
}

// ── Retry ─────────────────────────────────────────────────────────────────────────────────────

async function retry(admin: SupabaseClient, m: FulfilMarket, code: string) {
  if (!code) throw new Error('package_code is required');
  const { data, error } = await admin.from(m.table).update({ status: 'failed', attempts: 0, next_try_at: null, claimed_at: null, updated_at: iso() })
    .eq('package_code', code).in('status', ['failed', 'attention', 'held']).select('package_code');
  if (error) throw new Error(error.message);
  if (!(data ?? []).length) throw new Error(`${code} is not a failed, held or attention package`);
  return { ok: true, package: code };
}

// ── Labels ────────────────────────────────────────────────────────────────────────────────────

async function markPrinted(admin: SupabaseClient, m: FulfilMarket, codes: string[], printed: boolean) {
  if (!codes.length) throw new Error('codes is required');
  const { data, error } = await admin.from(m.table).update({ printed_at: printed ? iso() : null, updated_at: iso() })
    .in('package_code', codes).select('package_code');
  if (error) throw new Error(error.message);
  return { ok: true, updated: (data ?? []).length };
}

// One PDF of the unprinted labels (or of the given packages): every invoiced or dispatched package nobody marked printed,
// whoever invoiced it. The label comes from the link stored when the package was invoiced (by the job, or read off the package
// when a person invoiced it on the dashboard); if that link no longer works, from the link Unicommerce shows on the package now.
// A label that cannot be fetched is named in `missing` and left unprinted, so it shows up again.
async function labels(admin: SupabaseClient, m: FulfilMarket, codes: string[] | null, labelsOnly: boolean) {
  let q = admin.from(m.table).select('package_code, sale_order_code, label_url').in('status', ['invoiced', 'dispatched'])
    .order('invoiced_at', { ascending: true, nullsFirst: false }).limit(MAX_LABELS);
  q = codes ? q.in('package_code', codes) : q.is('printed_at', null);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  if (!(data ?? []).length) return { pdf: null, codes: [], missing: [] };

  const merged = await PDFDocument.create();
  const included: string[] = [];
  const missing: Array<{ package: string; reason: string }> = [];
  for (const r of data ?? []) {
    try {
      const src = await PDFDocument.load(await labelBytes(admin, m, r.package_code as string, r.sale_order_code as string, r.label_url as string | null));
      for (const page of await merged.copyPages(src, labelsOnly && m.invoiceInLabelFile ? labelPages(src) : src.getPageIndices())) {
        if (!m.invoiceInLabelFile) fitLabelPaper(page);
        merged.addPage(page);
      }
      included.push(r.package_code as string);
    } catch (err) {
      missing.push({ package: r.package_code as string, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!included.length) return { pdf: null, codes: [], missing };
  return { pdf: encode(await merged.save()), codes: included, missing };
}

// The pick list of the packages whose labels are still to print (or of the given packages): what to take off the shelf, SKU by
// SKU. Read from the orders in Unicommerce (the items of each package); nothing is written there.
async function picklist(admin: SupabaseClient, m: FulfilMarket, codes: string[] | null) {
  let q = admin.from(m.table).select('package_code, sale_order_code').in('status', ['invoiced', 'dispatched'])
    .order('invoiced_at', { ascending: true, nullsFirst: false }).limit(MAX_LABELS);
  q = codes ? q.in('package_code', codes) : q.is('printed_at', null);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  if (!(data ?? []).length) return { pdf: null, packages: 0, units: 0, skus: 0, missing: [] };

  const byOrder = new Map<string, string[]>();                    // order → its packages, orders in label order
  for (const r of data ?? []) byOrder.set(r.sale_order_code as string, [...(byOrder.get(r.sale_order_code as string) ?? []), r.package_code as string]);
  const startedAt = Date.now();
  const items: PickItem[] = [];
  const missing: Array<{ package: string; reason: string }> = [];
  for (const [orderCode, pkgs] of byOrder) {
    if (Date.now() - startedAt > 90_000) { for (const p of pkgs) missing.push({ package: p, reason: 'out of time, try again' }); continue; }
    let so: any;
    try { so = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: orderCode }); } catch (err) { so = { successful: false, errors: [{ description: err instanceof Error ? err.message : String(err) }] }; }
    if (!so?.successful || !so.saleOrderDTO) { for (const p of pkgs) missing.push({ package: p, reason: ucErrorText(so) }); continue; }
    for (const it of so.saleOrderDTO.saleOrderItems ?? []) {
      if (!pkgs.includes(String(it.shippingPackageCode))) continue;
      items.push({ package: String(it.shippingPackageCode), sku: String(it.itemSku ?? it.sellerSkuCode ?? ''), name: String(it.itemName ?? ''), brand: it.brand ?? null, imageUrl: it.imageUrl ?? null, status: String(it.statusCode ?? '') });
    }
  }
  const agg = aggregatePicklist(items);
  if (!agg.rows.length) return { pdf: null, packages: 0, units: 0, skus: 0, missing };

  // one small picture per SKU; a picture that cannot be fetched just leaves its box empty
  const images = new Map<string, Uint8Array>();
  await Promise.all(agg.rows.filter(r => r.imageUrl).map(async (r) => {
    try {
      const url = String(r.imageUrl); const small = /cdn\.shopify\.com/.test(url) ? `${url}${url.includes('?') ? '&' : '?'}width=120` : url;
      const res = await fetch(small, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) return;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const png = bytes[0] === 0x89 && bytes[1] === 0x50, jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
      if ((png || jpg) && bytes.length < 600_000) images.set(r.sku, bytes);
    } catch { /* no picture */ }
  }));
  const pdf = await buildPicklistPdf({ PDFDocument, StandardFonts, rgb }, agg, images, new Date(), m.label);
  return { pdf: encode(pdf), packages: agg.parcels.length, units: agg.units, skus: agg.rows.length, missing };
}

// Myntra's file is the invoice (an A4 page) followed by the courier label (a 4x6 inch page). The label pages are the
// small ones. A file with no small page is not a label file (Unicommerce's own invoice PDF is one A4 page): refuse it, so the
// package is reported as missing instead of printing the wrong page.
function labelPages(src: PDFDocument): number[] {
  const small = src.getPageIndices().filter(i => src.getPage(i).getWidth() <= 420);
  if (!small.length) throw new Error('the file has no courier label page');
  return small;
}

// Nykaa's file is the label alone, one page of 1000 x 1417 points whichever the courier: put it on the 4x6 inch page Myntra's labels
// have, in the middle, so both print on the same paper with the same printer settings.
function fitLabelPaper(page: PDFPage) {
  const paper = { width: 288, height: 432 };
  const { width, height } = page.getSize();
  const k = Math.min(paper.width / width, paper.height / height);
  page.scale(k, k);
  page.translateContent((paper.width - width * k) / 2, (paper.height - height * k) / 2);
  page.setSize(paper.width, paper.height);
}

// The invoice + label PDF of a package: the link stored when it was invoiced; if that is missing or no longer works, the
// link Unicommerce shows on the package now (shippingLabelLink). Not getInvoiceLabel: that returns only Unicommerce's own
// invoice, with no courier label.
async function labelBytes(admin: SupabaseClient, m: FulfilMarket, code: string, orderCode: string, url: string | null): Promise<Uint8Array> {
  const get = async (u: string) => {
    const res = await fetch(u, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  };
  if (url) { try { return await get(url); } catch { /* look the link up again */ } }
  const so = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: orderCode });
  const fresh = (so?.saleOrderDTO?.shippingPackages ?? []).find((x: any) => String(x.code) === code)?.shippingLabelLink;
  if (!fresh) throw new Error('Unicommerce has no label link for this package');
  await admin.from(m.table).update({ label_url: fresh, updated_at: iso() }).eq('package_code', code);
  return await get(fresh);
}
