import test from 'node:test';
import assert from 'node:assert/strict';
import { ago, marketplaceSyncNote, velocitySplit, MYNTRA_SYNC_STALE_MS } from './pipelineVelocity.js';

test('the split shows Shopify and Myntra only when Myntra adds something', () => {
  assert.deepEqual(velocitySplit({ daily_velocity: '1.2667', shopify_velocity: '0.5333', myntra_velocity: '0.7333' }),
    { shopify: '0.53', myntra: '0.73', text: '0.53 + 0.73', title: 'Shopify 0.53 + Myntra 0.73 per day' });
  assert.equal(velocitySplit({ daily_velocity: 0.5, shopify_velocity: 0.5, myntra_velocity: 0 }), null);
  assert.equal(velocitySplit({ daily_velocity: 0.5 }), null);                       // an older cached result without the new columns
  assert.equal(velocitySplit(null), null);
  assert.equal(velocitySplit({ myntra_velocity: 0.2 }).shopify, '0.00');            // a SKU only Myntra sells
});

test('how long ago, in the biggest sensible unit', () => {
  assert.equal(ago(0), '0 minutes');
  assert.equal(ago(60_000), '1 minute');
  assert.equal(ago(12 * 60_000), '12 minutes');
  assert.equal(ago(60 * 60_000), '1 hour');
  assert.equal(ago(5 * 3_600_000), '5 hours');
  assert.equal(ago(72 * 3_600_000), '3 days');
  assert.equal(ago(-5000), '0 minutes');
});

test('the Myntra sync note: fresh is ok; missing, failed or stale is a warning', () => {
  const NOW = Date.parse('2026-10-31T10:00:00Z');
  const at = (msAgo) => new Date(NOW - msAgo).toISOString();
  assert.deepEqual(marketplaceSyncNote({ ok: true, at: at(12 * 60_000) }, NOW), { tone: 'ok', text: 'Myntra sales synced 12 minutes ago.' });
  assert.equal(marketplaceSyncNote({ ok: true, at: at(MYNTRA_SYNC_STALE_MS - 60_000) }, NOW).tone, 'ok');
  const stale = marketplaceSyncNote({ ok: true, at: at(MYNTRA_SYNC_STALE_MS + 60_000) }, NOW);
  assert.equal(stale.tone, 'warn'); assert.match(stale.text, /last synced 3 hours ago/);
  const failed = marketplaceSyncNote({ ok: false, at: at(30 * 60_000), error: 'Unicommerce Myntra order search failed: HTTP 403' }, NOW);
  assert.equal(failed.tone, 'warn'); assert.match(failed.text, /^Myntra sales: the last sync failed 30 minutes ago \(Unicommerce Myntra order search failed: HTTP 403\)/);
  const never = marketplaceSyncNote(null, NOW);
  assert.equal(never.tone, 'warn'); assert.match(never.text, /velocity is Shopify only/);
  assert.equal(marketplaceSyncNote({ ok: true, at: 'garbage' }, NOW).tone, 'warn');
});

test('the split adds Nykaa when it sells the size', () => {
  assert.deepEqual(velocitySplit({ shopify_velocity: '0.5333', myntra_velocity: '0.7333', nykaa_velocity: '0.1' }),
    { shopify: '0.53', myntra: '0.73', nykaa: '0.10', text: '0.53 + 0.73 + 0.10', title: 'Shopify 0.53 + Myntra 0.73 + Nykaa 0.10 per day' });
  assert.deepEqual(velocitySplit({ shopify_velocity: 1, myntra_velocity: 0, nykaa_velocity: 0.0333 }),
    { shopify: '1.00', nykaa: '0.03', text: '1.00 + 0.03', title: 'Shopify 1.00 + Nykaa 0.03 per day' });
});

test('the sync note names every marketplace, and the one whose sync failed', () => {
  const NOW = Date.parse('2026-12-05T10:00:00Z');
  const at = new Date(NOW - 20 * 60_000).toISOString();
  assert.deepEqual(marketplaceSyncNote({ ok: true, at, channels: { myntra: { ok: true }, nykaa: { ok: true } } }, NOW), { tone: 'ok', text: 'Myntra and Nykaa Fashion sales synced 20 minutes ago.' });
  const bad = marketplaceSyncNote({ ok: false, at, channels: { myntra: { ok: true }, nykaa: { ok: false, error: 'Unicommerce Nykaa Fashion package search failed: HTTP 503' } } }, NOW);
  assert.equal(bad.tone, 'warn');
  assert.equal(bad.text, 'Nykaa Fashion sales: the last sync failed 20 minutes ago (Unicommerce Nykaa Fashion package search failed: HTTP 503). The velocity may be missing recent Nykaa Fashion orders.');
  assert.match(marketplaceSyncNote(null, NOW).text, /^Myntra and Nykaa Fashion sales have not been loaded yet/);
});
