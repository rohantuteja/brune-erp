// accounting-ledger v12
// Gathers the facts about Shopify orders from every system, builds each order's
// double-entry ledger, and reports which orders balance and which need a person
// or a balancing document. `order` and `report` write nothing. `sync` and `tick`
// save the result to the ledger_* tables (migration 017) and nothing else: no
// Shopify, Unicommerce or Return Prime call here changes anything.
//
// Per order it reads:
//   Shopify       the order, how it was paid, refunds, the customer's store credit
//   Unicommerce   the order (saleorder/get) and, per shipping package, the sale and
//                 return invoices with their real amounts (invoice/details/get)
//   Return Prime  its refunds: amount, date, return fee, whether the parcel arrived
//   cod_deliveries / Velocity   the delivery date of COD parcels and the remittance (UTR) that paid them
//   GoKwik        its settlement report (gokwik_payments, uploaded by hand): what it paid out per order, its fee and the GST on it
// and, for marketplace orders (Myntra, channel MYNTRAPPMP; Nykaa Fashion, NYKAA_FASHION; they live only in Unicommerce, list in
// _shared/marketplaces.ts): the order, its sale invoice and its return invoices. A marketplace is not the customer: the invoice is to
// the end customer (B2C), but the marketplace collects the payment and pays us later, so those orders sit on its own receivable
// clearing account and stay open until its payout is booked (Myntra: myntra_settlement_lines, proved by a bank credit:
// docs/myntra-settlements.md; Nykaa: no settlement import yet). A marketplace order enters the ledger once Unicommerce has invoiced it.
// Myntra's orders are found with Unicommerce's order search, Nykaa's through their shipping packages (the order search fails on them:
// _shared/marketplace-orders.ts).
// then _shared/order-facts.ts turns that into facts and _shared/ledger.ts into entries.
// The rules and their tests: docs/accounting-ledger.md.
//
// Entries before app_settings.accounting_start_date (2026-10-01) are computed, so an
// order can be shown to balance, but are never part of `exportable`.
//
// Actions (POST { action } with an admin user's JWT, or the x-cron-key header):
//   order  — { order: "37613" } full facts, notes and entries for one order; a marketplace order by its Unicommerce
//            order code, or by its invoice number once it is in the ledger
//   report — { from?: "2026-10-01", limit?: 15, after?: cursor, only_issues?: true, budget_s?: 80 }
//            orders updated since `from`. One page of `limit` orders, or with `budget_s` as many
//            pages as fit in that many seconds (Return Prime is read once per call). Pass `next`
//            back as `after` for more; `next` is null at the end.
//   credit — { order: "37586" } read-only look at what Shopify says about the customer's money for
//            an order: refunds, every store credit transaction on the customer's account, the
//            order's timeline entries about credit / refunds / returns, and its note. No names.
//   velocity_gap — { from?: "2026-09-10" } read-only: COD orders from before the start date that are NOT in the
//            ledger (Shopify has not updated them since), checked against Velocity. Lists those Velocity paid on or
//            after the start date (October receipts the ledger would otherwise miss) and those delivered but never paid.
//   sync   — { kind?: "full" | "incremental", budget_s?: 100 } start a run (or continue the one
//            that is running) and save orders for up to budget_s seconds. A run holds the queue
//            of Shopify order ids: a full run is every order updated since the start date, an
//            incremental one those updated since the last run plus every open order.
//   orders — { orders: ["38171"] } work out and save named orders again (after a decision was recorded for them).
//   tick   — what the schedule calls every 10 minutes. Does nothing unless
//            app_settings.ledger_sync_mode is "live"; then it continues a part-done run, or
//            starts a full run (each night) or an incremental one (each hour), or retries the
//            orders the last run held back (a run of kind "manual" holding only those).
//            A scheduled incremental run leaves out open orders that were read within
//            app_settings.ledger_open_reread_hours (12) and have not changed since (startRun; it
//            saves Supabase egress), and a scheduled run that errors is resumed on the next tick
//            instead of failing (advance). `sync` (Refresh now) does neither: it reads every open order.
//
// An order whose inputs could not be had (Unicommerce or Velocity unreachable) is HELD BACK: not saved, its last
// rows kept, and recorded in ledger_runs.summary.held as { key, order, why }. The next run queues those orders
// again, and the tick retries them ten minutes later. See _shared/upstream.ts.
// For testing that, any action takes { simulate_down: "velocity" | "unicommerce" }: that system then answers
// like a 503. It changes nothing by itself; a `sync` with it just holds the affected orders back.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { buildFacts, buildMarketplaceFacts, istDate, returnedAfterSale, returnInvoiceRequest, type RawInputs } from '../_shared/order-facts.ts';
import { MARKETPLACES, MARKETPLACE_IDS, marketplaceByChannel } from '../_shared/marketplaces.ts';
import { listOrders } from '../_shared/marketplace-orders.ts';
import { buildOrderLedger, type MyntraSettlement } from '../_shared/ledger.ts';
import { settlementFacts, settlementFingerprint, type BankCredit, type SettlementLine } from '../_shared/myntra-settlement.ts';
import { decideTick, ledgerRow } from '../_shared/ledger-store.ts';
import { DEFAULT_OPEN_REREAD_HOURS, parseRereadHours, planReads, resumeDecision } from '../_shared/ledger-queue.ts';
import { readSaleOrders, type SaleOrderRead, ucErrorText, ucPost } from '../_shared/unicommerce.ts';
import { CORS, type Ctx as BaseCtx, cronKeyValid, gql, json, loadCtx, requireAdmin, secrets, setting, sleep } from '../_shared/shopify-admin.ts';
import { Unreachable, type Held, type VelocityRec, heldKeys, lookupVelocity, partitionHeld, ucUnreachable } from '../_shared/upstream.ts';

type Ctx = BaseCtx & { sim?: 'velocity' | 'unicommerce' };

const RP_API = 'https://api.returnprime.co';
const RP_PAGES = 30;
const VELOCITY_URL = 'https://shazam.velocity.in/custom/api/v1/cod-remittance';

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
    } else {
      const denied = await requireAdmin(admin, req);
      if (denied) return denied;
    }
    const ctx: Ctx = { ...(await loadCtx(admin)), sim: body.simulate_down === 'velocity' || body.simulate_down === 'unicommerce' ? body.simulate_down : undefined };
    switch (body.action) {
      case 'order':  return json(await oneOrder(ctx, String(body.order ?? '').replace(/^#/, '')));
      case 'report': return json(await report(ctx, body));
      case 'credit': return json(await creditHistory(ctx, String(body.order ?? '').replace(/^#/, '')));
      case 'velocity_gap': return json(await velocityGap(ctx, body));
      case 'sync':   return json(await sync(ctx, body));
      case 'tick':   return json(await tick(ctx, body));
      case 'orders': return json(await refreshOrders(ctx, body));
      default:       return json({ error: 'action must be order, report, credit, velocity_gap, sync, tick or orders' }, 400);
    }
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// ── Actions ───────────────────────────────────────────────────────────────────

async function oneOrder(ctx: Ctx, name: string) {
  if (!name) return { error: 'order is required' };
  // A marketplace order: its invoice number once the ledger knows it, or its Unicommerce order code (a Myntra code is a UUID, a
  // Nykaa one NYK-...). A Shopify order is a plain number.
  if (!/^\d+$/.test(name)) {
    let code = name;
    const { data } = await ctx.admin.from('ledger_orders').select('channel_ref').eq('order_name', name).in('channel', [...MARKETPLACE_IDS]).maybeSingle();
    if (data?.channel_ref) code = String(data.channel_ref);
    const shared = await sharedInputs(ctx);
    const mine = await processMarketplace(ctx, [code], shared, true);
    if (mine.held.length) return { error: mine.held[0].why };
    const [res] = mine.results;
    return res ? { ...res, entries: res.ledger.entries } : { error: `order ${code} not found in Unicommerce (pass a marketplace invoice number the ledger holds, or a Unicommerce order code), or not invoiced yet` };
  }
  const nodes = await shopifyOrders(ctx, `name:${name}`, 5);
  // Shopify's name search is loose ("37720" also finds "3-7720"): keep the exact order.
  const exact = nodes.nodes.filter(n => String(n.name).replace(/^#/, '') === name);
  if (!exact.length) return { error: `order ${name} not found on Shopify` };
  const [res] = await process(ctx, exact);
  return { ...res, entries: res.ledger.entries };
}

// What Shopify says about the customer's money on one order: used to find out whether a customer
// was given store credit (or a refund) by hand. Returns no names or contact details.
async function creditHistory(ctx: Ctx, name: string) {
  if (!name) return { error: 'order is required' };
  const res = await gql(ctx, `query CreditHistory($q: String!) {
    orders(first: 5, query: $q) { nodes {
      name displayFinancialStatus cancelledAt tags note createdAt
      totalPriceSet { shopMoney { amount } }
      refunds { createdAt totalRefundedSet { shopMoney { amount } } }
      events(first: 50, reverse: true) { nodes { message createdAt } }
      customer { id storeCreditAccounts(first: 5) { nodes { id balance { amount }
        transactions(first: 50, reverse: true) { nodes { __typename amount { amount } balanceAfterTransaction { amount } createdAt event } } } } }
    } }
  }`, { q: `name:${name}` });
  const o = (res.data.orders.nodes as any[]).find(n => String(n.name).replace(/^#/, '') === name);
  if (!o) return { error: `order ${name} not found on Shopify` };
  const relevant = /credit|refund|return|rto|cancel|payment|captured/i;   // timeline lines about money; notification lines name the customer, so they are left out
  return {
    order: name, financialStatus: o.displayFinancialStatus, cancelledAt: o.cancelledAt, createdAt: o.createdAt, tags: o.tags,
    note: o.note ? String(o.note).slice(0, 300) : null, total: o.totalPriceSet?.shopMoney?.amount,
    refunds: o.refunds.map((r: any) => ({ at: r.createdAt, amount: r.totalRefundedSet?.shopMoney?.amount })),
    customerFound: !!o.customer,
    accounts: (o.customer?.storeCreditAccounts?.nodes ?? []).map((a: any) => ({
      balance: a.balance?.amount,
      transactions: (a.transactions?.nodes ?? []).map((t: any) => ({ type: String(t.__typename).replace('StoreCreditAccount', ''), amount: t.amount?.amount, balanceAfter: t.balanceAfterTransaction?.amount, at: t.createdAt, event: t.event })),
    })),
    events: (o.events?.nodes ?? []).filter((e: any) => relevant.test(e.message) && !/email|@/i.test(e.message)).map((e: any) => ({ at: e.createdAt, message: String(e.message).replace(/<[^>]+>/g, '').slice(0, 200) })),
  };
}

// COD parcels from before the accounting start date that are not in the ledger (Shopify has not touched the
// order since), checked against Velocity: which were paid out on or after the start date (receipts that belong
// to October) and which were delivered and never paid out.
async function velocityGap(ctx: Ctx, body: any) {
  const cutoff = await setting(ctx.admin, 'accounting_start_date', '2026-10-01');
  const from = String(body.from ?? '2026-09-10');
  const today = istDate(Date.now());
  const found: Array<{ name: string; awb: string; cancelled: boolean; rto: boolean; id: number }> = [];
  let after: string | null = null;
  for (let page = 0; page < 40; page++) {
    const res = await gql(ctx, `query Gap($q: String!, $after: String) {
      orders(first: 100, after: $after, query: $q, sortKey: CREATED_AT) {
        pageInfo { hasNextPage endCursor }
        nodes { legacyResourceId name cancelledAt tags paymentGatewayNames fulfillments(first: 3) { trackingInfo { number } } }
      }
    }`, { q: `created_at:>=${from} updated_at:<${cutoff}`, after });
    for (const n of res.data.orders.nodes) {
      if (!/cash_on_delivery|ppcod/i.test((n.paymentGatewayNames ?? []).join(' '))) continue;
      const awb = (n.fulfillments ?? []).flatMap((f: any) => (f.trackingInfo ?? []).map((t: any) => String(t.number ?? ''))).find(Boolean);
      if (!awb) continue;
      found.push({ name: String(n.name).replace(/^#/, ''), awb, id: Number(n.legacyResourceId), cancelled: !!n.cancelledAt, rto: (n.tags ?? []).some((t: string) => /^rto_delivered$/i.test(t)) });
    }
    const conn = res.data.orders;
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  const { data: known } = await ctx.admin.from('ledger_orders').select('order_name').in('order_name', found.map(f => f.name));
  const inLedger = new Set((known ?? []).map(r => String(r.order_name)));
  const todo = found.filter(f => !inLedger.has(f.name) && !f.rto && !f.cancelled);
  const looked = await velocityLookup(ctx, todo.map(f => f.awb));
  const v = looked.recs;
  const rows = todo.map(f => ({ ...f, v: v.get(f.awb) }));
  const paidAfter = rows.filter(r => r.v?.utr_no && String(r.v.remittance_date) >= cutoff);
  const paidBefore = rows.filter(r => r.v?.utr_no && String(r.v.remittance_date) < cutoff);
  const unpaid = rows.filter(r => r.v?.delivery_date && !r.v?.utr_no);
  const undelivered = rows.filter(r => !r.v?.delivery_date);
  const sum = (xs: typeof rows) => Math.round(xs.reduce((a, r) => a + Number(r.v?.cod_amount ?? 0), 0) * 100) / 100;
  const age = (d: string) => Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000);
  return {
    cutoff, from, cod_orders_checked: todo.length, velocity_unreachable: looked.unreachable.size, already_in_ledger: found.filter(f => inLedger.has(f.name)).length,
    paid_on_or_after_start: { orders: paidAfter.length, amount: sum(paidAfter), by_date: Object.fromEntries([...new Set(paidAfter.map(r => String(r.v!.remittance_date)))].sort().map(d => [d, { orders: paidAfter.filter(r => r.v!.remittance_date === d).length, amount: sum(paidAfter.filter(r => r.v!.remittance_date === d)) }])), list: paidAfter.map(r => ({ order: r.name, delivered: r.v!.delivery_date, remitted: r.v!.remittance_date, amount: r.v!.cod_amount, utr: r.v!.utr_no })) },
    paid_before_start: { orders: paidBefore.length, amount: sum(paidBefore) },
    delivered_never_paid: { orders: unpaid.length, amount: sum(unpaid), list: unpaid.map(r => ({ order: r.name, delivered: r.v!.delivery_date, days_ago: age(String(r.v!.delivery_date)), amount: r.v!.cod_amount, scheduled: r.v!.remittance_date })) },
    not_delivered: { orders: undelivered.length, amount: sum(undelivered) },
  };
}

async function report(ctx: Ctx, body: any) {
  const cutoff = await setting(ctx.admin, 'accounting_start_date', '2026-10-01');
  const from = String(body.from ?? cutoff);
  const limit = Math.min(Math.max(Number(body.limit ?? 15), 1), 40);
  const budgetMs = Math.min(Math.max(Number(body.budget_s ?? 0), 0), 100) * 1000;
  const started = Date.now();
  const shared = await sharedInputs(ctx);
  const results: Awaited<ReturnType<typeof process>> = [];
  let after: string | null = body.after ?? null;
  let next: string | null = null;
  do {
    const page = await shopifyOrders(ctx, `updated_at:>=${from}`, limit, after);
    results.push(...await process(ctx, page.nodes, shared));
    next = page.hasNext ? page.cursor : null;
    after = next;
  } while (next && Date.now() - started < budgetMs);

  const summary = { orders: results.length, balanced: 0, not_a_sale: 0, open: 0, attention: 0, awaiting_return: 0, in_transit: 0, refund_due: 0, store_credit_differs: 0, unexplained_residual: 0, bad_facts: 0, needing_balancing_documents: 0 };
  const balancing: Record<string, { orders: number; amount: number }> = {};
  for (const r of results) {
    if (r.skip) { summary.not_a_sale++; continue; }
    if (r.ledger.balanced) summary.balanced++;
    if (r.ledger.status === 'open') summary.open++;
    if (r.ledger.status === 'attention') summary.attention++;
    if (r.ledger.status === 'waiting_invoice') (summary as any).waiting_invoice = ((summary as any).waiting_invoice ?? 0) + 1;
    for (const t of new Set(r.ledger.exceptions.map((e: any) => e.type))) (summary as any)[t as string] = ((summary as any)[t as string] ?? 0) + 1;
    if (r.ledger.balancing.some((b: any) => b.type !== 'return_fee_invoice')) summary.needing_balancing_documents++;
    for (const b of r.ledger.balancing) {
      const t = (balancing[b.type] ??= { orders: 0, amount: 0 });
      t.orders++; t.amount = Math.round((t.amount + b.amount) * 100) / 100;
    }
  }
  const rows = results
    .filter(r => !r.skip)
    .filter(r => !body.only_issues || !r.ledger.balanced || r.ledger.balancing.some((b: any) => b.type !== 'return_fee_invoice'))
    .map(r => ({
      order: r.order, status: r.ledger.status, balanced: r.ledger.balanced, net: r.ledger.net, opening: r.ledger.opening,
      exceptions: r.ledger.exceptions, balancing: r.ledger.balancing, notes: r.notes, held: r.held ?? null,
    }));
  return { cutoff, from, summary, balancing, next, seconds: Math.round((Date.now() - started) / 1000), orders: rows };
}

// ── Storing the ledger ────────────────────────────────────────────────────────

const CHUNK = 40;                 // orders per Shopify query
const DEFAULT_BUDGET_S = 100;     // one call stays well inside the 150 s the platform allows

const budgetMs = (body: any) => Math.min(Math.max(Number(body?.budget_s ?? DEFAULT_BUDGET_S), 5), 110) * 1000;

async function latestRunning(ctx: Ctx) {
  const { data } = await ctx.admin.from('ledger_runs').select('*').eq('status', 'running').order('started_at', { ascending: false }).limit(1);
  return data?.[0] ?? null;
}

async function sync(ctx: Ctx, body: any) {
  const running = await latestRunning(ctx);
  const run = running ?? await startRun(ctx, body.kind === 'incremental' ? 'incremental' : body.kind === 'retry' ? 'manual' : 'full');
  return advance(ctx, run, budgetMs(body));
}

// Recompute and save named orders now (a decision was just recorded for them, e.g. a goodwill credit), without a whole refresh.
// Orders the last run held back are queued again too, so that this small run does not drop their retry.
async function refreshOrders(ctx: Ctx, body: any) {
  const names = (Array.isArray(body.orders) ? body.orders : []).map((n: unknown) => String(n).replace(/^#/, '')).filter(Boolean).slice(0, CHUNK);
  if (!names.length) return { error: 'orders is required' };
  if (await latestRunning(ctx)) return { busy: true };
  const { data } = await ctx.admin.from('ledger_orders').select('order_id, channel_ref').in('order_name', names);
  const wanted: Array<number | string> = (data ?? []).flatMap(r => r.order_id != null ? [Number(r.order_id)] : r.channel_ref ? [`M:${r.channel_ref}`] : []);
  if (!wanted.length) return { error: 'no such order in the ledger' };
  const { data: prev } = await ctx.admin.from('ledger_runs').select('summary').eq('status', 'done').order('started_at', { ascending: false }).limit(1);
  const queue = [...new Set([...wanted, ...heldKeys(prev?.[0]?.summary)])];
  const { data: run, error } = await ctx.admin.from('ledger_runs').insert({ kind: 'manual', status: 'running', queue, total: queue.length, summary: { missing: [], held: [], named: names } }).select('*').single();
  if (error) throw new Error(`could not start a run: ${error.message}`);
  return advance(ctx, run, budgetMs(body));
}

async function tick(ctx: Ctx, body: any) {
  const mode = await setting(ctx.admin, 'ledger_sync_mode', 'off');
  if (mode !== 'live') return { mode, did: 'off' };
  const running = await latestRunning(ctx);
  // Retry runs ("manual") are not on the schedule: leaving them out keeps the hourly and nightly runs on time.
  const { data: done } = await ctx.admin.from('ledger_runs').select('kind, started_at').eq('status', 'done').neq('kind', 'manual').order('started_at', { ascending: false }).limit(50);
  const { data: latest } = await ctx.admin.from('ledger_runs').select('started_at, summary').eq('status', 'done').order('started_at', { ascending: false }).limit(1);
  const at = (r?: { started_at: string }) => r ? Date.parse(r.started_at) : null;
  const heldCount = heldKeys(latest?.[0]?.summary).length;
  const did = decideTick(
    Date.now(),
    running ? { kind: running.kind, status: running.status, startedAt: Date.parse(running.started_at), updatedAt: Date.parse(running.updated_at) } : null,
    at(done?.[0]), at(done?.find(r => r.kind === 'full')),
    heldCount ? { startedAt: at(latest![0])!, count: heldCount } : null,
  );
  if (did === 'busy' || did === 'wait') return { mode, did };
  // Only the scheduled runs leave out open orders that were read recently and have not changed (see startRun).
  const run = did === 'continue' ? running! : await startRun(ctx, did === 'retry' ? 'manual' : did, { gateOpen: true });
  return { mode, did, ...(await advance(ctx, run, budgetMs(body), { resumable: true })) };
}

// The queue: every order updated since the start date (full) or since the last run (incremental),
// plus every order that is still open or needs attention, because those change without Shopify
// noticing (a parcel arrives, a courier delivers, Unicommerce issues an invoice).
//
// A scheduled incremental run (opts.gateOpen) does not read an open order again if the ledger read it less than
// app_settings.ledger_open_reread_hours ago (12; 0 = no limit, the old behaviour) and its source has not updated it
// since: every order read is two or more Unicommerce calls whose answers come back through the Supabase API, and
// reading ~750 unchanged open orders every hour was ~250 MB a day of the free plan's 5 GB egress (2 Dec 2026).
// Orders that need attention or wait for an invoice, held-back retries, changed Myntra payouts, "Refresh now"
// (`sync`) and the nightly full run are not limited. The rule and its tests: _shared/ledger-queue.ts.
async function startRun(ctx: Ctx, kind: 'full' | 'incremental' | 'manual', opts: { gateOpen?: boolean } = {}) {
  const cutoff = await setting(ctx.admin, 'accounting_start_date', '2026-10-01');
  // The orders the last finished run held back are queued again, whatever kind of run this is.
  const { data: prev } = await ctx.admin.from('ledger_runs').select('summary').eq('status', 'done').order('started_at', { ascending: false }).limit(1);
  const retry = heldKeys(prev?.[0]?.summary);
  const ids = new Set<number>();
  const market = new Set<string>();             // Unicommerce codes of marketplace orders (Myntra, Nykaa), queued as "M:<code>"
  for (const k of retry) { if (typeof k === 'number') ids.add(k); else market.add(k.slice(2)); }

  let since = cutoff;
  let myntraError: string | null = null;
  const marketErrors: Record<string, string> = {};   // a marketplace other than Myntra that could not be listed: recorded on the run
  let skippedOpen = 0;
  const rereadMs = kind === 'incremental' && opts.gateOpen
    ? parseRereadHours(await setting(ctx.admin, 'ledger_open_reread_hours', String(DEFAULT_OPEN_REREAD_HOURS)))
    : 0;
  // A "manual" run is the retry of held orders only: nothing else is listed.
  if (kind !== 'manual') {
    if (kind === 'incremental') {
      // The window starts at the last scheduled run: a retry run says nothing about what changed since.
      const { data } = await ctx.admin.from('ledger_runs').select('started_at').eq('status', 'done').neq('kind', 'manual').order('started_at', { ascending: false }).limit(1);
      if (data?.[0]) { const d = istDate(Date.parse(data[0].started_at) - 2 * 86_400_000); since = d > cutoff ? d : cutoff; }
    }
    const listedShopify = await shopifyOrderIds(ctx, `updated_at:>=${since}`);
    // Myntra orders whose payouts a bank credit now proves (or whose payout lines changed) are read again even if the order is complete: a
    // returned order with its credit note is complete before Myntra's money is booked, and its bank, fee, TCS and TDS entries are new.
    // And an order that still holds payouts the reports no longer prove (a report was taken back) is read again to drop them.
    try {
      const paid = await myntraSettlements(ctx, cutoff);
      const names = [...paid.keys()];
      for (let i = 0; i < names.length; i += 100) {
        const { data: held } = await ctx.admin.from('ledger_orders').select('order_name, channel_ref, facts').eq('channel', 'myntra').in('order_name', names.slice(i, i + 100));
        for (const r of held ?? []) if (r.channel_ref && settlementFingerprint(r.facts?.myntraSettlements) !== settlementFingerprint(paid.get(String(r.order_name)))) market.add(String(r.channel_ref));
      }
      const { data: booked } = await ctx.admin.from('ledger_orders').select('order_name, channel_ref').eq('channel', 'myntra').not('facts->myntraSettlements', 'is', null);
      for (const r of booked ?? []) if (r.channel_ref && !paid.has(String(r.order_name))) market.add(String(r.channel_ref));
    } catch (err) { myntraError = myntraError ?? (err instanceof Error ? err.message : String(err)); }
    // Marketplace orders: a full run reads every one since the marketplace went live in Unicommerce; an incremental run those changed
    // since the last run. A Unicommerce problem finding one marketplace's orders must not stop the Shopify orders or the other
    // marketplaces: it is recorded on the run instead (Myntra's as myntra_error, as before; the others in marketplace_errors).
    const listedMarket: Array<{ code: string; updatedAt: number }> = [];
    for (const mp of MARKETPLACES) {
      const from = await setting(ctx.admin, mp.ledgerFromKey, mp.ledgerFromDefault);
      const start = kind === 'full' || since < from ? from : since;
      try {
        const found = await listOrders((path, body) => ucPost(ctx.admin, path, body), mp, {
          fromMs: Date.parse(`${start}T00:00:00+05:30`), dateType: kind === 'full' ? 'CREATED' : 'UPDATED',
        });
        listedMarket.push(...found.map(o => ({ code: o.code, updatedAt: o.updated })));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (mp.id === 'myntra') myntraError = message; else marketErrors[mp.id] = message.slice(0, 300);
      }
    }
    // Every order that is still open, needs attention or waits for an invoice is read again, because those change without Shopify
    // noticing (a waiting order is looked at every run: its invoice may exist now). Open ones that were read recently and that their
    // source has not updated since are left out of a scheduled run (planReads).
    const { data: open } = await ctx.admin.from('ledger_orders').select('order_id, channel, channel_ref, status, computed_at').in('status', ['open', 'attention', 'waiting_invoice']);
    const plan = planReads({
      now: Date.now(), rereadMs, listedShopify, listedMarket,
      stored: (open ?? []).map(r => ({
        orderId: r.order_id != null ? Number(r.order_id) : null,
        channel: String(r.channel), channelRef: r.channel_ref ? String(r.channel_ref) : null,
        status: String(r.status), computedAt: Date.parse(String(r.computed_at)),
      })),
    });
    for (const id of plan.shopify) ids.add(id);
    for (const c of plan.market) market.add(c);
    skippedOpen = plan.skippedOpen;
  }
  const queue: Array<number | string> = [...ids, ...[...market].map(c => `M:${c}`)];
  const { data, error } = await ctx.admin.from('ledger_runs').insert({ kind, status: 'running', queue, total: queue.length, summary: { since, missing: [], held: [], retried: retry.length, ...(rereadMs > 0 ? { reread_hours: rereadMs / 3_600_000, skipped_open: skippedOpen } : {}), ...(myntraError ? { myntra_error: myntraError.slice(0, 300) } : {}), ...(Object.keys(marketErrors).length ? { marketplace_errors: marketErrors } : {}) } }).select('*').single();
  if (error) throw new Error(`could not start a run: ${error.message}`);
  return data;
}

// `opts.resumable` (the scheduled tick): an error such as a Unicommerce timeout does not end the run. The orders already
// saved stay saved and the next tick continues from where this call stopped; only the same place failing several times in a
// row (_shared/ledger-queue.ts MAX_RESUMES) marks the run failed. Before, one 7-second timeout failed the run and the next
// hourly run began again from the first order: 31 failed runs in a week, each re-reading hundreds of orders. "Refresh now"
// (`sync`) is not resumable: it fails at once and says why, as it always did.
async function advance(ctx: Ctx, run: any, budget: number, opts: { resumable?: boolean } = {}) {
  const started = Date.now();
  const queue: Array<number | string> = run.queue ?? [];       // Shopify order ids, and "M:<code>" for marketplace orders (Myntra, Nykaa)
  const missing: number[] = run.summary?.missing ?? [];
  // Orders left as they were because Unicommerce or Velocity could not be reached; the next run tries them again.
  const held: Held[] = run.summary?.held ?? [];
  const addHeld = (more: Held[]) => { for (const h of more) if (!held.some(x => x.key === h.key)) held.push(h); };
  let pos: number = run.pos;
  try {
    const shared = await sharedInputs(ctx);
    while (pos < run.total && Date.now() - started < budget) {
      const chunk = queue.slice(pos, pos + CHUNK);
      const ids = chunk.filter((i): i is number => typeof i === 'number');
      const marketChunk = chunk.filter((i): i is string => typeof i === 'string' && i.startsWith('M:')).map(i => i.slice(2));
      const rows: any[] = [];
      const toClear: string[] = [];
      if (ids.length) {
        const page = await shopifyOrders(ctx, ids.map(i => `id:${i}`).join(' OR '), ids.length);
        const found = new Set(page.nodes.map(n => Number(n.legacyResourceId)));
        for (const i of ids) if (!found.has(i)) missing.push(i);
        const part = partitionHeld(await process(ctx, page.nodes, shared));
        addHeld(part.held);
        rows.push(...part.save.map(r => ledgerRow(r, shared.cutoff)));
      }
      if (marketChunk.length) {
        const mine = await processMarketplace(ctx, marketChunk, shared);
        addHeld(mine.held);
        rows.push(...mine.results.map(r => ledgerRow(r, shared.cutoff)));
        toClear.push(...mine.cleared);
      }
      const { error } = rows.length ? await ctx.admin.rpc('ledger_save_orders', { p_orders: rows }) : { error: null };
      if (error) throw new Error(`saving the ledger: ${error.message}`);
      // A marketplace order waits under its Unicommerce order code and is saved under its invoice number once invoiced (or dropped if
      // cancelled first): remove the waiting row. Only rows with this status and name, after the real row is saved.
      if (toClear.length) {
        const { error: delErr } = await ctx.admin.from('ledger_orders').delete().in('channel', [...MARKETPLACE_IDS]).eq('status', 'waiting_invoice').in('order_name', toClear);
        if (delErr) throw new Error(`clearing waiting orders: ${delErr.message}`);
        toClear.length = 0;
      }
      pos += chunk.length;
      await ctx.admin.from('ledger_runs').update({ pos, error: null, updated_at: new Date().toISOString(), summary: { ...run.summary, missing, held, fail_pos: null, resumes: 0 } }).eq('id', run.id);
    }
    const finished = pos >= run.total;
    if (finished) {
      const counts: Record<string, number> = {};
      for (const st of ['complete', 'open', 'attention', 'not_a_sale', 'waiting_invoice']) {
        const { count } = await ctx.admin.from('ledger_orders').select('order_name', { count: 'exact', head: true }).eq('status', st);
        counts[st] = count ?? 0;
      }
      await ctx.admin.from('ledger_runs').update({ status: 'done', finished_at: new Date().toISOString(), updated_at: new Date().toISOString(), summary: { ...run.summary, missing, held, orders: counts } }).eq('id', run.id);
    }
    return { run: run.id, kind: run.kind, finished, processed: pos, total: run.total, missing: missing.length, held: held.length, seconds: Math.round((Date.now() - started) / 1000) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const again = opts.resumable ? resumeDecision(run.summary, pos) : { resume: false, resumes: 0 };
    if (again.resume) {
      // Left running (status unchanged) with the reason on it; decideTick continues it on a later tick.
      await ctx.admin.from('ledger_runs').update({ error: message.slice(0, 500), updated_at: new Date().toISOString(), summary: { ...run.summary, missing, held, fail_pos: pos, resumes: again.resumes } }).eq('id', run.id);
      return { run: run.id, kind: run.kind, finished: false, paused: message.slice(0, 200), resumes: again.resumes, processed: pos, total: run.total, missing: missing.length, held: held.length, seconds: Math.round((Date.now() - started) / 1000) };
    }
    await ctx.admin.from('ledger_runs').update({ status: 'failed', error: message.slice(0, 500), updated_at: new Date().toISOString() }).eq('id', run.id);
    throw err;
  }
}

// Shopify order ids with the time Shopify says each was last updated (ms). A time that cannot be read counts as "now", so
// the order is read rather than skipped.
async function shopifyOrderIds(ctx: Ctx, q: string): Promise<Array<{ id: number; updatedAt: number }>> {
  const ids: Array<{ id: number; updatedAt: number }> = [];
  let after: string | null = null;
  for (let page = 0; page < 40; page++) {
    const res = await gql(ctx, `query LedgerIds($q: String!, $after: String) {
      orders(first: 250, after: $after, query: $q, sortKey: UPDATED_AT) { pageInfo { hasNextPage endCursor } nodes { legacyResourceId updatedAt } }
    }`, { q, after });
    const conn = res.data.orders;
    for (const n of conn.nodes) {
      const t = Date.parse(String(n.updatedAt));
      ids.push({ id: Number(n.legacyResourceId), updatedAt: Number.isFinite(t) ? t : Date.now() });
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return ids;
}

// ── Gathering ─────────────────────────────────────────────────────────────────

type Shared = Awaited<ReturnType<typeof sharedInputs>>;

// What every order in a run needs, read once per run.
async function sharedInputs(ctx: Ctx) {
  const cutoff = await setting(ctx.admin, 'accounting_start_date', '2026-10-01');
  const sellerState = await setting(ctx.admin, 'seller_state', 'UP');
  // Orders placed from this instant on are in Unicommerce and wait for its invoice; older ones keep Shopify's amounts (migration 032).
  const ucFrom = await setting(ctx.admin, 'uc_orders_from', '2026-09-29T17:07:59Z');
  const invoiceAlertDays = Number(await setting(ctx.admin, 'invoice_wait_alert_days', '3')) || 3;
  const today = istDate(Date.now());
  const rp = await returnPrimeByOrder(ctx);
  // The debits the ERP made to take back double store credit (store-credit-guard).
  const { data: rev } = await ctx.admin.from('store_credit_reversals').select('debit_transaction_id').eq('status', 'reversed');
  const reversalIds = (rev ?? []).map(r => String(r.debit_transaction_id)).filter(Boolean);
  // Decisions a person made about an order (migration 018).
  const { data: adj } = await ctx.admin.from('ledger_adjustments').select('order_name, kind, amount, reason, approved_by');
  const adjustments = new Map<string, any[]>();
  for (const a of adj ?? []) adjustments.set(String(a.order_name), [...(adjustments.get(String(a.order_name)) ?? []), a]);
  // Store credit added by hand that a person booked as goodwill or a credit note (migration 071).
  const { data: hand } = await ctx.admin.from('store_credit_decisions').select('order_name, kind, amount, credit_date, qty, decided_by').neq('kind', 'ignored').order('id');
  const handCredits = new Map<string, any[]>();
  for (const h of hand ?? []) handCredits.set(String(h.order_name), [...(handCredits.get(String(h.order_name)) ?? []), h]);
  // The transaction dates GoKwik's uploaded reports cover (an order paid inside that range but missing from it is a problem).
  const edge = async (asc: boolean) => (await ctx.admin.from('gokwik_payments').select('txn_date').order('txn_date', { ascending: asc }).limit(1)).data?.[0]?.txn_date as string | undefined;
  const [from, to] = [await edge(true), await edge(false)];
  const gatewayCoverage = from && to ? { from, to } : undefined;
  const myntra = await myntraSettlements(ctx, cutoff);
  return { cutoff, sellerState, ucFrom, invoiceAlertDays, today, rp, reversalIds, adjustments, handCredits, gatewayCoverage, myntra };
}

// Myntra's payouts for the orders: the lines of the settlement reports (myntra_settlement_lines), by invoice number, for every payout a
// bank credit proves (same UTR in the narration, same total to the paisa) dated on or after the start date. A payout that is not in
// the bank statement yet, or whose total differs, books nothing: its orders stay awaiting settlement. Read once per run.
async function myntraSettlements(ctx: Ctx, cutoff: string) {
  const all = async (table: string, columns: string, scope: (q: any) => any) => {
    const out: any[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await scope(ctx.admin.from(table).select(columns)).order('id').range(from, from + 999);
      if (error) throw new Error(`${table}: ${error.message}`);
      out.push(...(data ?? []));
      if (!data || data.length < 1000) break;
    }
    return out;
  };
  const lines = (await all('myntra_settlement_lines', 'id, utr, settled_on, invoice, line_id, order_ref, stream, dir, product, commission, fee, tcs, tds, net', q => q))
    .map(r => ({ ...r, product: Number(r.product), commission: Number(r.commission), fee: Number(r.fee), tcs: Number(r.tcs), tds: Number(r.tds), net: Number(r.net) })) as SettlementLine[];
  if (!lines.length) return new Map<string, MyntraSettlement[]>();
  const banks = (await all('finance_lines', 'id, txn_date, credit, remarks', q => q.gt('credit', 0).ilike('remarks', '%MYNTRA DESIGNS%')))
    .map(b => ({ id: Number(b.id), txn_date: String(b.txn_date), credit: Number(b.credit), remarks: String(b.remarks) })) as BankCredit[];
  return settlementFacts(lines, banks, cutoff).facts;
}

async function process(ctx: Ctx, orders: any[], shared?: Shared) {
  const { cutoff, sellerState, ucFrom, invoiceAlertDays, today, rp, reversalIds, adjustments, handCredits, gatewayCoverage } = shared ?? await sharedInputs(ctx);
  const ids = orders.map(o => Number(o.legacyResourceId));
  // GoKwik's settlement report rows (amount, fee, GST, what reached the bank), by Shopify order number.
  const { data: gk } = await ctx.admin.from('gokwik_payments').select('order_name, payment_id, settlement_date, utr, amount, fee, tax, credit')
    .in('order_name', orders.map(o => String(o.name).replace(/^#/, '')));
  const payoutsBy = new Map<string, NonNullable<RawInputs['gatewayPayouts']>>();
  for (const r of gk ?? []) {
    const list = payoutsBy.get(String(r.order_name)) ?? [];
    list.push({ date: String(r.settlement_date), utr: String(r.utr), gross: Number(r.amount), fee: Number(r.fee), tax: Number(r.tax), net: Number(r.credit), ref: String(r.payment_id) });
    payoutsBy.set(String(r.order_name), list);
  }
  const { data: cod } = await ctx.admin.from('cod_deliveries').select('order_id, delivered_on, utr, remittance_date, cod_amount').in('order_id', ids);
  const codBy = new Map((cod ?? []).map(r => [Number(r.order_id), r]));

  // Unicommerce: the order, then its sale invoice and return invoices.
  // An order Unicommerce cannot be asked about is held back, not read as "Unicommerce has nothing".
  const ucBy = new Map<number, RawInputs['uc']>();
  const ucDown = new Map<number, string>();
  const read = await preread(ctx, ids.map(String));
  for (const o of orders) {
    const id = Number(o.legacyResourceId);
    try { ucBy.set(id, await unicommerce(ctx, id, false, read)); }
    catch (err) { if (err instanceof Unreachable) ucDown.set(id, err.message); else throw err; }
  }

  // Velocity's view of every COD parcel that has not been paid out yet: when it was delivered and whether the
  // money has been remitted (UTR). Parcels already paid out are known from cod_deliveries.
  const awbOf = (o: any) => (o.fulfillments ?? []).flatMap((f: any) => (f.trackingInfo ?? []).map((t: any) => String(t.number ?? ''))).find(Boolean) as string | undefined;
  const needVelocity = orders.filter(o => !codBy.get(Number(o.legacyResourceId))?.utr
    && !(o.tags ?? []).some((t: string) => /^rto_delivered$/i.test(t))
    && /cash_on_delivery|ppcod/i.test((o.paymentGatewayNames ?? []).join(' ')));
  const velocity = await velocityLookup(ctx, needVelocity.map(awbOf).filter(Boolean) as string[]);

  const out: Array<{ order: string; orderId: number; facts: any; notes: string[]; skip?: string; held?: string; ledger: ReturnType<typeof buildOrderLedger> }> = [];
  for (const o of orders) {
    const id = Number(o.legacyResourceId);
    const awb = awbOf(o);
    const row = codBy.get(id);
    const v = awb ? velocity.recs.get(awb) : undefined;
    const held = ucDown.get(id) ?? (awb && velocity.unreachable.has(awb) ? 'Velocity could not be reached' : undefined);
    // The money the courier paid out: from the delivery row when it has recorded the UTR, else Velocity's answer.
    const remittance = row?.utr
      ? { utr: String(row.utr), date: String(row.remittance_date ?? row.delivered_on ?? ''), amount: row.cod_amount != null ? Number(row.cod_amount) : null }
      : v?.utr_no ? { utr: String(v.utr_no), date: String(v.remittance_date ?? ''), amount: v.cod_amount != null ? Number(v.cod_amount) : null } : null;
    const built = buildFacts({
      sellerState, ucFrom, today, shopify: o, uc: ucBy.get(id) ?? null,
      rpRequests: rp.get(String(o.name).replace(/^#/, '')) ?? [], reversalIds,
      adjustments: adjustments.get(String(o.name).replace(/^#/, '')) ?? [],
      handCredits: handCredits.get(String(o.name).replace(/^#/, '')) ?? [],
      codDeliveredOn: (row?.delivered_on as string | null) ?? null,
      velocityDeliveredOn: v?.delivery_date ?? null,
      remittance: remittance && remittance.date ? remittance : null,
      gatewayPayouts: payoutsBy.get(String(o.name).replace(/^#/, '')) ?? [],
    });
    if (held) built.notes.push(`${held}: this order is not saved, its last figures stay, and it is tried again`);
    out.push({ order: built.facts.order, orderId: id, facts: built.facts, notes: built.notes, skip: built.skip, held, ledger: buildOrderLedger(built.facts, { cutoff, today, gatewayCoverage, requireState: true, invoiceAlertDays }) });
  }
  return out;
}

// ── Marketplaces (Myntra, Nykaa Fashion: Unicommerce channels MYNTRAPPMP, NYKAA_FASHION) ──────────────────────────
// Their orders are listed by listOrders (_shared/marketplace-orders.ts) in startRun.

// Marketplace orders → ledger results, each built for the marketplace Unicommerce says it belongs to. An order Unicommerce has not
// invoiced yet is left out (it is not a sale yet). With `keepAll` (the single-order action) a result is returned even for a skipped
// order. An order Unicommerce could not be asked about comes back in `held`, to be left as it was.
async function processMarketplace(ctx: Ctx, codes: string[], shared: Shared, keepAll = false) {
  const results: Array<{ order: string; orderId: number | null; facts: any; notes: string[]; skip?: string; ledger: ReturnType<typeof buildOrderLedger> }> = [];
  const held: Held[] = [];
  // Codes that were read and are not waiting for an invoice (any more): a waiting row stored under the order code is deleted by advance().
  const cleared: string[] = [];
  const read = await preread(ctx, codes);
  for (const code of codes) {
    let uc: RawInputs['uc'];
    try { uc = await unicommerce(ctx, code, true, read); }
    catch (err) {
      if (!(err instanceof Unreachable)) throw err;
      held.push({ key: `M:${code}`, order: code, why: err.message });
      continue;
    }
    if (!uc?.order) continue;
    const mp = marketplaceByChannel(uc.order.channel);
    if (!mp) continue;                                          // a Shopify (or other) order code: not a marketplace order
    const built = buildMarketplaceFacts({ channel: mp.id, sellerState: shared.sellerState, today: shared.today, bookFrom: shared.cutoff, uc });
    // Myntra's payouts for this order, proved by the bank (an order not invoiced yet has none). Nykaa's settlements are not imported yet.
    const paid = mp.id === 'myntra' ? shared.myntra.get(built.facts.order) : undefined;
    if (paid) built.facts.myntraSettlements = paid;
    if (!built.facts.waiting) cleared.push(code);
    if (built.ignore && !keepAll) continue;
    results.push({ order: built.facts.order || code, orderId: null, facts: built.facts, notes: built.notes, skip: built.skip ?? built.ignore, ledger: buildOrderLedger(built.facts, { cutoff: shared.cutoff, today: shared.today, requireState: true, invoiceAlertDays: shared.invoiceAlertDays }) });
  }
  return { results, held, cleared };
}

async function shopifyOrders(ctx: Ctx, q: string, first: number, after: string | null = null) {
  const res = await gql(ctx, `query LedgerOrders($q: String!, $first: Int!, $after: String) {
    orders(first: $first, after: $after, query: $q, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes { id legacyResourceId name createdAt cancelledAt tags note paymentGatewayNames
        subtotalPriceSet { shopMoney { amount } } totalShippingPriceSet { shopMoney { amount } } shippingAddress { provinceCode province }
        transactions(first: 20) { id kind status gateway amountSet { shopMoney { amount } } processedAt }
        lineItems(first: 10) { nodes { quantity } }
        refunds { createdAt refundLineItems(first: 10) { nodes { quantity subtotalSet { shopMoney { amount } } } }
          transactions(first: 5) { nodes { kind gateway amountSet { shopMoney { amount } } } } }
        fulfillments(first: 3) { trackingInfo { number } }
        customer { id storeCreditAccounts(first: 1) { nodes { id transactions(first: 50, reverse: true) { nodes { __typename ... on Node { id } amount { amount } createdAt } } } } } }
    }
  }`, { q, first, after });
  const conn = res.data.orders;
  return { nodes: conn.nodes as any[], hasNext: !!conn.pageInfo.hasNextPage, cursor: conn.pageInfo.endCursor as string | null };
}

// The sale orders of a batch, read 10 to a request (readSaleOrders): one request and one whole Unicommerce answer per order was
// most of what a refresh cost in API log lines (Supabase free plan, 16 Dec 2026). Nothing is read ahead when a test simulates
// Unicommerce being down.
async function preread(ctx: Ctx, codes: string[]): Promise<Map<string, SaleOrderRead>> {
  return ctx.sim === 'unicommerce' || !codes.length ? new Map() : await readSaleOrders(ctx.admin, codes);
}

// The order with its sale and return invoices. Throws Unreachable when Unicommerce does not answer; an answer of
// "no such order" (INVALID_SALE_ORDER_CODE, every order from before 29 Sep) is a null, as before.
async function unicommerce(ctx: Ctx, orderId: number | string, marketplace = false, read?: Map<string, SaleOrderRead>): Promise<RawInputs['uc']> {
  const call = async (path: string, body: unknown) => {
    const r = ctx.sim === 'unicommerce' ? { successful: false, errors: [{ description: 'HTTP 503: simulated outage' }] } : await ucPost(ctx.admin, path, body);
    const down = ucUnreachable(r);
    if (down) throw new Unreachable('Unicommerce', down);
    return r;
  };
  // An order the batch read gave is used as it is. Anything it could not give (no such order, a timeout) is asked again on its own,
  // so it is told apart as before: "no such order" is null, no answer at all throws Unreachable.
  const ahead = read?.get(String(orderId));
  let order: any;
  if (ahead && 'so' in ahead) order = ahead.so;
  else {
    const so = await call('/services/rest/v1/oms/saleorder/get', { code: String(orderId) });
    if (!so?.successful || !so.saleOrderDTO) return null;
    order = so.saleOrderDTO;
  }
  // A cancelled order has no invoices to read, except a marketplace order Unicommerce cancelled after a customer return was received:
  // that one was sold and returned (buildMarketplaceFacts), so its sale and return invoices are read like any other order's.
  if (order.status === 'CANCELLED' && !(marketplace && returnedAfterSale(order))) return { order, returnInvoices: {} };
  const pkg: string | undefined = (order.shippingPackages ?? [])[0]?.code;
  const out: NonNullable<RawInputs['uc']> = { order, returnInvoices: {} };
  if (!pkg) return out;
  out.saleInvoice = (await call('/services/rest/v1/invoice/details/get', { shippingPackageCode: pkg, return: false }))?.invoice;
  for (const r of order.returns ?? []) {
    if (!r.returnInvoiceDisplayCode) continue;
    const inv = (await call('/services/rest/v1/invoice/details/get', returnInvoiceRequest(r, pkg)))?.invoice;
    if (inv) out.returnInvoices[r.code] = inv;
  }
  return out;
}

// Return Prime requests, newest first, grouped by Shopify order number.
async function returnPrimeByOrder(ctx: Ctx): Promise<Map<string, any[]>> {
  const token = Deno.env.get('RETURN_PRIME_TOKEN') || (await secrets(ctx.admin, ['returnprime_token'])).returnprime_token;
  if (!token) throw new Error('Return Prime token missing (RETURN_PRIME_TOKEN)');
  const by = new Map<string, any[]>();
  for (let page = 1; page <= RP_PAGES; page++) {
    const res = await fetch(`${RP_API}/return-exchange/v2?page=${page}`, { headers: { 'x-rp-token': token, 'Content-Type': 'application/json' } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.status === false) throw new Error(`Return Prime ${res.status}: ${body?.message ?? 'request failed'}`);
    for (const rq of body.data?.list ?? []) {
      const key = String(rq.order?.name ?? '');
      if (key) (by.get(key) ?? by.set(key, []).get(key)!).push(rq);
    }
    if (!body.data?.hasNextPage) break;
  }
  return by;
}

// Velocity's COD remittance API: delivery date, COD amount, and the remittance (UTR set once paid), by AWB.
// 100 parcels a call, 5 calls a minute, so calls are spaced 13 s apart even across separate lookups.
// `unreachable` holds the parcels whose answer could not be had (Velocity down, rate-limited, no token): an order
// on one of them is held back (_shared/upstream.ts), not rewritten as "no delivery, no payout".
let lastVelocityCall = 0;
async function velocityLookup(ctx: Ctx, awbs: string[]) {
  const list = [...new Set(awbs)];
  if (!list.length) return { recs: new Map<string, VelocityRec>(), unreachable: new Set<string>() };
  const token = ctx.sim === 'velocity' ? undefined : (await secrets(ctx.admin, ['velocity_api_token'])).velocity_api_token;
  if (!token) return { recs: new Map<string, VelocityRec>(), unreachable: new Set(list) };
  const ask = async (batch: string[]) => {
    const wait = 13_000 - (Date.now() - lastVelocityCall);
    if (wait > 0) await sleep(wait);
    lastVelocityCall = Date.now();
    try {
      const res = await fetch(VELOCITY_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: token }, body: JSON.stringify({ awbs: batch }) });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch { return { status: 0, body: null }; }
  };
  return lookupVelocity(list, ask, sleep);
}
