import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feeInvoiceVouchers } from './feeInvoices.js';
import { buildTallyFile } from './tallyJson.js';

const vendors = [
  { id: 3, name: 'Easebuzz', gstin: '27AAVCS2699M1Z5', booking: 'tie_out', expense_ledger: 'Payment Gateway Expenses', tally_ledger_name: 'Easebuzz Private Limited', state_code: '27' },
  { id: 29, name: 'MYNTRA DESIGNS PVT LTD.', gstin: '29AAECM9636P1ZJ', booking: 'expense', expense_ledger: 'Commission-Myntra', tally_ledger_name: 'Myntra Designs Private Limited Banglore' },
];
const bills = [
  { id: 1, vendor_id: 3, status: 'accepted', invoice_no: 'EB/1', invoice_date: '2026-11-30', subtotal: 100, tax: 18, total: 118, tax_type: 'IGST' },
  { id: 2, vendor_id: 29, status: 'accepted', invoice_no: 'ADS/1', invoice_date: '2026-11-02', subtotal: 1000, tax: 180, total: 1180 },
];
const doc = (no, taxable, extra = {}) => ({ kind: 'invoice', supplier: 'MYNTRA DESIGNS PRIVATE LIMITED,', ctin: '29AAECM9636P1ZJ', no, date: '2026-11-28', taxable, igst: Math.round(taxable * 18) / 100, value: Math.round(taxable * 118) / 100, ...extra });
const twoB = [{ month: '2026-11', docs: [doc('ADS/1', 1000), doc('FEE/1', 500), doc('COM/1', 50)] }];
const payout = (docNo, control, gst) => [
  { voucher: 'payout', doc: docNo, account: control, debit: 0, credit: 1 },
  { voucher: 'payout', doc: docNo, account: 'IGST Input  UP', debit: gst, credit: 0 },
];
const entries = [...payout('u1', 'Easebuzz Private Limited', 18), ...payout('u2', 'Myntra receivable (order control)', 99), { voucher: 'settlement', doc: 'u3', account: 'Myntra Commission', debit: 50, credit: 0 }];

test('each fee invoice is entered and reversed, and no ledger balance moves', () => {
  const { vouchers, notes } = feeInvoiceVouchers({ month: '2026-11', bills, vendors, twoB, entries });
  assert.deepEqual(notes, []);
  assert.deepEqual(vouchers.filter(v => v.type === 'purchase').map(v => v.number).sort(), ['COM/1', 'EB/1', 'FEE/1']);
  assert.equal(vouchers.length, 6);
  const net = new Map();
  for (const v of vouchers) { assert.ok(v.balanced); for (const l of v.lines) net.set(l.account, (net.get(l.account) || 0) + Math.round(l.debit * 100) - Math.round(l.credit * 100)); }
  for (const [account, value] of net) assert.equal(value, 0, account);
  assert.equal(vouchers.find(v => v.number === 'COM/1').expense, 'Myntra Commission');
  const file = buildTallyFile({ vouchers: [], orders: new Map(), books: vouchers });
  assert.ok(file.checks.every(c => c.ok), JSON.stringify(file.checks.filter(c => !c.ok)));
});

test('invoices with more GST than the payouts booked are left out, with a note', () => {
  const { vouchers, notes } = feeInvoiceVouchers({ month: '2026-11', bills, vendors, twoB: [{ month: '2026-11', docs: [doc('BIG/1', 25000)] }], entries });
  assert.equal(vouchers.filter(v => v.vendorId === 29).length, 0);
  assert.match(notes[0], /BIG\/1/);
});
