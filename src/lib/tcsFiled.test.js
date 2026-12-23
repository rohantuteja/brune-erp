import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tcsBooked, tcsLedgerOf, tcsVoucher, TCS_CONTROL } from './tcsFiled.js';

const entry = (account, debit, credit) => ({ account, debit, credit });

test('the TCS ledger is named for the financial year of the month', () => {
  assert.equal(tcsLedgerOf('2026-11'), 'Tax Collected at source 26-27');
  assert.equal(tcsLedgerOf('2027-03'), 'Tax Collected at source 26-27');
  assert.equal(tcsLedgerOf('2027-04'), 'Tax Collected at source 27-28');
});

test('what the payouts booked is netted, and other accounts are ignored', () => {
  const entries = [entry('Tax Collected at source 26-27', 260.40, 0), entry('Tax Collected at source 26-27', 0, 10.40), entry('Tax Deducted at source 26-27', 36, 0)];
  assert.equal(tcsBooked(entries), 250);
});

test('one journal brings the month to the filed figure', () => {
  const v = tcsVoucher({ month: '2026-11', next: '2026-12-01', filed: 1000, booked: 250 });
  assert.equal(v.date, '2026-11-30');
  assert.equal(v.number, 'ERP/TC/2627/11');
  assert.deepEqual(v.lines, [{ account: 'Tax Collected at source 26-27', debit: 750, credit: 0 }, { account: TCS_CONTROL, debit: 0, credit: 750 }]);
  assert.ok(v.balanced);
});

test('payouts that booked more than was filed are taken back', () => {
  const v = tcsVoucher({ month: '2026-12', next: '2027-01-01', filed: 100, booked: 130 });
  assert.equal(v.date, '2026-12-31');
  assert.deepEqual(v.lines, [{ account: TCS_CONTROL, debit: 30, credit: 0 }, { account: 'Tax Collected at source 26-27', debit: 0, credit: 30 }]);
});

test('no figure entered, or nothing to adjust: no journal', () => {
  assert.equal(tcsVoucher({ month: '2026-11', next: '2026-12-01', filed: null, booked: 10 }), null);
  assert.equal(tcsVoucher({ month: '2026-11', next: '2026-12-01', filed: 10, booked: 10 }), null);
});
