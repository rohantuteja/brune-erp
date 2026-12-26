// A gateway or marketplace that keeps its fee out of a payout still sends a GST invoice for it (Easebuzz monthly, Myntra's fee invoices). The payout
// receipts already book the fee and its GST, so the books are right, but no Tally entry carries the invoice number and matching GSTR-2B invoice by invoice
// shows it as missing. So each such invoice goes into the file under its own number, followed by a journal that takes the same amounts back out:
// no ledger balance moves (owner, 26 Dec 2026: the order ledger and the payout receipts stay as they are). Pure functions of the rows.
import { purchaseVoucher, BOOKS } from './tallyBooks.js';
import { normInvoice } from './gstr2b.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const CAP_SLACK = 5;                                    // paise-level splits differ between a report and its invoice

// Whose payouts carry the fee: the ledger that payout's voucher also posts to, and the suppliers' names as GSTR-2B prints them.
export const FEE_PAYERS = [
  { name: 'Easebuzz', control: 'Easebuzz Private Limited', supplier: /easebuzz/i },
  { name: 'Myntra', control: 'Myntra receivable (order control)', supplier: /myntra/i },
  { name: 'Nykaa', control: 'Nykaa receivable (order control)', supplier: /nykaa|fsn e-?commerce/i },
];
const INPUT = new Set([BOOKS.igst, BOOKS.cgst, BOOKS.sgst]);

/** The input GST the month's payouts booked, per payer (net of what a payout gave back). */
export function gstBookedOnPayouts(entries) {
  const byDoc = new Map();
  for (const e of entries || []) {
    if (!['payout', 'settlement'].includes(e.voucher)) continue;
    const key = `${e.voucher}|${e.doc}`;
    (byDoc.get(key) ?? byDoc.set(key, []).get(key)).push(e);
  }
  const out = new Map(FEE_PAYERS.map(p => [p.name, 0]));
  for (const rows of byDoc.values()) {
    const payer = FEE_PAYERS.find(p => rows.some(r => r.account === p.control));
    if (!payer) continue;
    for (const r of rows) if (INPUT.has(r.account)) out.set(payer.name, r2(out.get(payer.name) + Number(r.debit || 0) - Number(r.credit || 0)));
  }
  return out;
}

/**
 * The fee invoices of the month: the bills of a tie-out supplier (never booked from the Bills page), and the GSTR-2B invoices of a payer that have no bill
 * (a bill uploaded for one is booked as a bill, not here). A payer whose invoices carry more GST than its payouts booked gets nothing and a note:
 * one of them was not paid out of a payout, so it needs its bill.
 */
export function feeInvoiceVouchers({ month, bills, vendors, twoB, entries }) {
  const vouchers = [], notes = [];
  const vendorByGstin = new Map((vendors || []).filter(v => v.gstin).map(v => [v.gstin.toUpperCase(), v]));
  const vendorById = new Map((vendors || []).map(v => [v.id, v]));
  const billed = new Set((bills || []).filter(b => b.status === 'accepted' && vendorById.get(b.vendor_id)?.booking !== 'tie_out').map(b => normInvoice(b.invoice_no)));
  const found = new Map();                                                  // supplier GSTIN|number → the invoice
  const docs = (twoB || []).filter(f => f.month === month).flatMap(f => f.docs || []);
  for (const d of docs) {
    if (d.kind && d.kind !== 'invoice') continue;
    const payer = FEE_PAYERS.find(p => p.supplier.test(d.supplier || ''));
    if (!payer || billed.has(normInvoice(d.no))) continue;
    const ctin = String(d.ctin || '').toUpperCase();
    found.set(`${ctin}|${normInvoice(d.no)}`, { payer, vendor: vendorByGstin.get(ctin), ctin, no: d.no, date: String(d.date).slice(0, 10), taxable: r2(d.taxable), igst: r2(d.igst), cgst: r2(d.cgst), sgst: r2(d.sgst), total: r2(d.value) });
  }
  for (const b of bills || []) {
    const v = vendorById.get(b.vendor_id);
    if (b.status !== 'accepted' || v?.booking !== 'tie_out' || String(b.invoice_date).slice(0, 7) !== month) continue;
    const payer = FEE_PAYERS.find(p => p.supplier.test(v.name || ''));
    if (!payer) continue;
    const ctin = String(b.supplier_gstin || v.gstin || '').toUpperCase(), tax = r2(b.tax), split = /CGST/i.test(b.tax_type || '') && !/IGST/i.test(b.tax_type || '');
    found.set(`${ctin}|${normInvoice(b.invoice_no)}`, { payer, vendor: v, ctin, no: b.invoice_no, date: String(b.invoice_date).slice(0, 10), taxable: r2(b.subtotal), igst: split ? 0 : tax, cgst: split ? r2(tax / 2) : 0, sgst: split ? r2(tax - r2(tax / 2)) : 0, total: r2(b.total) });
  }

  const booked = gstBookedOnPayouts(entries);
  const commission = r2((entries || []).filter(e => e.account === 'Myntra Commission').reduce((s, e) => s + Number(e.debit || 0) - Number(e.credit || 0), 0));
  for (const payer of FEE_PAYERS) {
    const list = [...found.values()].filter(x => x.payer === payer).sort((a, b) => a.date.localeCompare(b.date) || String(a.no).localeCompare(String(b.no)));
    if (!list.length) continue;
    const gst = r2(list.reduce((s, x) => s + x.igst + x.cgst + x.sgst, 0));
    if (gst > r2(booked.get(payer.name) + CAP_SLACK)) {
      notes.push(`${payer.name}: invoices ${list.map(x => x.no).join(', ')} carry GST of ${gst}, more than the ${booked.get(payer.name)} booked from its payouts. They are not added to the file: upload the bill of any invoice paid separately.`);
      continue;
    }
    for (const x of list) {
      if (!x.vendor?.tally_ledger_name) { notes.push(`${payer.name} invoice ${x.no}: no supplier with GSTIN ${x.ctin} and a Tally ledger, so it is not in the file.`); continue; }
      // The expense ledger only has to be the same on both entries, since they cancel.
      const expense = payer.name === 'Myntra' ? (commission && Math.abs(x.taxable - commission) <= 1 ? 'Myntra Commission' : 'Myntra Return Fees') : (x.vendor.expense_ledger || 'Payment Gateway Expenses');
      const bill = { id: `fee-${x.ctin}-${normInvoice(x.no)}`, invoice_no: x.no, invoice_date: x.date, subtotal: x.taxable, tax: r2(x.igst + x.cgst + x.sgst), total: x.total, tax_type: x.cgst ? 'CGST_SGST' : 'IGST', tax_rate: 18, supplier_gstin: x.ctin, expense_ledger: expense, kind: 'service' };
      const { voucher, problem } = purchaseVoucher({ bill, vendor: { ...x.vendor, booking: 'expense' }, tds: 0, net: x.total });
      if (problem) { notes.push(problem); continue; }
      voucher.billRefs = [{ name: x.no, kind: 'New Ref', amount: x.total }];
      voucher.memo = `${payer.name} invoice ${x.no}: fee already kept out of its payouts, entered for GSTR-2B matching and reversed by the journal that follows`;
      const party = x.vendor.tally_ledger_name;
      vouchers.push(voucher, {
        id: `feeback|${bill.id}`, type: 'journal', source: 'fee invoice reversal', date: x.date, number: `ERP/FR/${x.no}`.slice(-32),
        memo: `Reverses ${payer.name} invoice ${x.no}: the payout receipts already booked this fee and its GST`, billRefs: [],
        lines: voucher.lines.map(l => ({ account: l.account, debit: l.credit, credit: l.debit, ...(l.account === party ? { refs: [{ name: x.no, kind: 'Agst Ref', amount: x.total }] } : {}) })),
        debit: voucher.credit, credit: voucher.debit, balanced: voucher.balanced,
      });
    }
  }
  return { vouchers, notes };
}
