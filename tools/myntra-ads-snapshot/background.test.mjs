// Tests for the Myntra Ads snapshot extension's queue logic, run against a fake Chrome (no browser, no network).
// Run: node --test tools/myntra-ads-snapshot/background.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('./', import.meta.url));
const KEY = 'k'.repeat(64);
const config = fs.readFileSync(dir + 'config.example.js', 'utf8').replace('PASTE_INGEST_KEY_HERE', KEY);

const goodPortal = () => ({ ok: true, campaigns: [{ campaign_id: 'C1', spent: 5 }], ad_groups: [{ campaign_id: 'C1', ad_group_id: 'G1', spent: 2 }] });

// Loads background.js into a sandbox with a fake chrome. `opts.online()` says whether the ERP is reachable, `opts.answer()` is what it says,
// `opts.portal()` is what the portal page returns (throw to simulate a signed-out portal), `opts.tabs` the open Ads tabs.
function load(opts) {
  const store = {};
  const posts = [];
  const created = [];
  let alarmHandler;
  const sandbox = {
    console, Date, JSON, Promise, setTimeout, Error, String, Number, Array,
    importScripts: () => vm.runInContext(config, ctx),
    chrome: {
      alarms: { get: (name, cb) => cb(null), create() {}, onAlarm: { addListener: (f) => { alarmHandler = f; } } },
      runtime: { onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
      storage: { local: { get: async (k) => (typeof k === 'string' ? { [k]: store[k] } : store), set: async (o) => Object.assign(store, o) } },
      tabs: {
        query: async () => (opts.tabs || [{ id: 1, discarded: false, status: 'complete' }]),
        get: async () => ({ id: 1, discarded: false, status: 'complete' }),
        create: async (t) => { created.push(t); return { id: 2 }; },
        reload: async () => {},
      },
      scripting: { executeScript: async () => [{ result: opts.portal() }] },
    },
    fetch: async (url, init) => {
      posts.push(JSON.parse(init.body));
      if (!opts.online()) throw new Error('offline');
      return { ok: true, json: async () => (opts.answer ? opts.answer() : { ok: true, results: [] }) };
    },
  };
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(dir + 'background.js', 'utf8'), ctx);
  return { store, posts, created, fire: async () => { alarmHandler({ name: 'ads-snapshot' }); await new Promise((r) => setTimeout(r, 50)); } };
}

test('readings taken while offline are kept and all sent together once the ERP is reachable', async () => {
  let online = false;
  const t = load({ online: () => online, portal: goodPortal });
  await t.fire();
  assert.equal(t.store.unsent.length, 1);
  await t.fire();
  assert.equal(t.store.unsent.length, 2);
  online = true;
  await t.fire();
  const last = t.posts[t.posts.length - 1];
  assert.equal(last.p_payload.snapshots.length, 3);
  assert.equal(t.store.unsent.length, 0);
  assert.equal(last.p_key, KEY);
  assert.equal(last.p_payload.source, 'windows-chrome');
});

test('a signed-out portal is reported as ok:false with the reason, so a gap in the data has a visible cause', async () => {
  const t = load({ online: () => true, portal: () => { throw new Error('signed out (HTTP 401)'); } });
  await t.fire();
  const sent = t.posts[0].p_payload.snapshots[0];
  assert.equal(sent.ok, false);
  assert.match(sent.note, /signed out/);
  assert.equal(t.store.lastRun.ok, false);
  assert.equal(t.store.unsent.length, 0);
});

test('a wrong key keeps the readings instead of dropping them', async () => {
  const t = load({ online: () => true, portal: goodPortal, answer: () => ({ ok: false, error: 'bad key' }) });
  await t.fire();
  await t.fire();
  assert.equal(t.store.unsent.length, 2);
});

test('the Ads portal tab is reused when open and opened (in the background) when missing', async () => {
  const open = load({ online: () => true, portal: goodPortal });
  await open.fire();
  assert.equal(open.created.length, 0);
  const none = load({ online: () => true, portal: goodPortal, tabs: [] });
  await none.fire();
  assert.equal(none.created.length, 1);
  assert.equal(none.created[0].active, false);
  assert.match(none.created[0].url, /advertising\.myntra\.com/);
});

test('no more than maxBuffered unsent readings are kept', async () => {
  const t = load({ online: () => false, portal: goodPortal });
  t.store.unsent = Array.from({ length: 400 }, (_, i) => ({ taken_at: String(i), ok: true }));
  await t.fire();
  assert.equal(t.store.unsent.length, 300);
});
