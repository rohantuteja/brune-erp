// Brune ERP: Myntra Ads snapshot job (Chrome extension, Manifest V3 service worker).
//
// Every CFG.everyMinutes it reads the live spend (the portal's "utilised budget") of every campaign and ad group that can still spend,
// with the same calls the Ads portal makes, from inside a signed-in advertising.myntra.com tab (so the portal's own session cookies are
// used: no password or token is kept here), and posts it to the ERP's database function myntra_ads_ingest with the ERP's ingest key.
// The spend in any window is the difference between two readings. Spend is a running total, so a reading missed while the machine was
// off only makes the curve coarser. Readings that could not be sent (no internet) are kept in the browser and sent later.
// A run that could not read the portal (signed out) is sent as { ok: false, note } so the ERP can see why there is a gap.
//
// Settings are in config.js (kept out of git: it holds the ingest key).

importScripts('config.js');
const CFG = self.SNAPSHOT_CONFIG;
const ALARM = 'ads-snapshot';
const UNSENT = 'unsent';
const BATCH = 50;

// Alarms may be cleared when Chrome restarts, so make sure one exists every time the worker starts.
function ensureAlarm() {
  chrome.alarms.get(ALARM, (alarm) => {
    if (!alarm) chrome.alarms.create(ALARM, { delayInMinutes: 0.5, periodInMinutes: CFG.everyMinutes });
  });
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);
ensureAlarm();
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM) run(); });

let running = false;
async function run() {
  if (running) return;
  running = true;
  try {
    const takenAt = new Date().toISOString();
    let snap;
    try { snap = await readPortal(); }
    catch (err) { snap = { ok: false, note: String((err && err.message) || err).slice(0, 280) }; }
    const stored = await chrome.storage.local.get(UNSENT);
    const queue = (stored[UNSENT] || []).concat([{ taken_at: takenAt, ...snap }]).slice(-CFG.maxBuffered);
    const left = await sendAll(queue);
    await chrome.storage.local.set({
      [UNSENT]: left,
      lastRun: { at: takenAt, ok: snap.ok === true, note: snap.note || '', campaigns: (snap.campaigns || []).length, ad_groups: (snap.ad_groups || []).length, unsent: left.length },
    });
  } finally {
    running = false;
  }
}

// Posts the queue to the ERP in batches. Returns what could not be delivered (kept for the next run).
async function sendAll(queue) {
  let rest = queue;
  while (rest.length) {
    const batch = rest.slice(0, BATCH);
    try {
      const res = await fetch(CFG.supabaseUrl + '/rest/v1/rpc/myntra_ads_ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: CFG.publishableKey },
        body: JSON.stringify({ p_key: CFG.ingestKey, p_payload: { source: CFG.source, snapshots: batch } }),
      });
      if (!res.ok) break;
      const answer = await res.json().catch(() => null);
      if (!answer || answer.error) break; // a wrong key or a malformed answer: keep everything and try again next time
      rest = rest.slice(batch.length); // delivered (the database reports any it refused; those are not worth sending again)
    } catch (err) {
      break; // no internet: keep and retry
    }
  }
  return rest;
}

async function readPortal() {
  const tab = await portalTab();
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: collect,
    args: [CFG.adAccountId, CFG.businessAccountId],
  });
  const result = results && results[0] && results[0].result;
  if (!result) throw new Error('no answer from the portal page');
  return result;
}

// The signed-in Ads portal tab: reused if open, restored if Chrome put it to sleep, opened (in the background) if missing.
async function portalTab() {
  const tabs = await chrome.tabs.query({ url: 'https://advertising.myntra.com/*' });
  let tab = tabs.find((t) => !t.discarded) || tabs[0];
  if (!tab) tab = await chrome.tabs.create({ url: CFG.portalUrl, active: false });
  else if (tab.discarded) await chrome.tabs.reload(tab.id);
  await waitComplete(tab.id, 45000);
  return chrome.tabs.get(tab.id);
}

async function waitComplete(tabId, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === 'complete' && !t.discarded) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('the portal tab did not finish loading');
}

// Runs INSIDE the portal page (so it must not use anything outside itself). Returns { ok: true, campaigns, ad_groups }.
// Only campaigns and ad groups that can still spend are read; finished ones (expired, aborted...) never change.
async function collect(adAccountId, businessAccountId) {
  const H = { 'content-type': 'application/json', 'x-myntra-app-name': 'mintadvantage', 'business-account-id': businessAccountId, 'ad-account-id': adAccountId };
  const base = 'https://spectrum-advertising-api.myntra.com/api/mint/campaign-catalog/';
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: 'POST', credentials: 'include', headers: H, body: JSON.stringify(body) });
    if (r.status === 401 || r.status === 403) throw new Error('signed out (HTTP ' + r.status + ')');
    if (!r.ok) throw new Error(path + ' HTTP ' + r.status);
    return r.json();
  };
  const FINISHED = /EXPIRED|ABORT|REJECT|FAIL|CANCEL|DELETE|ARCHIV/i;
  const num = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;

  const campaigns = [];
  const live = [];
  for (let page = 1; page <= 20; page++) {
    const j = await post('getCampaignDetails', {
      payload: { entity_filter: [{ field: 'AD_ACCOUNT_ID', operator: 'FILTER_OPERATOR_EQUALS', values: [adAccountId] }], pagination_context: { page_number: page, page_size: 50 } },
      metadata: { ad_account_id: adAccountId },
    });
    const rows = j && j.data && j.data.campaign_entries;
    if (!Array.isArray(rows)) throw new Error('unexpected campaign answer');
    for (const c of rows) {
      const status = String(c.campaign_status || '');
      const spent = num(c.budget_details && c.budget_details.utilised_budget);
      if (FINISHED.test(status) || spent === null) continue;
      campaigns.push({ campaign_id: c.campaign_id, name: c.campaign_name, status, spent, budget: num(c.budget_details.budget) });
      live.push(c.campaign_id);
    }
    if (rows.length < 50) break;
  }

  const ad_groups = [];
  for (const cid of live) {
    for (let page = 1; page <= 20; page++) {
      const j = await post('getAdgroupDetails', {
        payload: { entity_filter: [{ field: 'CAMPAIGN_ID', operator: 'FILTER_OPERATOR_EQUALS', values: [cid] }], pagination_context: { page_number: page, page_size: 50 } },
        metadata: { ad_account_id: adAccountId },
      });
      const rows = j && j.data && j.data.ad_group_details;
      if (!Array.isArray(rows)) throw new Error('unexpected ad group answer for ' + cid);
      for (const g of rows) {
        const status = String(g.ad_group_status || '');
        const spent = num(g.ad_group_budget && g.ad_group_budget.utilised_budget);
        if (FINISHED.test(status) || spent === null) continue;
        ad_groups.push({ campaign_id: cid, ad_group_id: g.ad_group_id, name: g.ad_group_name, status, spent, budget: num(g.ad_group_budget.budget), daily_limit: num(g.daily_limit) });
      }
      if (rows.length < 50) break;
    }
  }
  return { ok: true, campaigns, ad_groups };
}
