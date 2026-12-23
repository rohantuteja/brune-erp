import test from 'node:test';
import assert from 'node:assert/strict';
import { wholesaleInvoice, wholesaleLines, manualVouchers, wholesaleRefs } from './manualEntries.js';
import { buildTallyFile, entriesOf } from './tallyJson.js';

// A made-up wholesale buyer and invoice.
const inv = wholesaleInvoice({ party: 'Buyer Traders', gstin: '09abcde1234f1z5', qty: 100, rate: 2000 });
const row = { id: 7, kind: 'wholesale_sale', entry_date: '2026-11-21', number: 'W/1', narration: '', lines: wholesaleLines(inv), invoice: inv, in_tally: false, voided_at: null };
const month = { from: '2026-11-01', next: '2026-12-01' };

test('a wholesale invoice: state tax split for a buyer of the same state, integrated tax for another', () => {
  assert.deepEqual([inv.taxable, inv.cgst, inv.sgst, inv.igst, inv.total], [200000, 18000, 18000, 0, 236000]);
  const out = wholesaleInvoice({ party: 'X', gstin: '07ABCDE1234F1Z5', qty: 10, rate: 100 });
  assert.deepEqual([out.cgst, out.sgst, out.igst, out.total], [0, 0, 180, 1180]);
  assert.deepEqual(wholesaleLines(out).map(l => l.account), ['X', 'GST SALES', 'IGST OUTPUT UP']);
});

test('own entries of the month become vouchers; a removed one and another month\'s do not', () => {
  const rows = [row, { ...row, id: 8, voided_at: '2026-11-22' }, { ...row, id: 9, entry_date: '2026-12-02' },
    { id: 10, kind: 'journal', entry_date: '2026-11-30', number: 'ERP/MJ/2627/0010', narration: 'Interest accrued', lines: [{ account: 'A', debit: 5, credit: 0 }, { account: 'B', debit: 0, credit: 5 }], in_tally: true }];
  const v = manualVouchers(rows, month);
  assert.deepEqual(v.map(x => [x.id, x.type, x.balanced, x.inTally]), [['manual|7', 'wholesale', true, false], ['manual|10', 'journal', true, true]]);
});

test('the Tally file carries a wholesale invoice as an item invoice, and leaves out what is in Tally already', () => {
  const [sale] = manualVouchers([row], month);
  const journal = { ...manualVouchers([{ id: 10, kind: 'journal', entry_date: '2026-11-30', number: 'J1', narration: 'x', lines: [{ account: 'A', debit: 5, credit: 0 }, { account: 'B', debit: 0, credit: 5 }], in_tally: true }], month)[0] };
  const file = buildTallyFile({ vouchers: [], orders: [], books: [sale, journal] });
  const text = JSON.stringify(file);
  assert.ok(text.includes('SALES UP') && text.includes('W/1'));
  assert.ok(!text.includes('"J1"'));
});

test('receipts from a buyer settle its invoices oldest first; the rest is an advance, and a later month\'s invoice is not used', () => {
  const rows = [row, { ...row, id: 11, entry_date: '2026-12-10', number: 'W/2', invoice: { ...inv, total: 1000 } }];
  const rc = (lineId, date, amount) => ({ lineId, party: 'Buyer Traders', date, amount, number: `R${lineId}` });
  const m = wholesaleRefs(rows, [rc(1, '2026-11-21', 100000), rc(2, '2026-11-30', 150000), rc(3, '2026-12-11', 500)]);
  assert.deepEqual(m.get(1), [{ name: 'W/1', kind: 'Agst Ref', amount: 100000 }]);
  assert.deepEqual(m.get(2), [{ name: 'W/1', kind: 'Agst Ref', amount: 136000 }, { name: 'R2', kind: 'Advance', amount: 14000 }]);
  assert.deepEqual(m.get(3), [{ name: 'W/2', kind: 'Agst Ref', amount: 500 }]);
});
