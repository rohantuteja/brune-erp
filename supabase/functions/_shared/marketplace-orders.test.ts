// Run: node --test supabase/functions/_shared/marketplace-orders.test.ts
// Package shapes are the real answers of oms/shippingPackage/search for NYKAA_FASHION read on 5 Dec 2026 (code, saleOrderCode,
// created and updated in epoch ms, oldest first); order shapes are oms/saleOrder/search's for MYNTRAPPMP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MARKETPLACES, marketplaceById, marketplaceByChannel } from './marketplaces.ts';
import { listOrders, ordersFromPackages, PACKAGE_PAGE, ORDER_PAGE, DAY_MS } from './marketplace-orders.ts';

const NOW = Date.parse('2026-12-05T06:00:00Z');
const myntra = marketplaceById('myntra')!, nykaa = marketplaceById('nykaa')!;
const pkg = (code: string, so: string, created: number, updated = created) => ({ code, saleOrderCode: so, created, updated, channel: 'NYKAA_FASHION' });

test('the marketplaces: Myntra by its order search, Nykaa by its packages, each with its own receivable', () => {
  assert.deepEqual(MARKETPLACES.map(m => [m.id, m.ucChannel, m.listBy]), [['myntra', 'MYNTRAPPMP', 'orders'], ['nykaa', 'NYKAA_FASHION', 'packages']]);
  assert.equal(myntra.receivable, 'Myntra receivable (order control)');
  assert.equal(nykaa.receivable, 'Nykaa receivable (order control)');
  assert.equal(marketplaceByChannel('nykaa_fashion')?.id, 'nykaa');
  assert.equal(marketplaceByChannel('SHOPIFY'), undefined);
  assert.equal(marketplaceById('shopify'), undefined);
});

test('packages become orders: one per order, created at its first package and updated at its latest', () => {
  const t = Date.parse('2026-12-01T10:00:00Z');
  const out = ordersFromPackages([
    pkg('BRUN01379', 'NYK-48141141-6948176-1-1', t, t + 5 * 3_600_000),
    pkg('BRUN01380', 'NYK-48141141-6948176-1-1', t + 60_000, t + 9 * 3_600_000),   // a second package of the same order
    pkg('BRUN01387', 'NYK-48157057-2560766-2-1', t + DAY_MS),
    { code: 'BRUN09999', saleOrderCode: null, created: t },                         // no order: ignored
  ], { fromMs: 0, dateType: 'CREATED', nowMs: NOW });
  assert.deepEqual(out, [
    { code: 'NYK-48141141-6948176-1-1', created: t, updated: t + 9 * 3_600_000 },
    { code: 'NYK-48157057-2560766-2-1', created: t + DAY_MS, updated: t + DAY_MS },
  ]);
});

test('packages: only orders created (or updated) since the date are kept', () => {
  const old = Date.parse('2026-11-30T13:10:00Z'), fresh = Date.parse('2026-12-03T15:45:00Z');
  const els = [pkg('BRUN01352', 'NYK-A', old, fresh), pkg('BRUN01464', 'NYK-B', fresh)];
  const since = Date.parse('2026-12-02T00:00:00Z');
  assert.deepEqual(ordersFromPackages(els, { fromMs: since, dateType: 'CREATED', nowMs: NOW }).map(o => o.code), ['NYK-B']);
  assert.deepEqual(ordersFromPackages(els, { fromMs: since, dateType: 'UPDATED', nowMs: NOW }).map(o => o.code), ['NYK-A', 'NYK-B']);
});

test('Nykaa is listed through the package search, page by page, never the order search', async () => {
  const calls: Array<{ path: string; body: any }> = [];
  const all = Array.from({ length: PACKAGE_PAGE + 3 }, (_, i) => pkg(`P${i}`, `NYK-${i}`, NOW - 2 * DAY_MS + i));
  const post = async (path: string, body: any) => {
    calls.push({ path, body });
    const start = body.searchOptions.displayStart;
    return { successful: true, elements: all.slice(start, start + body.searchOptions.displayLength) };
  };
  const out = await listOrders(post, nykaa, { fromMs: NOW - 3 * DAY_MS, toMs: NOW, dateType: 'CREATED' });
  assert.equal(out.length, PACKAGE_PAGE + 3);
  assert.deepEqual(calls.map(c => c.path), ['/services/rest/v1/oms/shippingPackage/search', '/services/rest/v1/oms/shippingPackage/search']);
  assert.equal(calls[0].body.channelCode, 'NYKAA_FASHION');
  assert.equal(calls[0].body.updatedSinceInMinutes, undefined);       // a full listing: every package
  assert.equal(calls[1].body.searchOptions.displayStart, PACKAGE_PAGE);
});

test('Nykaa, changed orders only: the package search is limited to the minutes since the date', async () => {
  let body: any;
  await listOrders(async (_p, b) => { body = b; return { successful: true, elements: [] }; }, nykaa, { fromMs: NOW - 2 * DAY_MS, toMs: NOW, dateType: 'UPDATED' });
  assert.equal(body.updatedSinceInMinutes, 2 * 24 * 60 + 5);
});

test('Myntra is listed through the order search as before: 30-day windows, pages of 500, by channel', async () => {
  const calls: any[] = [];
  const post = async (path: string, body: any) => {
    calls.push({ path, body });
    const n = calls.length === 1 ? ORDER_PAGE : 2;                     // the first window has a second page
    return { successful: true, elements: Array.from({ length: n }, (_, i) => ({ code: `M${calls.length}-${i}`, created: NOW - 40 * DAY_MS, updated: 0 })) };
  };
  const out = await listOrders(post, myntra, { fromMs: NOW - 45 * DAY_MS, toMs: NOW, dateType: 'UPDATED' });
  assert.deepEqual(calls.map(c => [c.path.split('/').pop(), c.body.channel, c.body.dateType, c.body.searchOptions.displayStart]),
    [['search', 'MYNTRAPPMP', 'UPDATED', 0], ['search', 'MYNTRAPPMP', 'UPDATED', 500], ['search', 'MYNTRAPPMP', 'UPDATED', 0]]);
  assert.equal(out.length, ORDER_PAGE + 2 + 2);
  assert.equal(out[0].updated, NOW);                                     // an unreadable update time counts as now: the order is read
});

test('a refusal is an error naming the marketplace, never an empty list', async () => {
  const refuse = async () => ({ successful: false, errors: [{ description: '[Vault] Internal Server Error' }] });
  await assert.rejects(listOrders(refuse, myntra, { fromMs: NOW - DAY_MS, toMs: NOW, dateType: 'CREATED' }), /Myntra order search failed: \[Vault\] Internal Server Error/);
  await assert.rejects(listOrders(refuse, nykaa, { fromMs: NOW - DAY_MS, toMs: NOW, dateType: 'CREATED' }), /Nykaa Fashion package search failed/);
});
