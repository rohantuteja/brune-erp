// Run: node --test supabase/functions/_shared/ledger-queue.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHANGED_MARGIN_MS, DEFAULT_OPEN_REREAD_HOURS, MAX_RESUMES, mustRead, parseRereadHours, planReads, resumeDecision, type StoredOrder } from './ledger-queue.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-02T12:00:00Z');
const ago = (h: number) => NOW - h * HOUR;
const REREAD = 12 * HOUR;

const shopify = (orderId: number, status: string, computedAt: number): StoredOrder => ({ orderId, channel: 'shopify', channelRef: null, status, computedAt });
const myntra = (code: string, status: string, computedAt: number): StoredOrder => ({ orderId: null, channel: 'myntra', channelRef: code, status, computedAt });
const plan = (over: Partial<Parameters<typeof planReads>[0]>) =>
  planReads({ now: NOW, rereadMs: REREAD, listedShopify: [], listedMarket: [], stored: [], ...over });

test('the setting: hours become milliseconds, 0 turns the limit off, nonsense is the default', () => {
  assert.equal(parseRereadHours('12'), 12 * HOUR);
  assert.equal(parseRereadHours(6), 6 * HOUR);
  assert.equal(parseRereadHours('0.5'), 30 * 60_000);
  assert.equal(parseRereadHours('0'), 0);
  assert.equal(parseRereadHours(0), 0);
  for (const bad of ['', '  ', 'abc', '-3', null, undefined, {}, NaN]) {
    assert.equal(parseRereadHours(bad), DEFAULT_OPEN_REREAD_HOURS * HOUR, `${String(bad)} is the default`);
  }
});

test('an open order read recently and not changed is left out; once the limit has passed it is read', () => {
  assert.equal(mustRead({ status: 'open', computedAt: ago(1) }, null, NOW, REREAD), false);
  assert.equal(mustRead({ status: 'open', computedAt: ago(11.9) }, null, NOW, REREAD), false);
  assert.equal(mustRead({ status: 'open', computedAt: ago(12) }, null, NOW, REREAD), true);
  assert.equal(mustRead({ status: 'open', computedAt: ago(40) }, null, NOW, REREAD), true);
});

test('an order its source updated after the ledger read it is read now, whatever its age', () => {
  const read = ago(2);
  assert.equal(mustRead({ status: 'open', computedAt: read }, read + 60_000, NOW, REREAD), true);
  assert.equal(mustRead({ status: 'open', computedAt: read }, NOW, NOW, REREAD), true);
  // Updated well before the ledger read it: nothing new.
  assert.equal(mustRead({ status: 'open', computedAt: read }, read - 2 * HOUR, NOW, REREAD), false);
});

test('an update made just before the ledger saved the row (the margin) is read once more, not missed', () => {
  const read = ago(2);
  assert.equal(mustRead({ status: 'open', computedAt: read }, read - CHANGED_MARGIN_MS + 1, NOW, REREAD), true);
  assert.equal(mustRead({ status: 'open', computedAt: read }, read - CHANGED_MARGIN_MS, NOW, REREAD), false);
});

test('an order that needs a person or waits for an invoice is always read', () => {
  assert.equal(mustRead({ status: 'attention', computedAt: ago(0.1) }, null, NOW, REREAD), true);
  assert.equal(mustRead({ status: 'waiting_invoice', computedAt: ago(0.1) }, null, NOW, REREAD), true);
});

test('with the limit at 0 every stored order is read, as before the change', () => {
  assert.equal(mustRead({ status: 'open', computedAt: ago(0.01) }, null, NOW, 0), true);
  const p = plan({ rereadMs: 0, stored: [shopify(1, 'open', ago(0.01)), myntra('m1', 'open', ago(0.01)), shopify(2, 'attention', ago(0.01))] });
  assert.deepEqual(p.shopify.sort(), [1, 2]);
  assert.deepEqual(p.market, ['m1']);
  assert.equal(p.skippedOpen, 0);
});

test('a never-stamped or unreadable time is read, not skipped', () => {
  assert.equal(mustRead({ status: 'open', computedAt: NaN }, null, NOW, REREAD), true);
  assert.equal(mustRead({ status: 'open', computedAt: Date.parse('not a date') }, null, NOW, REREAD), true);
});

test('the plan: fresh unchanged open orders are counted and left out, stale and changed ones are queued', () => {
  const p = plan({
    stored: [
      shopify(1, 'open', ago(1)),      // fresh, unchanged: skipped
      shopify(2, 'open', ago(20)),     // stale: read
      shopify(3, 'open', ago(3)),      // fresh but Shopify updated it since: read
      myntra('a', 'open', ago(2)),     // fresh: skipped
      myntra('b', 'open', ago(13)),    // stale: read
      myntra('c', 'open', ago(2)),     // fresh but Unicommerce updated it since: read
      shopify(4, 'attention', ago(0.5)),
      myntra('d', 'waiting_invoice', ago(0.5)),
    ],
    listedShopify: [{ id: 3, updatedAt: ago(1) }, { id: 1, updatedAt: ago(30) }],
    listedMarket: [{ code: 'c', updatedAt: ago(1) }, { code: 'a', updatedAt: ago(30) }],
  });
  assert.deepEqual(p.shopify.sort((x, y) => x - y), [2, 3, 4]);
  assert.deepEqual(p.market.sort(), ['b', 'c', 'd']);
  assert.equal(p.skippedOpen, 2);
});

test('a listed order the ledger does not hold as open is always read; one it holds as open is decided once, not added again', () => {
  const p = plan({
    stored: [shopify(1, 'open', ago(1)), myntra('a', 'open', ago(1))],
    listedShopify: [{ id: 1, updatedAt: ago(30) }, { id: 9, updatedAt: ago(30) }],     // 9: new, or complete
    listedMarket: [{ code: 'a', updatedAt: ago(30) }, { code: 'z', updatedAt: ago(30) }],
  });
  assert.deepEqual(p.shopify, [9]);
  assert.deepEqual(p.market, ['z']);
  assert.equal(p.skippedOpen, 2);
});

test('a stored row with no way to name it is ignored, as it was', () => {
  const p = plan({ stored: [{ orderId: null, channel: 'myntra', channelRef: null, status: 'open', computedAt: ago(50) }, { orderId: null, channel: 'shopify', channelRef: null, status: 'open', computedAt: ago(50) }] });
  assert.deepEqual(p.shopify, []);
  assert.deepEqual(p.market, []);
  assert.equal(p.skippedOpen, 0);
});

test('the same order listed twice counts its latest update', () => {
  const p = plan({
    stored: [shopify(1, 'open', ago(2))],
    listedShopify: [{ id: 1, updatedAt: ago(30) }, { id: 1, updatedAt: ago(1) }],
  });
  assert.deepEqual(p.shopify, [1]);
});

test('what the gate saves: the real mix of 14 orders keeps only a fraction of the hourly reads', () => {
  const stored: StoredOrder[] = [];
  for (let i = 0; i < 10; i++) stored.push(myntra(`m${i}`, 'open', ago(0.5 + i * 0.2)));   // 10 Myntra orders read in the last 2.5 h
  for (let i = 0; i < 4; i++) stored.push(shopify(100 + i, 'open', ago(0.7)));
  const p = plan({ stored, listedShopify: [{ id: 101, updatedAt: ago(0.1) }], listedMarket: [{ code: 'm3', updatedAt: ago(0.1) }] });
  assert.equal(p.shopify.length + p.market.length, 2, 'only the two orders that changed');
  assert.equal(p.skippedOpen, 12);
});

test('a run that throws is resumed at the same place a few times, then given up', () => {
  let summary: any = {};
  for (let i = 1; i <= MAX_RESUMES; i++) {
    const d = resumeDecision(summary, 80);
    assert.deepEqual(d, { resume: true, resumes: i });
    summary = { ...summary, fail_pos: 80, resumes: d.resumes };
  }
  assert.deepEqual(resumeDecision(summary, 80), { resume: false, resumes: MAX_RESUMES + 1 });
});

test('a throw further on in the queue means the run made progress: the count starts again', () => {
  const summary = { fail_pos: 80, resumes: MAX_RESUMES };
  assert.deepEqual(resumeDecision(summary, 120), { resume: true, resumes: 1 });
  assert.deepEqual(resumeDecision(undefined, 0), { resume: true, resumes: 1 });
  assert.deepEqual(resumeDecision({ resumes: 'x', fail_pos: 5 }, 5), { resume: true, resumes: 1 });
});

test('a Nykaa order is planned like a Myntra one: by its Unicommerce code', () => {
  const nykaa: StoredOrder = { orderId: null, channel: 'nykaa', channelRef: 'NYK-48309667-2295677-2-1', status: 'waiting_invoice', computedAt: ago(0.2) };
  const p = plan({ stored: [nykaa], listedMarket: [{ code: 'NYK-48302855-6236381-1-1', updatedAt: ago(0.1) }] });
  assert.deepEqual(p.market.sort(), ['NYK-48302855-6236381-1-1', 'NYK-48309667-2295677-2-1']);
  assert.deepEqual(p.shopify, []);
});
