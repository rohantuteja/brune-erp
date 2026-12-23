// The GST TCS Myntra filed for a month (GSTR-2A, TCS Credits), read once a month from the file uploaded on the Accounting page (gstr2a.js;
// table tcs_filed, migration 067).
// Myntra files 0.5% of what it packed in the month less what it marked returned or RTO in the month, by its own dates. The ERP cannot reproduce
// that order by order (its returns are dated when the parcel is received), so the filed figure is the truth. The order ledger keeps what the
// payouts actually deducted; one journal in the Tally file books the difference, so the month's TCS ledger ends on exactly the filed figure.

export const TCS_FROM = '2026-11';                       // October was entered by the accountant by hand
export const TCS_CONTROL = 'Myntra receivable (order control)';
const TCS = /tax collected at source/i;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** 'YYYY-MM' → the financial year's TCS ledger, as the order ledger names it. */
export function tcsLedgerOf(month) {
  const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7)), from = m >= 4 ? y : y - 1;
  const two = (n) => String(n % 100).padStart(2, '0');
  return `Tax Collected at source ${two(from)}-${two(from + 1)}`;
}

/** What the order ledger already books as TCS in the month (the payouts' deductions, net of what they gave back). */
export const tcsBooked = (entries) => r2((entries || []).filter(e => TCS.test(String(e.account))).reduce((s, e) => s + Number(e.debit || 0) - Number(e.credit || 0), 0));

/** The journal that brings the month's TCS to the filed figure, or null when there is nothing to book. `next` is the first day of the next month. */
export function tcsVoucher({ month, next, filed, booked }) {
  if (filed == null) return null;
  const diff = r2(filed - booked);
  if (Math.abs(diff) < 0.005) return null;
  const amount = Math.abs(diff), ledger = tcsLedgerOf(month), [dr, cr] = diff > 0 ? [ledger, TCS_CONTROL] : [TCS_CONTROL, ledger];
  const money = (n) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return {
    id: `tcs|${month}`, type: 'journal', source: 'Myntra TCS as filed', date: new Date(Date.parse(`${next}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10),
    number: `ERP/TC/${ledger.slice(-5).replace('-', '')}/${month.slice(5, 7)}`,
    memo: `TCS Myntra filed for the month (GSTR-2A ₹${money(filed)}), less ₹${money(booked)} already booked from its payouts`,
    billRefs: [], lines: [{ account: dr, debit: amount, credit: 0 }, { account: cr, debit: 0, credit: amount }], debit: amount, credit: amount, balanced: true,
  };
}
