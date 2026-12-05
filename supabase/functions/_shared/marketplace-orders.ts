// Finding a marketplace's orders in Unicommerce (tested: node --test supabase/functions/_shared/marketplace-orders.test.ts).
//
// Two ways, chosen per marketplace in marketplaces.ts (`listBy`):
//   'orders'    oms/saleOrder/search by channel, created or updated between two dates, in windows of at most 30 days (the search
//               takes at most 31) and pages of 500. Myntra, as it always was.
//   'packages'  oms/shippingPackage/search by channelCode: every shipping package of the channel, oldest first, in pages, or only the
//               packages updated in the last N minutes (`updatedSinceInMinutes`). Each package names its order (`saleOrderCode`).
//               Nykaa: Unicommerce's order search fails whenever one of its orders is in the results (marketplaces.ts), the package
//               search does not. An order Unicommerce has not given a package yet (waiting for stock) is not found this way until it
//               has one; nothing about it can be booked before then anyway (no invoice).
// Either way the result is one entry per order: its Unicommerce code and when it was created and last updated (ms), which the
// callers use to decide what to read (oms/saleorder/get) and what is new.
//
// No database here: the caller passes the function that posts to Unicommerce (ucPost through public.uc_post, always).

import type { Marketplace } from './marketplaces.ts';

export type ListedOrder = { code: string; created: number; updated: number };
export type UcPost = (path: string, body: unknown) => Promise<any>;

export const DAY_MS = 86_400_000;
export const ORDER_SEARCH_WINDOW_MS = 30 * DAY_MS;
export const ORDER_PAGE = 500;
export const PACKAGE_PAGE = 200;
const MAX_PAGES = 200;                // a guard: 40,000 packages is far beyond what a marketplace has here

const errText = (r: any) => ((r?.errors ?? []).map((e: any) => e?.description || e?.message).filter(Boolean).join('; ') || 'Unicommerce rejected the request');
const ms = (x: unknown, fallback: number) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : fallback; };

/**
 * Packages → orders. A package carries its order's code; an order with several packages is one entry, created at its first package
 * and updated at its latest. `fromMs` keeps orders created (dateType CREATED) or updated (UPDATED) at or after it.
 */
export function ordersFromPackages(elements: any[], opts: { fromMs: number; dateType: 'CREATED' | 'UPDATED'; nowMs: number }): ListedOrder[] {
  const byCode = new Map<string, ListedOrder>();
  for (const e of elements ?? []) {
    const code = String(e?.saleOrderCode ?? '').trim();
    if (!code) continue;
    const created = ms(e.created, opts.nowMs), updated = ms(e.updated, created);
    const o = byCode.get(code);
    if (!o) byCode.set(code, { code, created, updated });
    else { o.created = Math.min(o.created, created); o.updated = Math.max(o.updated, updated); }
  }
  return [...byCode.values()].filter(o => (opts.dateType === 'CREATED' ? o.created : o.updated) >= opts.fromMs);
}

/** The orders of a marketplace created (or updated) between two instants. Throws when Unicommerce refuses or fails. */
export async function listOrders(
  post: UcPost, mp: Marketplace,
  opts: { fromMs: number; toMs?: number; dateType: 'CREATED' | 'UPDATED' },
): Promise<ListedOrder[]> {
  const toMs = opts.toMs ?? Date.now();
  if (mp.listBy === 'packages') {
    // Only the recently updated packages when that is what is asked for (fewer to page through); otherwise every package.
    const minutes = opts.dateType === 'UPDATED' ? Math.ceil((toMs - opts.fromMs) / 60_000) + 5 : null;
    const elements: any[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await post('/services/rest/v1/oms/shippingPackage/search', {
        channelCode: mp.ucChannel, ...(minutes ? { updatedSinceInMinutes: minutes } : {}),
        searchOptions: { displayLength: PACKAGE_PAGE, displayStart: page * PACKAGE_PAGE },
      });
      if (!r?.successful) throw new Error(`Unicommerce ${mp.label} package search failed: ${errText(r)}`);
      const got = r.elements ?? [];
      elements.push(...got);
      if (got.length < PACKAGE_PAGE) break;
    }
    return ordersFromPackages(elements, { fromMs: opts.fromMs, dateType: opts.dateType, nowMs: toMs });
  }
  const found = new Map<string, ListedOrder>();
  for (let start = opts.fromMs; start < toMs; start += ORDER_SEARCH_WINDOW_MS) {
    const end = Math.min(start + ORDER_SEARCH_WINDOW_MS, toMs);
    for (let displayStart = 0; ; displayStart += ORDER_PAGE) {
      const r = await post('/services/rest/v1/oms/saleOrder/search', {
        channel: mp.ucChannel, dateType: opts.dateType, fromDate: new Date(start).toISOString(), toDate: new Date(end).toISOString(),
        searchOptions: { displayLength: ORDER_PAGE, displayStart },
      });
      if (!r?.successful) throw new Error(`Unicommerce ${mp.label} order search failed: ${errText(r)}`);
      for (const e of r.elements ?? []) {
        const code = String(e.code);
        const created = ms(e.created, toMs), updated = ms(e.updated, toMs);
        const o = found.get(code);
        found.set(code, o ? { code, created: Math.min(o.created, created), updated: Math.max(o.updated, updated) } : { code, created, updated });
      }
      if ((r.elements ?? []).length < ORDER_PAGE) break;
    }
  }
  return [...found.values()];
}
