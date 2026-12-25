import test from 'node:test';
import assert from 'node:assert/strict';
import { unlistedStats, snapshotUnlisted } from './unlistedStock.js';

const costs = { A: 100, B: 50 };
const costFor = code => costs[code] ?? null;

test('adds up pieces and value, biggest value first', () => {
  const s = unlistedStats([{ style_code: 'B', pcs: 10 }, { style_code: 'A', pcs: 6 }], costFor);
  assert.deepEqual(s.styles.map(r => r.style_code), ['A', 'B']);
  assert.equal(s.pcs, 16);
  assert.equal(s.value, 1100);
  assert.equal(s.uncosted, 0);
});

test('a style with no costing counts its pieces but adds no value', () => {
  const s = unlistedStats([{ style_code: 'C', pcs: 5 }], costFor);
  assert.equal(s.pcs, 5);
  assert.equal(s.value, 0);
  assert.equal(s.styles[0].value, null);
  assert.equal(s.uncosted, 1);
});

test('no rows is zero', () => {
  assert.deepEqual(unlistedStats(null, costFor), { styles: [], pcs: 0, value: 0, uncosted: 0 });
});

test('a month saved before this was kept is "not recorded", not zero', () => {
  assert.equal(snapshotUnlisted({ total_value: 5 }), null);
  assert.equal(snapshotUnlisted({ unlisted_breakdown: null }), null);
  assert.equal(snapshotUnlisted({ unlisted_breakdown: [] }).pcs, 0);
  const s = snapshotUnlisted({ unlisted_value: '750.5', unlisted_breakdown: [{ total_pcs: 3 }, { total_pcs: 4 }] });
  assert.equal(s.pcs, 7);
  assert.equal(s.value, 750.5);
});
