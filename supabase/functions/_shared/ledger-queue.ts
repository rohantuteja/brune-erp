// Which orders a scheduled ledger run reads again, and when a run that hit an error is given another go.
// No network, no database: the caller passes what it has found.
//
// Why this exists (2 Dec 2026). Every order the ledger reads costs two or more Unicommerce calls (the order, then its
// invoices), and the answers come back to the edge function through the Supabase API, where they count as egress.
// The hourly run used to read every open order again, open or not changed: ~750 of them (585 Myntra orders waiting for
// their payout, 164 Shopify orders waiting for a parcel or a payment, each open for two to three weeks), about 45,000
// Unicommerce calls and ~250 MB a day, and the number grew with every order that opened. The free plan allows 5 GB a
// month and the project was at 6.2 GB.
//
// An open order only changes when something happens to it. Shopify and Unicommerce say when they updated an order,
// and Myntra's payouts have their own check (a changed payout is queued whatever its age). So a scheduled run now
// reads an open order again only when
//   - its source says it changed after the ledger last read it, or
//   - the ledger has not read it for `ledger_open_reread_hours` (12 by default; a safety net for what nobody tells
//     us about: a return received, a courier delivery, an invoice issued), or
//   - it needs a person, or is waiting for an invoice (always read: the answer may have changed).
// "Refresh now" and the nightly full run are not affected: they read everything, as before.
//
//   parseRereadHours   the setting → milliseconds (0 = read every open order every run, the old behaviour)
//   mustRead           whether one stored order has to be read in this run
//   planReads          the orders of a run's queue, from what the sources listed and what the ledger holds
//   resumeDecision     whether a run that threw is resumed at the same place, or given up

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const DEFAULT_OPEN_REREAD_HOURS = 12;

// The ledger stamps an order (computed_at) when it saves the row, a little after it read the inputs. An update made
// in between must not be missed, so "changed" means updated after the stamp minus this margin. The worst case is
// one extra read of an order.
export const CHANGED_MARGIN_MS = 15 * MINUTE;

// A run that throws is resumed at the chunk it stopped on, this many times in a row, then marked failed (as it
// always was). A Unicommerce timeout used to fail the run and the next hourly run began again from the first order.
export const MAX_RESUMES = 6;

// app_settings.ledger_open_reread_hours: a number of hours (0.5 is half an hour). 0 turns the limit off. Anything
// that is not a non-negative number is the default.
export function parseRereadHours(value: unknown, fallback = DEFAULT_OPEN_REREAD_HOURS): number {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  const n = text === '' ? NaN : Number(text);
  const hours = Number.isFinite(n) && n >= 0 ? n : fallback;
  return Math.round(hours * HOUR);
}

// A row of ledger_orders that a run looks at because of its status.
export type StoredOrder = {
  orderId: number | null;       // Shopify's order id; none for a marketplace order
  channel: string;              // 'shopify', or a marketplace ('myntra', 'nykaa')
  channelRef: string | null;    // a marketplace order: its Unicommerce order code
  status: string;               // 'open' | 'attention' | 'waiting_invoice'
  computedAt: number;           // ms since epoch: when the ledger last read and saved it
};

export function mustRead(
  row: Pick<StoredOrder, 'status' | 'computedAt'>,
  changedAt: number | null | undefined,
  now: number,
  rereadMs: number,
): boolean {
  if (rereadMs <= 0) return true;                                    // no limit: the old behaviour
  if (row.status !== 'open') return true;                            // needs a person, or waiting for an invoice
  if (!Number.isFinite(row.computedAt)) return true;                 // never stamped: read it
  if (changedAt != null && changedAt > row.computedAt - CHANGED_MARGIN_MS) return true;
  return now - row.computedAt >= rereadMs;
}

// Marketplace orders (Myntra, Nykaa) are all Unicommerce orders: one list of their codes, whatever the marketplace (the codes do not clash).
export type Listed = { shopify: Array<{ id: number; updatedAt: number }>; market: Array<{ code: string; updatedAt: number }> };

// The orders of a run's queue (before the held-back retries and the Myntra payout changes, which are always added).
//   listed   orders their source says were updated in the run's window, with the time they were updated
//   stored   the ledger rows that are open, need attention or wait for an invoice
// An order that is listed and not stored as one of those (new, complete, not a sale) is always read, as before. A stored
// order is read when mustRead says so; `skippedOpen` counts the open ones that were left out.
export function planReads(input: {
  now: number;
  rereadMs: number;
  listedShopify: Listed['shopify'];
  listedMarket: Listed['market'];
  stored: StoredOrder[];
}): { shopify: number[]; market: string[]; skippedOpen: number } {
  const { now, rereadMs, listedShopify, listedMarket, stored } = input;
  const changedShopify = new Map<number, number>();
  for (const l of listedShopify) changedShopify.set(l.id, Math.max(changedShopify.get(l.id) ?? 0, l.updatedAt));
  const changedMarket = new Map<string, number>();
  for (const l of listedMarket) changedMarket.set(l.code, Math.max(changedMarket.get(l.code) ?? 0, l.updatedAt));

  const shopify = new Set<number>();
  const market = new Set<string>();
  const storedShopify = new Set<number>();
  const storedMarket = new Set<string>();
  let skippedOpen = 0;

  for (const r of stored) {
    if (r.channel !== 'shopify' && r.channelRef) {
      storedMarket.add(r.channelRef);
      if (mustRead(r, changedMarket.get(r.channelRef), now, rereadMs)) market.add(r.channelRef); else skippedOpen++;
    } else if (r.orderId != null) {
      storedShopify.add(r.orderId);
      if (mustRead(r, changedShopify.get(r.orderId), now, rereadMs)) shopify.add(r.orderId); else skippedOpen++;
    }
  }
  for (const l of listedShopify) if (!storedShopify.has(l.id)) shopify.add(l.id);
  for (const l of listedMarket) if (!storedMarket.has(l.code)) market.add(l.code);
  return { shopify: [...shopify], market: [...market], skippedOpen };
}

// `summary` is the run's jsonb summary, `pos` the queue position the run stopped at (the start of the chunk that threw).
// A second throw at the same position counts up; a throw further on starts again at 1, because the run made progress.
export function resumeDecision(summary: any, pos: number): { resume: boolean; resumes: number } {
  const same = summary?.fail_pos === pos;
  const resumes = same ? (Number(summary?.resumes) || 0) + 1 : 1;
  return { resume: resumes <= MAX_RESUMES, resumes };
}
