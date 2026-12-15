// Pure helpers for Production → Pipeline Health: how the velocity is shown. No React, no network, tested with `node --test`.
// Velocity is Shopify's sales plus every marketplace's (Myntra, Nykaa Fashion: pipeline_health(), migrations 038 and 056); the
// marketplaces' part is kept current by the myntra-velocity function, which writes how its last run went to
// app_settings.myntra_velocity_last_run ({ at, ok, channels: { myntra: { ok, error? }, nykaa: {...} }, error? }).
import { MARKETPLACES } from './marketplaces.js';

export const SYNC_STALE_MS = 3 * 3_600_000;              // the job runs every hour (every 30 minutes until 15 Dec 2026): three hours without a good run is a problem
export const MYNTRA_SYNC_STALE_MS = SYNC_STALE_MS;

const two = (n) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
const SHORT = { myntra: 'Myntra', nykaa: 'Nykaa' };

/** The Shopify + marketplace parts of a row's daily velocity, or null when the marketplaces add nothing (or the row has no split yet). */
export function velocitySplit(row) {
  const parts = MARKETPLACES.map(m => ({ id: m.id, v: parseFloat(row?.[`${m.id}_velocity`]) })).filter(p => p.v > 0);
  if (!parts.length) return null;
  const shopify = parseFloat(row?.shopify_velocity) || 0;
  const out = { shopify: two(shopify) };
  for (const p of parts) out[p.id] = two(p.v);
  out.text = [two(shopify), ...parts.map(p => two(p.v))].join(' + ');
  out.title = `Shopify ${two(shopify)} + ${parts.map(p => `${SHORT[p.id] ?? p.id} ${two(p.v)}`).join(' + ')} per day`;
  return out;
}

/** "5 minutes", "3 hours", "2 days": how long ago, in the biggest unit that fits. */
export function ago(ms) {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.round(h / 24);
  return `${d} days`;
}

const names = (list) => list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;

/** The line under the Pipeline Health description: how fresh the marketplaces' sales are. tone: ok | warn. */
export function marketplaceSyncNote(lastRun, nowMs = Date.now()) {
  const all = names(MARKETPLACES.map(m => m.label));
  if (!lastRun) return { tone: 'warn', text: `${all} sales have not been loaded yet: the velocity is Shopify only.` };
  const at = Date.parse(lastRun.at);
  const age = Number.isFinite(at) ? ago(nowMs - at) : null;
  // A run before Nykaa was added has no per-channel results: it was Myntra's alone.
  const failed = lastRun.channels
    ? MARKETPLACES.filter(m => lastRun.channels[m.id]?.ok === false).map(m => ({ label: m.label, error: lastRun.channels[m.id].error }))
    : lastRun.ok === false ? [{ label: 'Myntra', error: lastRun.error }] : [];
  if (failed.length) {
    const who = names(failed.map(f => f.label));
    return { tone: 'warn', text: `${who} sales: the last sync failed${age ? ` ${age} ago` : ''} (${String(failed[0].error ?? 'unknown error').slice(0, 120)}). The velocity may be missing recent ${who} orders.` };
  }
  if (!Number.isFinite(at) || nowMs - at > SYNC_STALE_MS) return { tone: 'warn', text: `${all} sales were last synced ${age ?? 'a long time'} ago. The velocity may be missing recent orders.` };
  return { tone: 'ok', text: `${lastRun.channels ? all : 'Myntra'} sales synced ${age} ago.` };
}
