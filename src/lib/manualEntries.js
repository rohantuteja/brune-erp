// The owner's own entries (Accounting page): journals, and wholesale sale invoices. They join the month's Tally file and its month-end
// totals like any other voucher; one already entered in Tally (the accountant makes the wholesale invoices there) is counted but not written.
// Pure functions, tested without a database.
import { stateOfGstin } from './gstStates.js';

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const WHOLESALE = {
  sales: 'GST SALES', cgst: 'CGST Output UP', sgst: 'SGST Output UP', igst: 'IGST OUTPUT UP',
  item: 'Ladies Dress Fancy', hsn: '62044220', gstRate: 18, unit: 'Pcs', ourStateCode: '09',
};

/** Quantity, rate and the buyer's GSTIN → the invoice's amounts: a buyer of another state pays integrated tax. */
export function wholesaleInvoice({ party, gstin = '', item = WHOLESALE.item, hsn = WHOLESALE.hsn, qty, rate, gstRate = WHOLESALE.gstRate }) {
  const g = String(gstin).trim().toUpperCase();
  const taxable = r2(Number(qty) * Number(rate)), tax = r2(taxable * Number(gstRate) / 100);
  const interstate = !!g && g.slice(0, 2) !== WHOLESALE.ourStateCode;
  const cgst = interstate ? 0 : r2(tax / 2), sgst = interstate ? 0 : r2(tax - cgst), igst = interstate ? tax : 0;
  return { party, gstin: g, item, hsn, qty: Number(qty), rate: Number(rate), gstRate: Number(gstRate), taxable, cgst, sgst, igst, total: r2(taxable + tax) };
}

export function wholesaleLines(i) {
  return [
    { account: i.party, debit: i.total, credit: 0 },
    { account: WHOLESALE.sales, debit: 0, credit: i.taxable },
    ...[[WHOLESALE.cgst, i.cgst], [WHOLESALE.sgst, i.sgst], [WHOLESALE.igst, i.igst]].filter(([, v]) => v > 0).map(([account, v]) => ({ account, debit: 0, credit: v })),
  ];
}

/** manual_entries rows → vouchers of the month { from, next }. */
export function manualVouchers(rows, { from, next }) {
  return (rows || []).filter(r => !r.voided_at && String(r.entry_date).slice(0, 10) >= from && String(r.entry_date).slice(0, 10) < next).map(r => {
    const sale = r.kind === 'wholesale_sale';
    const lines = (r.lines || []).map(l => ({ account: l.account, debit: r2(l.debit), credit: r2(l.credit) }));
    const debit = r2(lines.reduce((s, l) => s + l.debit, 0)), credit = r2(lines.reduce((s, l) => s + l.credit, 0));
    const invoice = sale ? { ...r.invoice, state: stateOfGstin(r.invoice?.gstin) || 'Uttar Pradesh' } : null;
    return {
      id: `manual|${r.id}`, entryId: r.id, type: sale ? 'wholesale' : 'journal', source: sale ? 'wholesale invoice' : 'your journal', date: String(r.entry_date).slice(0, 10),
      number: r.number, memo: r.narration || (sale ? `Wholesale invoice ${r.number} to ${invoice.party}` : 'Journal'), party: invoice?.party ?? null, invoice, billRefs: [],
      lines, debit, credit, balanced: Math.abs(debit - credit) < 0.005, inTally: !!r.in_tally,
    };
  });
}

/** The month's wholesale sale invoices ('YYYY-MM'): B2B sales, which the order ledger does not hold. A missing table reads as none. */
export async function fetchWholesale(supabase, { from, next }) {
  const r = await supabase.from('manual_entries').select('number, entry_date, invoice').eq('kind', 'wholesale_sale').is('voided_at', null).gte('entry_date', from).lt('entry_date', next).order('entry_date');
  if (r.error) {
    if (r.error.code === '42P01' || r.error.code === 'PGRST205' || /does not exist|schema cache|Could not find the table/i.test(r.error.message || '')) return [];
    throw new Error(r.error.message);
  }
  return (r.data || []).map(x => ({ ...x.invoice, number: x.number, date: String(x.entry_date).slice(0, 10) }));
}

/**
 * Which invoice each receipt from a wholesale buyer pays, oldest invoice first; what no invoice explains yet is an advance.
 *   invoices  manual_entries rows of kind wholesale_sale (every month)
 *   receipts  [{ lineId, party, date, amount, number }] every receipt from the start of the books, oldest first or not
 * @returns Map lineId → bill references of that receipt
 */
export function wholesaleRefs(invoices, receipts) {
  const out = new Map();
  const open = new Map();                                             // party → [{ name, left }]
  for (const r of [...(invoices || [])].filter(r => r.kind === 'wholesale_sale' && !r.voided_at).sort((a, b) => String(a.entry_date).localeCompare(String(b.entry_date)) || a.id - b.id)) {
    const p = r.invoice?.party;
    (open.get(p) ?? open.set(p, []).get(p)).push({ name: r.number, left: r2(r.invoice?.total), month: String(r.entry_date).slice(0, 7) });
  }
  for (const rc of [...(receipts || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.lineId - b.lineId)) {
    if (!open.has(rc.party)) continue;
    let left = r2(rc.amount); const refs = [];
    for (const bill of open.get(rc.party)) {
      // An invoice of a later month is not in Tally yet when this receipt's file is imported: the money stays an advance.
      if (left <= 0.004 || bill.left <= 0.004 || bill.month > String(rc.date).slice(0, 7)) continue;
      const use = r2(Math.min(left, bill.left));
      refs.push({ name: bill.name, kind: 'Agst Ref', amount: use }); bill.left = r2(bill.left - use); left = r2(left - use);
    }
    if (left > 0.004) refs.push({ name: rc.number, kind: 'Advance', amount: left });
    out.set(rc.lineId, refs);
  }
  return out;
}
