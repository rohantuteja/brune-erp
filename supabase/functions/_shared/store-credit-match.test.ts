import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, matchStoreCredit } from './store-credit-match.ts';

const row = (day: string, customerId: string, amount: number, orderId: string | null = null, source = 'A Person') => ({ day, customerId, amount, orderId, source });
const line = (date: string, orderName: string, orderId: string, credit: number, debit = 0, memo = 'x') => ({ date, orderName, orderId, credit, debit, memo });
const order = (name: string, total: number, extra = {}) => ({ name, day: '2026-10-05', total, qty: 1, returned: false, sold: true, reversed: false, ...extra });

test('a hand credit is left over, netted per customer with what the ledger already has', () => {
  const r = matchStoreCredit([row('2026-10-09', 'a', 1435, '1'), row('2026-10-09', 'a', 1535), row('2026-10-09', 'a', -1435)], [line('2026-10-09', '37340', '1', 1435)]);
  assert.deepEqual([r.customers[0].net, r.customers[0].orders, r.ledgerOnly.length], [100, ['37340'], 0]);
});

test('checkout use matches by date; used and given back cancels out; a split credit matches', () => {
  const r = matchStoreCredit(
    [row('2026-10-05', 'b', -999), row('2026-10-06', 'c', -1699), row('2026-10-06', 'c', 1699), row('2026-10-04', 'e', 1500)],
    [line('2026-10-05', '1001', '7', 0, 999), line('2026-10-04', '1003', '9', 846.59), line('2026-10-04', '1003', '9', 653.41)]);
  assert.deepEqual([r.customers.length, r.ledgerOnly.length], [0, 0]);
});

test('a decided credit drops off, and its own ledger entry is not matched against the report', () => {
  const r = matchStoreCredit([row('2026-10-14', 'd', 150)], [line('2026-10-14', '1002', '8', 150, 0, 'store credit given by hand, decided by x')], [{ customer_id: 'd', amount: 150 }]);
  assert.deepEqual([r.customers.length, r.ledgerOnly.length], [0, 0]);
});

const group = (net: number, orders: string[] = [], source = 'A Person') => ({ customerId: 'z', net, orders, date: '2026-10-20', rows: [row('2026-10-20', 'z', net, null, source)] });
const start = '2026-10-01';

test('the rules', () => {
  assert.equal(decide(group(-1259.1), [], start).kind, 'ignored');
  assert.deepEqual([decide(group(1449), [order('1', 1548, { returned: true, qty: 2 })], start).kind, decide(group(1449), [order('1', 1548, { returned: true, qty: 2 })], start).qty], ['credit_note', 2]);
  assert.equal(decide(group(1630), [order('33237', 1530, { day: '2026-05-01', sold: false }), order('38009', 1630)], start).kind, 'ignored');
  assert.deepEqual([decide(group(100, ['37340']), [order('37340', 1435, { reversed: true })], start).kind], ['goodwill']);
  assert.equal(decide(group(1549), [order('1', 1549)], start).kind, 'credit_note');   // the owner's ruling: the order's amount given back = not a sale
  assert.equal(decide(group(1500, [], 'Return Prime: Order Return'), [], start).kind, 'review');
});

test('a returned order refunded with more on top: credit note for the order, goodwill for the rest', () => {
  const d = decide(group(1749), [order('1', 1549, { returned: true })], start);
  assert.deepEqual([d.kind, d.extra], ['credit_note', 200]);
});

test('store credit for an order with no return recorded is still a credit note; the order it then bought is not it', () => {
  const d = decide(group(1599), [order('1', 1549), order('2', 1599, { day: group(1599).date })], start);
  assert.deepEqual([d.kind, d.order, d.extra], ['credit_note', '1', 50]);
});
