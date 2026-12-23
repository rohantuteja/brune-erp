// Order ledger: the double-entry record of one Shopify order, from sale to
// return, built so that THE ORDER NETS TO ZERO whatever the other systems do.
// Pure rules, no network: callers feed in facts read from Shopify, Unicommerce,
// Velocity, GoKwik and Return Prime. Design: docs/accounting-ledger.md.
//
// The control account ("Customer (order control)") is debited for everything
// the customer owes (sale invoice, store credit issued, retained fees) and
// credited for everything that settles it (payment, courier collection, store
// credit used, credit notes). A finished order sums to zero.
//
// Unicommerce's return invoice can be short (a COD return-to-origin reverses the
// goods but not the COD charge) or, after a change on their side, too big; for
// orders from before 29 Sep it doesn't exist at all. The ledger compares what
// each document says with what the order requires and issues the difference
// itself ('erp' vouchers), so Tally always receives balanced orders. An order
// that still doesn't net to zero, or whose store credit differs from the
// customer's entitlement (a double credit), is an exception and is not exported.
//
// Amounts are rupees, tax-inclusive unless a field says otherwise. Dates are
// IST, YYYY-MM-DD. `cutoff` (accounting_start_date) splits the entries: those
// before it belong to months already closed in Tally and are never exported.

import { marketplaceById, type MarketplaceId } from './marketplaces.ts';

// Account names are the owner's Tally ledger names, exactly as spelled there (two spaces in "IGST Input  UP" are real).
// Several accounts share one Tally ledger (product sales, the COD charge and the return fee all post to GST SALES), so
// an entry also says which `part` of the sale it is and, for goods, how many pieces.
export const CUSTOMER = 'Customer (order control)';
// Myntra (and every marketplace, marketplaces.ts) is a marketplace: the invoice is to the end customer (B2C, the customer's state is the
// place of supply), but the marketplace collects the payment and pays us later, net of its own fees, TCS and TDS. So the order's
// control account is a clearing account for what the marketplace still owes us, like a payment gateway: its own receivable.
export const MYNTRA = 'Myntra receivable (order control)';
export const SALES = 'GST SALES';
export const SALES_RETURN = 'GST SALES RETURN';
export const GST_OUT = { igst: 'IGST OUTPUT UP', cgst: 'CGST Output UP', sgst: 'SGST Output UP' } as const;
export const GATEWAY = 'Easebuzz Private Limited';                      // GoKwik pays out through Easebuzz
export const RAZORPAY = 'Razorpay Payment Private Limited';
export const COD_RECEIVABLE = 'COD receivable (Velocity)';
export const BANK = 'ICICI Bank';
export const STORE_CREDIT = 'STORE CREDIT BY SHOPIFY';
export const GOODWILL = 'Goodwill credits';
export const ROUND_OFF = 'ROUND OFF';
export const GATEWAY_FEE = 'Payment Gateway Expenses';
export const GST_INPUT_IGST = 'IGST Input  UP';
// What Myntra takes out of a payout. The fixed fee posts to GATEWAY_FEE (its amount comes from each order's line, it is not always the same).
export const MYNTRA_COMMISSION = 'Myntra Commission';
export const MYNTRA_RETURN_FEE = 'Myntra Return Fees';
// TCS and TDS are receivables the owner claims later; Tally has one ledger per financial year (April to March): "Tax Collected at source 26-27".
export const fyLabel = (date: string) => { const y = Number(date.slice(0, 4)), start = Number(date.slice(5, 7)) >= 4 ? y : y - 1; return `${String(start).slice(2)}-${String(start + 1).slice(2)}`; };
export const tcsLedger = (date: string) => `Tax Collected at source ${fyLabel(date)}`;
export const tdsLedger = (date: string) => `Tax Deducted at source ${fyLabel(date)}`;
// TCS (section 52 of the GST Act, 0.5%) and TDS (section 194-O, 0.1%) a marketplace holds back on the taxable value of a sale, and
// gives back on a return. Myntra's payout lines carry exactly these rates on every item (checked on October's payouts, 23 Dec 2026).
// From this date they are booked on the order when it is sold and reversed on its credit note, so they show in the month of the sale
// and not only once Myntra has paid; an order sold earlier (October, which the accountant booked) keeps them on the payout.
export const WITHHOLDING_FROM = '2026-11-01';
const WITHHOLDING: Partial<Record<MarketplaceId, { tcs: number; tds: number }>> = { myntra: { tcs: 0.005, tds: 0.001 } };
const PAISE = 0.05;                 // Myntra works in three decimals and item by item: differences this small are only rounding
const gatewayLedger = (name?: string) => /razorpay/i.test(name ?? '') ? RAZORPAY : GATEWAY;

// The state the goods go to (the place of supply): on every customer-side voucher, decides IGST or CGST+SGST, and the B2C return is by state.
export type PlaceOfSupply = { code: string; name: string; source: 'shopify' | 'unicommerce' };

export type Waiting = {
  amount: number;                 // what the order is worth as the channel says (goods + shipping or COD charge): an estimate, not an invoice
  paid: number;                   // prepaid money and store credit already taken
  mode: 'prepaid' | 'part paid' | 'cod' | 'marketplace';
  inUnicommerce: boolean;         // Unicommerce has the order and has not invoiced it; false = it has not imported the order
  shipped?: boolean;              // a tracking number exists although there is no invoice
  cancelledInUnicommerce?: boolean;   // Unicommerce cancelled its copy of the order and Shopify did not
};

// One order's part of one Myntra payout (one NEFT, one UTR): its forward lines (paid to us) and reverse lines (taken back), the amounts
// GST-inclusive as Myntra reports them, and `share`: the cents of the bank credit this line carries (forward +, reverse -; the shares of
// a payout add up to the bank credit exactly).
export type MyntraSettlement = {
  utr: string;
  date: string;                   // the bank credit's date
  lines: Array<{ dir: 'forward' | 'reverse'; product: number; commission: number; fee: number; tcs: number; tds: number; share: number }>;
};

/** The lines of an order's entry for one payout, as [account, debit, credit]; null when a line does not add up (more than 5 paise out).
 *  Forward: Dr bank share, fixed fee, commission, the GST on both, TCS, TDS  =  Cr what Myntra owed for the item.
 *  Reverse: Dr what Myntra owed (again), return fee and its GST  =  Cr bank share (negative), commission and its GST, TCS, TDS.
 *  Lines of one order in one payout are netted, so a returned order shows only what it cost: the money, TCS and TDS cancel and
 *  are left off. The paisa the three-decimal figures leave over is put in the TCS line, so no round-off entry is needed. */
export function settlementLines(s: MyntraSettlement): Array<[string, number, number]> | null {
  const net = new Map<string, number>();                      // debit positive
  const add = (account: string, amount: number) => net.set(account, Math.round(((net.get(account) ?? 0) + amount) * 100) / 100);
  const split = (gross: number) => { const ex = Math.round(gross / 1.18 * 100) / 100; return { ex, gst: Math.round(gross * 100) / 100 - ex }; };
  const rd = (n: number) => Math.round(n * 100) / 100;
  for (const l of s.lines) {
    const prod = rd(l.product), c = split(l.commission), f = split(l.fee), tcs = rd(l.tcs), tds = rd(l.tds);
    const legs: Array<[string, number]> = l.dir === 'forward'
      ? [[BANK, l.share], [GATEWAY_FEE, f.ex], [GST_INPUT_IGST, rd(f.gst + c.gst)], [MYNTRA_COMMISSION, c.ex], [tcsLedger(s.date), tcs], [tdsLedger(s.date), tds], [MYNTRA, -prod]]
      : [[BANK, l.share], [MYNTRA_RETURN_FEE, f.ex], [GST_INPUT_IGST, rd(f.gst - c.gst)], [MYNTRA_COMMISSION, -c.ex], [tcsLedger(s.date), -tcs], [tdsLedger(s.date), -tds], [MYNTRA, prod]];
    const off = rd(legs.reduce((sum, [, amount]) => sum + amount, 0));
    if (Math.abs(off) > 0.05) return null;
    for (const [account, amount] of legs) add(account, account === tcsLedger(s.date) ? amount - off : amount);
  }
  const order = [BANK, GATEWAY_FEE, MYNTRA_RETURN_FEE, MYNTRA_COMMISSION, GST_INPUT_IGST, tcsLedger(s.date), tdsLedger(s.date), MYNTRA];
  return order.flatMap((account): Array<[string, number, number]> => {
    const amount = net.get(account) ?? 0;
    return Math.abs(amount) < 0.005 ? [] : [[account, amount > 0 ? amount : 0, amount < 0 ? -amount : 0]];
  });
}

export type Facts = {
  order: string;                 // Shopify order number; for a marketplace order (Myntra, Nykaa), its Unicommerce invoice number
  channel?: 'shopify' | MarketplaceId; // where the order came from (default shopify)
  channelRef?: string;            // a marketplace order: its Unicommerce order code
  state?: PlaceOfSupply;          // absent = the state could not be found (the order cannot be exported)
  // Cancelled before dispatch, so never a sale (no sale is booked), but the customer had paid through a gateway, or paid with
  // store credit that did not all come back. Booking that money is not automatic: it is always an exception.
  cancelled?: { paid: number; refunded: number; via: string[] };
  // Not a sale yet: Unicommerce has not issued the sale invoice. Nothing is booked (no entries) and nothing is exported; the
  // order is listed on the Ledger page until the invoice exists, then it is built as a normal sale on the order date.
  waiting?: Waiting;
  refundedOut?: number;           // what Shopify says it refunded to the customer (successful REFUND transactions); checked against what the ledger shows going back
  rate: number;                   // GST rate, 0.05 for garments up to ₹2,500
  igst: boolean;                  // inter-state: IGST; otherwise CGST + SGST
  goods: number;                  // goods on the sale invoice, after discounts, tax-inclusive
  codFee: number;                 // COD charge on the sale invoice, tax-inclusive (0 if none)
  saleDate: string;               // the day the sale is booked: the Shopify order date (IST)
  invoiceDate?: string;           // the Unicommerce sale invoice's own date (absent when no invoice exists); the sale is NOT booked on it
  saleDoc?: string;               // Unicommerce sale invoice number
  qty?: number;                   // pieces on the sale invoice (Tally stock lines need the quantity)
  delivered?: { date: string; amount: number; estimated?: boolean };   // courier collected this COD amount (estimated: the date is a guess)
  rtoOnTheWay?: { state: 'initiated' | 'in_transit'; since?: string };   // the courier is bringing the parcel back (not there yet)
  remitted?: { date: string; amount: number; utr: string }; // the courier paid that COD money into the bank (UTR)
  payments?: Array<{ date: string; amount: number; ref: string; gateway?: string }>;   // prepaid money taken by a gateway (Shopify's gateway name picks the Tally ledger)
  // What the gateway reports it paid out for this order (GoKwik's settlement report). Absent = not checked; [] = nothing paid out yet.
  gatewayPayouts?: Array<{ date: string; utr: string; gross: number; fee: number; tax: number; net: number; ref?: string }>;
  // Myntra's payouts for this order, each proved by a bank credit (_shared/myntra-settlement.ts). Absent or [] = nothing paid out yet.
  myntraSettlements?: MyntraSettlement[];
  storeCreditUsed?: Array<{ date: string; amount: number }>;         // store credit spent at checkout
  approved?: Array<{ kind: 'goodwill_credit'; amount: number; reason: string; by: string }>;   // decisions a person made (ledger_adjustments)
  returns?: Array<{
    kind: 'rto' | 'customer';
    date: string;                 // when the return invoice / credit note is dated
    goodsReturned: number;        // goods value coming back, tax-inclusive
    qty?: number;                 // pieces coming back
    uc?: { doc: string; goods: number; codFee: number; qty?: number };   // Unicommerce's return invoice; absent = none exists
    storeCredit?: Array<{ date: string; amount: number; ref: string }>;   // credits issued (negative = taken back)
    returnFee?: number;           // return fee kept from the customer (₹99)
    cashRefund?: { date: string; amount: number };
    pending?: boolean;            // the parcel is not back yet: no credit note exists or is due; store credit is still checked
    refundedOn?: string;          // when the customer was refunded (shows how long a pending return has been waiting)
  }>;
};

export type Entry = {
  date: string; voucher: string; account: string; debit: number; credit: number;
  doc?: string; by: 'unicommerce' | 'erp' | 'shopify' | 'return_prime' | 'courier' | 'gateway' | 'myntra';
  memo: string;
  part?: 'goods' | 'cod_charge' | 'return_fee';   // on GST SALES / GST SALES RETURN lines: which part of the sale this is
  qty?: number;                                   // on a goods line: the pieces
};
export type Balancing = { type: 'credit_note_goods' | 'credit_note_cod_fee' | 'retained_cod_fee_invoice' | 'return_fee_invoice'; amount: number; reason: string };
export type Exception = {
  type: 'store_credit_differs' | 'unexplained_residual' | 'awaiting_return' | 'in_transit' | 'rto_on_the_way' | 'refund_due' | 'remittance_overdue' | 'remittance_differs' | 'awaiting_settlement' | 'awaiting_clawback' | 'awaiting_payout' | 'payout_missing' | 'payout_differs' | 'bad_facts'
    | 'no_state' | 'cancelled_after_payment' | 'refund_not_booked' | 'invoice_overdue';
  amount: number; reason: string;
};
// awaiting_return, in_transit, awaiting_settlement, awaiting_clawback and awaiting_payout are normal stages of an order that is not finished yet.
const OPEN_STAGES = new Set<Exception['type']>(['awaiting_return', 'in_transit', 'rto_on_the_way', 'awaiting_settlement', 'awaiting_clawback', 'awaiting_payout']);
export type OrderLedger = {
  entries: Entry[]; exportable: Entry[]; balancing: Balancing[]; exceptions: Exception[];
  net: number;          // whole life; must be 0
  opening: number;      // control balance carried in from before the cutoff
  balanced: boolean;    // net is zero and no exceptions: safe to export
  codOpen: number;      // COD collected by the courier and not yet paid into the bank
  gatewayOpen: number;  // prepaid money the gateway holds and has not paid out yet
  status: 'complete' | 'open' | 'attention' | 'waiting_invoice';   // open = still travelling, attention = a person must look, waiting_invoice = not a sale yet
};

const r2 = (n: number) => Math.round(n * 100) / 100;
const sumOf = (xs?: Array<{ amount: number }>) => (xs ?? []).reduce((a, x) => a + x.amount, 0);
// Delivered this long ago with no remittance: a courier or cash problem to chase.
const REMITTANCE_OVERDUE_DAYS = 10;
// GoKwik has taken at most 4 days from payment to payout so far (a Friday payment paid the next Tuesday).
const PAYOUT_MAX_DAYS = 5;
const split = (amount: number, rate: number) => { const taxable = r2(amount / (1 + rate)); return { taxable, tax: r2(amount - taxable) }; };

// An order Unicommerce has not invoiced yet: no entries at all. It is only flagged when it has waited too long (opts.invoiceAlertDays,
// 3 by default), was dispatched without an invoice, or Unicommerce cancelled its copy while Shopify did not.
const daysBetween = (from: string, to?: string) => to ? Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 864e5)) : 0;
function waitingLedger(f: Facts, today: string | undefined, alertDays: number): OrderLedger {
  const w = f.waiting!;
  const days = daysBetween(f.saleDate, today);
  const paid = w.paid > 0 ? `; the customer has already paid ${w.paid.toFixed(2)}` : '';
  const exceptions: Exception[] = [];
  const reason = w.cancelledInUnicommerce
    ? `Unicommerce cancelled its copy of this order but it is not cancelled here: find out why${paid}`
    : w.shipped
      ? `dispatched (it has a tracking number) but Unicommerce has issued no sale invoice: it cannot be booked or exported until the invoice exists${paid}`
      : days >= alertDays
        ? `ordered ${days} day${days === 1 ? '' : 's'} ago and Unicommerce has not invoiced it${w.inUnicommerce ? '' : ' (it has not even imported the order)'}${paid}`
        : null;
  if (reason) exceptions.push({ type: 'invoice_overdue', amount: w.amount, reason });
  return { entries: [], exportable: [], balancing: [], exceptions, net: 0, opening: 0, balanced: false, codOpen: 0, gatewayOpen: 0, status: 'waiting_invoice' };
}

// gatewayCoverage: the transaction dates GoKwik's uploaded reports cover (from the earliest to the latest payment in them).
// requireState: an order with no state is an exception (the Tally file puts the state on every voucher, so it cannot be exported).
export function buildOrderLedger(f: Facts, opts: { cutoff: string; today?: string; gatewayCoverage?: { from: string; to: string }; requireState?: boolean; invoiceAlertDays?: number }): OrderLedger {
  if (f.waiting) return waitingLedger(f, opts.today, opts.invoiceAlertDays ?? 3);
  const market = marketplaceById(f.channel);
  const ctrl = market?.receivable ?? CUSTOMER;                     // the account that must net to zero
  const entries: Entry[] = [];
  const balancing: Balancing[] = [];
  const exceptions: Exception[] = [];

  // One voucher = lines that balance. GST lines follow the order's tax type.
  type Line = [account: string, debit: number, credit: number, part?: Entry['part'], qty?: number];
  const voucher = (date: string, kind: string, by: Entry['by'], doc: string | undefined, memo: string, lines: Line[]) => {
    const dr = r2(lines.reduce((s, l) => s + l[1], 0));
    const cr = r2(lines.reduce((s, l) => s + l[2], 0));
    if (Math.abs(dr - cr) > 0.005) throw new Error(`${f.order}: ${kind} voucher is unbalanced (${dr} vs ${cr})`);
    for (const [account, debit, credit, part, qty] of lines) {
      if (debit || credit) entries.push({ date, voucher: kind, account, debit: r2(debit), credit: r2(credit), doc, by, memo, ...(part ? { part } : {}), ...(qty != null ? { qty } : {}) });
    }
  };
  const gst = (tax: number, side: 'debit' | 'credit', kind: 'output'): Line[] => {
    if (!tax) return [];
    const put = (name: string, amt: number): Line => side === 'debit' ? [name, amt, 0] : [name, 0, amt];
    if (f.igst) return [put(GST_OUT.igst, tax)];
    const half = r2(tax / 2);
    return [put(GST_OUT.cgst, half), put(GST_OUT.sgst, r2(tax - half))];
  };
  const parts = (goods: number, cod: number) => ({ g: split(goods, f.rate), c: split(cod, f.rate) });
  // The customer got more than they were due and a person approved exactly that extra (a goodwill credit).
  const approvedExtra = (extra: number) => (f.approved ?? []).find(a => a.kind === 'goodwill_credit' && Math.abs(a.amount - extra) <= 0.01);
  const bookGoodwill = (date: string, tag: string, extra: number, a: { reason: string; by: string }) =>
    voucher(date, 'goodwill', 'erp', undefined, `${tag}: extra store credit of ${extra.toFixed(2)} approved by ${a.by}: ${a.reason}`,
      [[GOODWILL, extra, 0], [ctrl, 0, extra]]);

  if (f.goods < 0 || f.codFee < 0 || !(f.rate >= 0)) {
    return { entries, exportable: [], balancing, exceptions: [{ type: 'bad_facts', amount: 0, reason: 'negative amounts or rate' }], net: 0, opening: 0, balanced: false, codOpen: 0, gatewayOpen: 0, status: 'attention' };
  }

  // Sale invoice
  {
    const p = parts(f.goods, f.codFee);
    voucher(f.saleDate, 'sale', f.saleDoc ? 'unicommerce' : 'shopify', f.saleDoc, `sale ${f.order}`, [
      [ctrl, r2(f.goods + f.codFee), 0],
      [SALES, 0, p.g.taxable, 'goods', f.qty], [SALES, 0, p.c.taxable, 'cod_charge'],
      ...gst(r2(p.g.tax + p.c.tax), 'credit', 'output'),
    ]);
  }
  // What the marketplace holds back from this sale (WITHHOLDING_FROM). `accrued` is booked here; a credit note gives back its part.
  const rates = market && f.saleDate >= WITHHOLDING_FROM ? WITHHOLDING[market.id] : undefined;
  const heldOn = (gross: number) => { const t = split(gross, f.rate).taxable; return { tcs: r2(t * (rates?.tcs ?? 0)), tds: r2(t * (rates?.tds ?? 0)) }; };
  // How much of `left` an amount of `want` uses up: all of it when only paise apart, so no paise are left on the order.
  const take = (want: number, left: number) => left <= 0 || want <= 0 ? 0 : Math.abs(left - want) <= PAISE ? left : Math.min(want, left);
  const accrued = rates ? heldOn(r2(f.goods + f.codFee)) : { tcs: 0, tds: 0 };
  voucher(f.saleDate, 'tcs_tds', 'erp', undefined, `TCS and TDS held back on the sale ${f.order}`, [
    [tcsLedger(f.saleDate), accrued.tcs, 0], [tdsLedger(f.saleDate), accrued.tds, 0], [ctrl, 0, r2(accrued.tcs + accrued.tds)]]);

  // Settlements of what the customer owes
  if (f.delivered) {
    voucher(f.delivered.date, 'delivery', 'courier', undefined, 'COD collected by the courier', [
      [COD_RECEIVABLE, f.delivered.amount, 0], [ctrl, 0, f.delivered.amount]]);
  }
  if (f.delivered && f.remitted) {
    voucher(f.remitted.date, 'remittance', 'courier', f.remitted.utr, 'COD paid into the bank by the courier (UTR)', [
      [BANK, f.remitted.amount, 0], [COD_RECEIVABLE, 0, f.remitted.amount]]);
  }
  for (const p of f.payments ?? []) {
    voucher(p.date, 'payment', 'gateway', p.ref, 'prepaid payment', [[gatewayLedger(p.gateway), p.amount, 0], [ctrl, 0, p.amount]]);
  }
  // The gateway paying the money out: the full amount leaves the gateway's account; the bank gets it less the gateway's fee and
  // the GST on that fee, both booked here from the gateway's report (its monthly tax invoice is only checked against the sum).
  for (const g of f.gatewayPayouts ?? []) {
    const net = r2(g.gross - g.fee - g.tax);
    voucher(g.date, 'payout', 'gateway', g.utr, `GoKwik payout ${g.utr}`, [
      [BANK, net, 0], [GATEWAY_FEE, g.fee, 0], [GST_INPUT_IGST, g.tax, 0], [GATEWAY, 0, g.gross]]);
  }
  // Myntra paying out: what it paid us for this order and what it took back, net of its fees, commission, TCS and TDS, on the day the
  // bank credit arrived. The bank leg is this order's share of the transfer (negative when it only cost money). Amounts are what Myntra's
  // report says, not what we expect: nothing is judged, the money is booked as it moved.
  // What the sale already booked as TCS and TDS is not booked again: that part of a payout's line goes to the receivable. Money paid
  // and money taken back are counted apart (the credit note, not the payout, reverses the sale's TCS and TDS).
  const unused = { forward: { ...accrued }, reverse: { ...accrued } };
  for (const m of f.myntraSettlements ?? []) {
    const legs = settlementLines(m);
    if (!legs) { exceptions.push({ type: 'bad_facts', amount: 0, reason: `Myntra's payout ${m.utr} does not add up for this order, so it is not booked` }); continue; }
    const amounts = new Map(legs.map(([account, debit, credit]) => [account, r2(debit - credit)]));      // debit positive
    const move = (account: string, amount: number) => amounts.set(account, r2((amounts.get(account) ?? 0) + amount));
    for (const dir of ['forward', 'reverse'] as const) {
      const lines = m.lines.filter(l => l.dir === dir), sign = dir === 'forward' ? 1 : -1;
      for (const [key, account] of [['tcs', tcsLedger(m.date)], ['tds', tdsLedger(m.date)]] as const) {
        const used = take(r2(lines.reduce((s, l) => s + r2(l[key]), 0)), unused[dir][key]);
        if (!used) continue;
        unused[dir][key] = r2(unused[dir][key] - used);
        move(account, -sign * used);
        move(ctrl, sign * used);
      }
    }
    voucher(m.date, 'settlement', 'myntra', m.utr, `Myntra payout ${m.utr}`, [...amounts].map(([account, a]): Line => [account, a > 0 ? a : 0, a < 0 ? -a : 0]));
  }
  for (const s of f.storeCreditUsed ?? []) {
    voucher(s.date, 'store_credit_used', 'shopify', undefined, 'store credit spent at checkout', [[STORE_CREDIT, s.amount, 0], [ctrl, 0, s.amount]]);
  }

  // Returns
  const givenBack = { tcs: 0, tds: 0 };
  for (const [i, ret] of (f.returns ?? []).entries()) {
    const tag = `return ${i + 1} (${ret.kind})`;
    const fullReturn = ret.kind === 'rto';                      // never delivered: the whole sale ends
    const ucGoods = ret.uc?.goods ?? 0;
    const ucCod = ret.uc?.codFee ?? 0;

    // Credit notes and fees are due once the parcel is back (a pending return has none yet).
    if (!ret.pending) {
      if (ret.uc) {
        const p = parts(ucGoods, ucCod);
        voucher(ret.date, 'credit_note', 'unicommerce', ret.uc.doc, `${tag}: Unicommerce return invoice`, [
          [SALES_RETURN, p.g.taxable, 0, 'goods', ret.uc.qty ?? ret.qty], [SALES, p.c.taxable, 0, 'cod_charge'],
          ...gst(r2(p.g.tax + p.c.tax), 'debit', 'output'),
          [ctrl, 0, r2(ucGoods + ucCod)],
        ]);
      }
      // What the order requires of its credit notes, and what is missing or extra.
      const needGoods = ret.goodsReturned;
      if (r2(needGoods - ucGoods) > 0.005) {
        const amt = r2(needGoods - ucGoods);
        const p = split(amt, f.rate);
        balancing.push({ type: 'credit_note_goods', amount: amt, reason: ret.uc ? `Unicommerce's return invoice covers ${ucGoods.toFixed(2)} of ${needGoods.toFixed(2)} goods` : 'no Unicommerce return invoice exists for this order' });
        voucher(ret.date, 'credit_note', 'erp', undefined, `${tag}: credit note for goods`, [
          [SALES_RETURN, p.taxable, 0, 'goods', ret.qty != null ? Math.max(0, ret.qty - (ret.uc?.qty ?? 0)) : undefined], ...gst(p.tax, 'debit', 'output'), [ctrl, 0, amt]]);
      }
      if (fullReturn && r2(f.codFee - ucCod) > 0.005) {
        const amt = r2(f.codFee - ucCod);
        const p = split(amt, f.rate);
        balancing.push({ type: 'credit_note_cod_fee', amount: amt, reason: 'returned to origin: the COD charge was never collected, so it is reversed too' });
        voucher(ret.date, 'credit_note', 'erp', undefined, `${tag}: credit note for the COD charge`, [
          [SALES, p.taxable, 0, 'cod_charge'], ...gst(p.tax, 'debit', 'output'), [ctrl, 0, amt]]);
      }
      if (!fullReturn && ucCod > 0.005) {
        // The customer paid the COD charge and it is kept: bill it back.
        const p = split(ucCod, f.rate);
        balancing.push({ type: 'retained_cod_fee_invoice', amount: ucCod, reason: "the return invoice reversed the COD charge, but the customer paid it and it is kept" });
        voucher(ret.date, 'invoice', 'erp', undefined, `${tag}: retained COD charge`, [
          [ctrl, ucCod, 0], [SALES, 0, p.taxable, 'cod_charge'], ...gst(p.tax, 'credit', 'output')]);
      }
      // Return fee kept from the customer: Unicommerce never invoices it
      if (ret.returnFee && ret.returnFee > 0) {
        const p = split(ret.returnFee, f.rate);
        balancing.push({ type: 'return_fee_invoice', amount: ret.returnFee, reason: 'return fee kept from the customer' });
        voucher(ret.date, 'invoice', 'erp', undefined, `${tag}: return fee`, [
          [ctrl, ret.returnFee, 0], [SALES, 0, p.taxable, 'return_fee'], ...gst(p.tax, 'credit', 'output')]);
      }
      // The TCS and TDS on what came back are given back with the credit note.
      if (rates) {
        const part = heldOn(r2(ret.goodsReturned + (fullReturn ? f.codFee : 0)));
        const tcs = take(part.tcs, r2(accrued.tcs - givenBack.tcs)), tds = take(part.tds, r2(accrued.tds - givenBack.tds));
        givenBack.tcs = r2(givenBack.tcs + tcs); givenBack.tds = r2(givenBack.tds + tds);
        voucher(ret.date, 'tcs_tds', 'erp', undefined, `${tag}: TCS and TDS given back`, [
          [ctrl, r2(tcs + tds), 0], [tcsLedger(ret.date), 0, tcs], [tdsLedger(ret.date), 0, tds]]);
      }
    }
    // Store credit actually issued (and anything taken back)
    let issued = 0;
    for (const c of ret.storeCredit ?? []) {
      issued = r2(issued + c.amount);
      voucher(c.date, 'store_credit', 'return_prime', c.ref, `${tag}: store credit ${c.amount < 0 ? 'taken back' : 'issued'}`,
        c.amount >= 0 ? [[ctrl, c.amount, 0], [STORE_CREDIT, 0, c.amount]] : [[STORE_CREDIT, -c.amount, 0], [ctrl, 0, -c.amount]]);
    }
    if (ret.cashRefund) {
      voucher(ret.cashRefund.date, 'refund', 'gateway', undefined, `${tag}: cash refund`, [[ctrl, ret.cashRefund.amount, 0], [BANK, 0, ret.cashRefund.amount]]);
    }
    // A parcel returned to origin pays back everything the customer paid (prepaid money, a part-payment,
    // store credit spent). A person rounds a manual credit, so a difference under a rupee goes to Round off.
    if (ret.kind === 'rto' && (ret.storeCredit?.length || ret.cashRefund)) {
      const entitled = r2(sumOf(f.payments) + sumOf(f.storeCreditUsed));
      const got = r2(issued + (ret.cashRefund?.amount ?? 0));
      const diff = r2(got - entitled);
      const ok = diff > 1.005 ? approvedExtra(diff) : undefined;
      if (ok) {
        bookGoodwill(ret.storeCredit?.[ret.storeCredit.length - 1]?.date ?? ret.date, tag, diff, ok);
      } else if (Math.abs(diff) > 1.005) {
        exceptions.push({ type: 'store_credit_differs', amount: diff,
          reason: `${got.toFixed(2)} was credited or refunded but the customer paid ${entitled.toFixed(2)}, ${Math.abs(diff).toFixed(2)} ${diff > 0 ? 'more' : 'less'}` });
      } else if (Math.abs(diff) > 0.005) {
        const when = ret.storeCredit?.[ret.storeCredit.length - 1]?.date ?? ret.date;
        voucher(when, 'round_off', 'erp', undefined, `${tag}: store credit differs from what was paid by ${Math.abs(diff).toFixed(2)}`,
          diff > 0 ? [[ROUND_OFF, diff, 0], [ctrl, 0, diff]] : [[ctrl, -diff, 0], [ROUND_OFF, 0, -diff]]);
      }
    }
    // A customer return pays back what was paid for the goods, less the return fee.
    if (ret.kind === 'customer' && (ret.storeCredit?.length || ret.cashRefund)) {
      const entitled = r2(ret.goodsReturned - (ret.returnFee ?? 0));
      const got = r2(issued + (ret.cashRefund?.amount ?? 0));
      const extra = r2(got - entitled);
      const ok = extra > 0.01 ? approvedExtra(extra) : undefined;
      if (ok) {
        bookGoodwill(ret.storeCredit?.[ret.storeCredit.length - 1]?.date ?? ret.date, tag, extra, ok);
      } else if (Math.abs(got - entitled) > 0.01) {
        exceptions.push({ type: 'store_credit_differs', amount: r2(got - entitled),
          reason: `${got.toFixed(2)} was credited or refunded but the customer is entitled to ${entitled.toFixed(2)} (goods ${ret.goodsReturned.toFixed(2)} less fee ${(ret.returnFee ?? 0).toFixed(2)})` });
      }
    }
  }

  // Does the order net to zero?
  const myntraLines = (f.myntraSettlements ?? []).flatMap(m => m.lines);
  const myntraPaid = myntraLines.some(l => l.dir === 'forward'), myntraTookBack = myntraLines.some(l => l.dir === 'reverse');
  const net = r2(entries.filter(e => e.account === ctrl).reduce((s, e) => s + e.debit - e.credit, 0));
  if (Math.abs(net) > 0.01 && !exceptions.length) {
    const waiting = (f.returns ?? []).filter(r => r.pending);
    if (waiting.length) {
      const days = Math.max(0, ...waiting.map(r => r.refundedOn && opts.today ? Math.round((Date.parse(opts.today) - Date.parse(r.refundedOn)) / 86_400_000) : 0));
      exceptions.push({ type: 'awaiting_return', amount: net,
        reason: `waiting for the returned parcel${days >= 1 ? ` (customer refunded ${days} day${days === 1 ? '' : 's'} ago)` : ''}; credit notes are issued once it is back` });
    } else if (net < 0 && f.channel === 'myntra' && myntraPaid && !myntraTookBack) {
      // The parcel is back and the credit note issued, but Myntra paid for the sale and has not taken that money back yet (it does so in a later payout).
      exceptions.push({ type: 'awaiting_clawback', amount: net, reason: `the returned parcel is back and the credit note issued, but Myntra paid for this sale and has not taken ${Math.abs(net).toFixed(2)} back yet` });
    } else if (net < 0 && (f.returns ?? []).some(r => r.kind === 'rto')) {
      // The parcel came back and the sale is reversed, but nothing was given back to the customer.
      exceptions.push({ type: 'refund_due', amount: net, reason: `the parcel was returned to origin and the sale reversed, but the customer's payment of ${Math.abs(net).toFixed(2)} has not been refunded or credited` });
    } else if (net > 0 && f.rtoOnTheWay && !(f.returns ?? []).length && !f.delivered) {
      // Never delivered and on its way back: nothing will be collected. It ends as a return to origin.
      const days = f.rtoOnTheWay.since && opts.today ? Math.max(0, Math.round((Date.parse(opts.today) - Date.parse(f.rtoOnTheWay.since)) / 86_400_000)) : 0;
      exceptions.push({ type: 'rto_on_the_way', amount: net,
        reason: `returning to origin (${f.rtoOnTheWay.state === 'initiated' ? 'RTO initiated' : 'RTO in transit'}${f.rtoOnTheWay.since ? ` ${days} day${days === 1 ? '' : 's'} ago` : ''}); the sale is reversed when the parcel is back` });
    } else if (net > 0 && f.channel === 'myntra' && myntraTookBack) {
      // Myntra paid for the sale and took the money back for a return; the credit note comes when the parcel is back.
      exceptions.push({ type: 'awaiting_return', amount: net, reason: `Myntra took this money back for a return; the credit note is issued once the returned parcel is back` });
    } else if (net > 0 && market) {
      // A marketplace pays later (Myntra about 15 days after delivery, Nykaa monthly), net of its fees, TCS and
      // TDS: until that settlement is matched the sale is owed.
      exceptions.push({ type: 'awaiting_settlement', amount: net, reason: `${market.label} ${rates ? `owes ${net.toFixed(2)} for this sale after TCS and TDS` : `collected ${net.toFixed(2)} for this sale`} and has not paid us yet${market.pays ? ` (${market.pays})` : ''}` });
    } else if (net > 0 && f.codFee > 0 && !(f.returns ?? []).length && !f.delivered) {
      const days = opts.today ? Math.max(0, Math.round((Date.parse(opts.today) - Date.parse(f.invoiceDate ?? f.saleDate)) / 86_400_000)) : 0;   // counted from the invoice (dispatch), not the order
      exceptions.push({ type: 'in_transit', amount: net, reason: `COD parcel not delivered yet, invoiced ${days} day${days === 1 ? '' : 's'} ago${days > 15 ? ' (long overdue: check with the courier)' : ''}` });
    } else {
      exceptions.push({ type: 'unexplained_residual', amount: net, reason: `the order is ${net > 0 ? 'owed' : 'over-settled'} by ${Math.abs(net).toFixed(2)}: a payment, return or credit is missing` });
    }
  }
  // The courier's money: what it collected must reach the bank, in full, within a few days.
  const codOpen = r2(entries.filter(e => e.account === COD_RECEIVABLE).reduce((a, e) => a + e.debit - e.credit, 0));
  if (f.delivered && f.remitted && Math.abs(f.remitted.amount - f.delivered.amount) > 0.01) {
    exceptions.push({ type: 'remittance_differs', amount: r2(f.remitted.amount - f.delivered.amount),
      reason: `Velocity paid ${f.remitted.amount.toFixed(2)} (UTR ${f.remitted.utr}) for COD of ${f.delivered.amount.toFixed(2)}` });
  } else if (f.delivered && !f.delivered.estimated && !f.remitted && opts.today) {
    const days = Math.round((Date.parse(opts.today) - Date.parse(f.delivered.date)) / 86_400_000);
    if (days > REMITTANCE_OVERDUE_DAYS) {
      exceptions.push({ type: 'remittance_overdue', amount: codOpen,
        reason: `delivered ${days} days ago and Velocity has not paid the ${codOpen.toFixed(2)} COD yet` });
    }
  }
  // The gateway's money: what it took must be paid out, in full. Only checked when its payouts were looked up for this order.
  const openOf = (account: string) => r2(entries.filter(e => e.account === account).reduce((a, e) => a + e.debit - e.credit, 0));
  const gatewayOpen = r2(openOf(GATEWAY) + openOf(RAZORPAY));
  if (f.gatewayPayouts) {
    const open = openOf(GATEWAY);
    const lastPaid = (f.payments ?? []).filter(p => gatewayLedger(p.gateway) === GATEWAY).map(p => p.date).sort().pop();
    const cov = opts.gatewayCoverage;
    const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
    if (Math.abs(open) > 0.01) {
      if (f.gatewayPayouts.length) {
        exceptions.push({ type: 'payout_differs', amount: open,
          reason: `GoKwik paid out ${r2(sumOf(f.gatewayPayouts.map(g => ({ amount: g.gross })))).toFixed(2)} but took ${r2(sumOf((f.payments ?? []).filter(p => gatewayLedger(p.gateway) === GATEWAY))).toFixed(2)} for this order` });
      } else if (lastPaid && cov && lastPaid < cov.from) {
        // Paid before the earliest GoKwik report we hold: nothing can be said, so nothing is flagged.
      } else if (lastPaid && cov && addDays(lastPaid, PAYOUT_MAX_DAYS) <= cov.to) {
        exceptions.push({ type: 'payout_missing', amount: open,
          reason: `paid on ${lastPaid}, but GoKwik's reports (up to ${cov.to}) do not list this payment: it should have been paid out within ${PAYOUT_MAX_DAYS} days` });
      } else {
        exceptions.push({ type: 'awaiting_payout', amount: open,
          reason: `paid on ${lastPaid ?? 'an unknown date'}; GoKwik has not paid it out yet, or its report${cov ? ` (uploaded up to ${cov.to})` : ''} does not cover it yet` });
      }
    }
    const rz = openOf(RAZORPAY);
    if (Math.abs(rz) > 0.01) exceptions.push({ type: 'awaiting_payout', amount: rz, reason: 'paid through Razorpay; its payout is not matched yet' });
  }
  // Reality check against Shopify. Whatever the rules above did, money Shopify says it gave back to the customer must
  // be visible in the ledger (store credit issued, or a cash refund). Only that direction is checked: a goodwill credit
  // a person approved legitimately puts more into the ledger than Shopify refunded.
  if (f.cancelled) {
    const c = f.cancelled;
    exceptions.push({
      type: 'cancelled_after_payment', amount: r2(c.paid - c.refunded),
      reason: `cancelled before dispatch, so never a sale, but the customer had paid ${c.paid.toFixed(2)} (${c.via.join(', ')}) and ${c.refunded.toFixed(2)} was refunded: this money is not booked automatically, check the refund and the payout`,
    });
  } else if (f.refundedOut) {
    const booked = r2((f.returns ?? []).reduce((s, r) => s + sumOf(r.storeCredit) + (r.cashRefund?.amount ?? 0), 0));
    const gap = r2(f.refundedOut - booked);
    if (gap > 1.005) {
      exceptions.push({
        type: 'refund_not_booked', amount: gap,
        reason: `Shopify refunded ${f.refundedOut.toFixed(2)} to the customer but the ledger shows only ${booked.toFixed(2)} going back (store credit or cash): ${gap.toFixed(2)} is not accounted for`,
      });
    }
  }
  if (opts.requireState && !f.state) exceptions.unshift({ type: 'no_state', amount: 0, reason: 'the state the goods go to is not on the order (Shopify shipping address or Unicommerce address): every voucher needs it, so this order cannot go to Tally' });
  const exportable = entries.filter(e => e.date >= opts.cutoff);
  const opening = r2(entries.filter(e => e.date < opts.cutoff && e.account === ctrl).reduce((s, e) => s + e.debit - e.credit, 0));
  const balanced = Math.abs(net) <= 0.01 && !exceptions.length;
  const status = balanced ? 'complete' : exceptions.every(e => OPEN_STAGES.has(e.type)) ? 'open' : 'attention';
  return { entries, exportable, balancing, exceptions, net, opening, balanced, codOpen, gatewayOpen, status };
}
