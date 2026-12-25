// store-credit-sync v1
// Matches Shopify's store credit report to the ledger and books what was added by hand, by the owner's rules
// (../_shared/store-credit-match.ts): goodwill, the ERP's own credit note, or nothing. No screen: what no rule settles is kept in
// app_settings.store_credit_review for the month-end session. Daily (migration 071, x-cron-key); admins may call it too.
// POST { dry: true } only says what it would do.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { CORS, type Ctx, cronKeyValid, gql, json, loadCtx, requireAdmin, setting } from '../_shared/shopify-admin.ts';
import { decide, matchStoreCredit, type CustomerOrder, type Line, type Row } from '../_shared/store-credit-match.ts';

const LIMIT = 5000;
const ist = (at: string | number) => new Date(new Date(at).getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);

async function all(query: () => any): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await query().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

async function report(ctx: Ctx, since: string, until: string): Promise<Row[]> {
  const ql = `FROM store_credit_transactions SHOW credited_store_credit_value, debited_store_credit_value GROUP BY day, store_credit_source, store_credit_event, customer_id, order_id SINCE ${since} UNTIL ${until} ORDER BY day LIMIT ${LIMIT}`;
  const res = await gql(ctx, `query($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { rows } } }`, { q: ql });
  const out = res.data.shopifyqlQuery;
  if (out.parseErrors?.length || !out.tableData) throw new Error(`Shopify report: ${JSON.stringify(out.parseErrors)}`);
  if (out.tableData.rows.length >= LIMIT) throw new Error('the report is longer than one read: it needs splitting by month');
  return (out.tableData.rows as Array<Record<string, string | null>>).map(r => ({
    day: String(r.day).slice(0, 10), source: String(r.store_credit_source ?? ''), customerId: r.customer_id ? String(r.customer_id) : '', orderId: r.order_id ? String(r.order_id) : null,
    amount: Math.round((Number(r.credited_store_credit_value || 0) + Number(r.debited_store_credit_value || 0)) * 100) / 100,   // debits come back negative
  })).filter(r => r.amount !== 0);
}

async function customerOrders(ctx: Ctx, admin: SupabaseClient, customerId: string): Promise<CustomerOrder[]> {
  if (!customerId) return [];
  const res = await gql(ctx, `query($id: ID!) { customer(id: $id) { orders(first: 40, sortKey: CREATED_AT, reverse: true) { nodes {
    name createdAt returnStatus tags currentSubtotalLineItemsQuantity subtotalLineItemsQuantity totalPriceSet { shopMoney { amount } } totalRefundedSet { shopMoney { amount } } } } } }`,
    { id: `gid://shopify/Customer/${customerId}` });
  const nodes = res.data.customer?.orders?.nodes ?? [];
  const names = nodes.map((o: any) => o.name.replace(/^#/, ''));
  const lines = names.length ? await all(() => admin.from('ledger_entries').select('id, order_name, account').in('order_name', names).in('account', ['GST SALES', 'GST SALES RETURN']).order('id')) : [];
  const has = (name: string, account: string) => lines.some(l => l.order_name === name && l.account === account);
  return nodes.map((o: any) => {
    const name = o.name.replace(/^#/, '');
    return {
      name, day: ist(o.createdAt), total: Number(o.totalPriceSet.shopMoney.amount), qty: Number(o.subtotalLineItemsQuantity) || 1,
      returned: o.returnStatus !== 'NO_RETURN' || Number(o.totalRefundedSet.shopMoney.amount) > 0 || (o.tags ?? []).some((t: string) => /^(return|rto_delivered)$/i.test(t)),
      sold: has(name, 'GST SALES'), reversed: has(name, 'GST SALES RETURN'),
    };
  });
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const url = Deno.env.get('SUPABASE_URL')!;
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const cronKey = req.headers.get('x-cron-key');
  if (cronKey) { if (!(await cronKeyValid(admin, cronKey))) return json({ error: 'bad cron key' }, 401); }
  else { const denied = await requireAdmin(admin, req); if (denied) return denied; }
  try {
    const body = await req.json().catch(() => ({}));
    const since = await setting(admin, 'accounting_start_date', '2026-10-01');
    // Only credits the ledger has had a chance to read: older than its last full or incremental run, and three days old.
    const { data: run } = await admin.from('ledger_runs').select('started_at').eq('status', 'done').neq('kind', 'manual').order('started_at', { ascending: false }).limit(1);
    if (!run?.length) return json({ did: 'nothing: the ledger has not been read yet' });
    const until = ist(Math.min(Date.parse(run[0].started_at) - 86400_000, Date.now() - 3 * 86400_000));
    const ctx = await loadCtx(admin);
    const rows = await report(ctx, since, until);
    const entries = await all(() => admin.from('ledger_entries').select('id, order_name, entry_date, debit, credit, memo').eq('account', 'STORE CREDIT BY SHOPIFY').gte('entry_date', since).order('id'));
    const orders = await all(() => admin.from('ledger_orders').select('order_name, order_id').not('order_id', 'is', null).order('order_name'));
    const ids = new Map(orders.map(o => [o.order_name, String(o.order_id)]));
    const lines: Line[] = entries.map(l => ({ date: l.entry_date, orderName: l.order_name, orderId: ids.get(l.order_name) ?? '', debit: l.debit, credit: l.credit, memo: l.memo }));
    const done = await all(() => admin.from('store_credit_decisions').select('id, customer_id, amount').order('id'));
    const { customers } = matchStoreCredit(rows, lines, done);

    const decided: any[] = [], review: any[] = [];
    for (const g of customers) {
      const d = decide(g, await customerOrders(ctx, admin, g.customerId), since);
      const item = { customer_id: g.customerId, amount: g.net, credit_date: g.date, order_name: d.order ?? null, qty: d.qty ?? 1, reason: d.reason };
      if (d.kind === 'review') review.push({ ...item, orders: g.orders });
      else decided.push({ ...item, amount: Math.round((g.net - (d.extra ?? 0)) * 100) / 100, kind: d.kind, decided_by: 'the daily store credit job' });
      if (d.extra) decided.push({ ...item, amount: d.extra, kind: 'goodwill', reason: 'given on top of the refund', decided_by: 'the daily store credit job' });
    }
    if (body.dry) return json({ dry: true, until, decided, review });

    if (decided.length) {
      const { error } = await admin.from('store_credit_decisions').insert(decided);
      if (error) throw new Error(error.message);
    }
    await admin.from('app_settings').upsert({ key: 'store_credit_review', value: { at: new Date().toISOString(), until, items: review } }, { onConflict: 'key' });
    // Work the booked orders out again now.
    const names = [...new Set(decided.filter(d => d.kind !== 'ignored').map(d => d.order_name))];
    let refreshed: unknown = null;
    if (names.length) {
      const { data: key } = await admin.from('private_secrets').select('value').eq('key', 'erp_stock_cron_key').single();
      const res = await fetch(`${url}/functions/v1/accounting-ledger`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-key': key!.value }, body: JSON.stringify({ action: 'orders', orders: names }) });
      refreshed = await res.json().catch(() => res.status);
    }
    return json({ until, decided, review, refreshed });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
