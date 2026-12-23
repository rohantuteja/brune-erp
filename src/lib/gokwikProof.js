// Which of the month's Easebuzz credits GoKwik's report does not account for (the Accounting page's GoKwik step).
// A credit matched to a payout is fine. One filed by hand before the report covering it was uploaded keeps the person's filing (re-matching never
// touches it), so it is also fine when the report now shows a payout with the bank reference in its narration and the same amount that reached the bank.

const squash = (t) => String(t ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const paise = (n) => Math.round(Number(n || 0) * 100);

/** gokwik_payments rows → bank reference → what reached the bank, in paise (the payment's net less what GoKwik kept of it). */
export function netByUtr(payments) {
  const out = new Map();
  for (const p of payments || []) {
    const utr = squash(p.utr);
    if (utr) out.set(utr, (out.get(utr) ?? 0) + paise(p.credit) - paise(p.deduction));
  }
  return out;
}

/** lines: the month's Easebuzz bank credits { kind, remarks, credit, txn_date } → the ones nothing accounts for. */
export function unprovenEasebuzz(lines, payments) {
  const nets = netByUtr(payments);
  return (lines || []).filter(l => l.kind !== 'gokwik_payout' && ![...nets].some(([utr, net]) => squash(l.remarks).includes(utr) && net === paise(l.credit)));
}

/**
 * Payments the report shows as settled that the ledger has not booked, on orders it still holds as waiting for the gateway: the ledger was calculated before the
 * report was loaded, so a file made now would miss those receipts. payments: gokwik_payments of the month; entries: the month's ledger_entries; waiting: the order
 * names whose ledger row is 'awaiting_payout'. Orders held for any other reason (attention, not invoiced) have their own steps and are not counted here.
 */
export function unbookedSettlements({ payments, entries, waiting }) {
  const bare = (n) => String(n ?? '').replace(/^#/, '');
  const open = new Set((waiting || []).map(bare));
  const booked = (entries || []).filter(e => e.voucher === 'payout').map(e => `${bare(e.order_name)}|${squash(e.doc)}`);
  const out = (payments || []).filter(p => p.utr && open.has(bare(p.order_name)) && !booked.some(k => k.startsWith(`${bare(p.order_name)}|`) && k.includes(squash(p.utr))));
  return { count: out.length, amount: out.reduce((n, p) => n + paise(p.credit), 0) / 100 };
}
