import test from 'node:test';
import assert from 'node:assert/strict';
import { MARKETPLACES, CHANNEL_LABEL, LEDGER_CHANNELS, isMarketplace } from './marketplaces.js';
import { MARKETPLACES as SERVER } from '../../supabase/functions/_shared/marketplaces.ts';

test('the screens and the functions know the same marketplaces, channels and receivables', () => {
  assert.deepEqual(MARKETPLACES.map(m => [m.id, m.label, m.ucChannel, m.receivable]), SERVER.map(m => [m.id, m.label, m.ucChannel, m.receivable]));
});

test('channel names and which channels are marketplaces', () => {
  assert.deepEqual(LEDGER_CHANNELS, ['shopify', 'myntra', 'nykaa']);
  assert.deepEqual(CHANNEL_LABEL, { shopify: 'Shopify', myntra: 'Myntra', nykaa: 'Nykaa Fashion' });
  assert.equal(isMarketplace('nykaa'), true);
  assert.equal(isMarketplace('shopify'), false);
});

test('a TCS GSTIN is a tax collector registration (14th character C) or not known yet', () => {
  for (const m of MARKETPLACES) if (m.ecoGstin !== null) assert.match(m.ecoGstin, /^\d{2}[A-Z]{5}\d{4}[A-Z]\dC[0-9A-Z]$/, m.id);
  assert.equal(MARKETPLACES.find(m => m.id === 'nykaa').ecoGstin, null);
});
