import test from 'node:test';
import assert from 'node:assert/strict';
import { unprovenEasebuzz, unbookedSettlements } from './gokwikProof.js';

const credit = (kind, utr, amount) => ({ kind, remarks: `NEFT-${utr}-EASEBUZZ PRIVATE LIMITED`, credit: amount, txn_date: '2026-11-17' });
const paid = (utr, c, deduction = 0) => ({ utr, credit: c, deduction });

test('a credit filed by hand is accounted for when the report has its bank reference for the same amount', () => {
  assert.deepEqual(unprovenEasebuzz([credit('manual', 'HDFCH01', 300)], [paid('HDFCH01', 100), paid('HDFCH01', 200)]), []);
});

test('what GoKwik kept is taken off before comparing with the bank', () => {
  assert.deepEqual(unprovenEasebuzz([credit('manual', 'HDFCH02', 4082.18)], [paid('HDFCH02', 6342.68, 2260.5)]), []);
});

test('a different amount, or a reference the report does not have, stays unaccounted; a matched payout is never questioned', () => {
  const lines = [credit('manual', 'HDFCH03', 90), credit('manual', 'HDFCH04', 50), credit('gokwik_payout', 'HDFCH05', 10)];
  assert.deepEqual(unprovenEasebuzz(lines, [paid('HDFCH03', 100)]).map(l => l.credit), [90, 50]);
});

test('a settled payment on an order still waiting for the gateway, with no payout entry, is not booked; booked or otherwise-held orders are not counted', () => {
  const payments = [{ order_name: '101', utr: 'UTR1', credit: 100 }, { order_name: '102', utr: 'UTR1', credit: 200 }, { order_name: '103', utr: 'UTR2', credit: 300 }];
  const entries = [{ voucher: 'payout', order_name: '#102', doc: 'UTR1' }];
  assert.deepEqual(unbookedSettlements({ payments, entries, waiting: ['#101', '#102'] }), { count: 1, amount: 100 });
  assert.deepEqual(unbookedSettlements({ payments, entries, waiting: [] }), { count: 0, amount: 0 });
});
