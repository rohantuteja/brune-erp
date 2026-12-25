// Shopify's store credit report against the store credit the ledger holds, and what to do with what is left over (owner's
// rules, 26 Dec 2026). Amounts are signed: given is positive, used or taken back negative.

export type Row = { day: string; customerId: string; orderId: string | null; amount: number; source: string };
export type Line = { date: string; orderName: string; orderId: string; debit: number; credit: number; memo: string };
export type Group = { customerId: string; rows: Row[]; orders: string[]; net: number; date: string };
export type CustomerOrder = { name: string; day: string; total: number; qty: number; returned: boolean; sold: boolean; reversed: boolean };
export type Decision = { kind: 'goodwill' | 'credit_note' | 'ignored' | 'review'; order?: string; qty?: number; extra?: number; reason: string };

export const HAND_MEMO = 'store credit given by hand';          // the ledger's own entries for decided credits (ledger.ts)
const AUTOMATIC = /gokwik|return prime|erp sync/i;             // apps that move store credit; anything else is a person
export const GOODWILL_LIMIT = 200;                              // extra credit up to this is a gesture
const FEE_GAP = 100;                                            // a refund differs from the order by at most the return / COD fee

const r2 = (n: number) => Math.round(n * 100) / 100;
const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

export function matchStoreCredit(rows: Row[], entries: Line[], decided: Array<{ customer_id: string; amount: number | string }> = []) {
  const left = entries.filter(e => !String(e.memo).startsWith(HAND_MEMO)).map(e => ({ ...e, amount: r2(Number(e.credit) - Number(e.debit)) }));
  const matched = new Map<Row, (typeof left)[number]>();
  const take = (row: Row, fits: (e: (typeof left)[number]) => boolean) => {
    let best = -1;
    left.forEach((e, i) => { if (e.amount === row.amount && fits(e) && (best < 0 || days(e.date, row.day) < days(left[best].date, row.day))) best = i; });
    if (best >= 0) matched.set(row, left.splice(best, 1)[0]);
  };
  // the same order first, then the same amount within two days (a checkout's use has no order in Shopify's report)
  for (const row of rows) if (row.orderId) take(row, e => String(e.orderId) === row.orderId);
  for (const row of rows) if (!matched.has(row)) take(row, e => days(e.date, row.day) <= 2);
  // one credit the ledger holds as two lines of one order (a refund split by how the order was paid)
  for (const row of rows) {
    if (matched.has(row)) continue;
    const pair = left.flatMap((a, i) => left.slice(i + 1).map(b => [a, b]))
      .find(([a, b]) => a.orderName === b.orderName && a.date === b.date && r2(a.amount + b.amount) === row.amount && days(a.date, row.day) <= 2);
    if (pair) { matched.set(row, pair[0]); pair.forEach(l => left.splice(left.indexOf(l), 1)); }
  }

  const by = new Map<string, { rows: Row[]; orders: Set<string>; net: number }>();
  for (const row of rows) {
    const c = by.get(row.customerId) ?? { rows: [], orders: new Set<string>(), net: 0 };
    const line = matched.get(row);
    if (line) c.orders.add(line.orderName);
    else { c.rows.push(row); c.net = r2(c.net + row.amount); }
    by.set(row.customerId, c);
  }
  for (const d of decided) {
    const c = by.get(String(d.customer_id));
    if (c) c.net = r2(c.net - Number(d.amount));
  }
  const customers: Group[] = [...by].filter(([, c]) => c.rows.length && Math.abs(c.net) >= 0.01)
    .map(([customerId, c]) => ({ customerId, rows: c.rows, net: c.net, orders: [...c.orders].sort(), date: c.rows.reduce((d, r) => (r.day > d ? r.day : d), '') }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return { customers, ledgerOnly: left };
}

export function decide(g: Group, orders: CustomerOrder[], booksStart: string): Decision {
  if (g.net < 0) return { kind: 'ignored', reason: 'credit taken back that the books never gave' };
  if (!g.rows.some(r => !AUTOMATIC.test(r.source))) return { kind: 'review', reason: 'no credit added by hand: the ledger should hold this' };
  const like = (o: CustomerOrder) => Math.abs(o.total - g.net) <= FEE_GAP;
  // (with up to GOODWILL_LIMIT given on top: the credit note is for the order, the rest a gesture)
  const back = orders.filter(o => o.sold && !o.reversed && o.returned && o.day <= g.date && g.net - o.total >= -FEE_GAP && g.net - o.total <= GOODWILL_LIMIT);
  if (back.length === 1) return { kind: 'credit_note', order: back[0].name, qty: back[0].qty, extra: Math.max(0, r2(g.net - back[0].total)), reason: `order ${back[0].name} came back and was refunded by hand` };
  if (back.length > 1) return { kind: 'review', reason: `more than one returned order fits: ${back.map(o => o.name).join(', ')}` };
  const old = orders.find(o => o.day < booksStart && like(o));
  if (old) return { kind: 'ignored', reason: `refund of order ${old.name}, from before the books` };
  // the owner's ruling (26 Dec 2026, order 38205): store credit for an order's amount means it is not a sale, even when
  // no return is recorded (a parcel the courier lost on the way back). Orders from the credit's own day are what it bought.
  const lost = orders.filter(o => o.sold && !o.reversed && o.day < g.date && g.net - o.total >= -FEE_GAP && g.net - o.total <= GOODWILL_LIMIT);
  if (lost.length === 1) return { kind: 'credit_note', order: lost[0].name, qty: lost[0].qty, extra: Math.max(0, r2(g.net - lost[0].total)), reason: `store credit given for order ${lost[0].name}` };
  if (lost.length > 1) return { kind: 'review', reason: `more than one order fits: ${lost.map(o => o.name).join(', ')}` };
  if (g.net <= GOODWILL_LIMIT) {
    const mine = orders.filter(o => o.sold && g.orders.includes(o.name));
    const on = mine.find(o => o.reversed) ?? mine[0] ?? orders.find(o => o.sold);
    if (on) return { kind: 'goodwill', order: on.name, reason: 'a small extra credit given by hand' };
  }
  return { kind: 'review', reason: 'no rule fits' };
}
