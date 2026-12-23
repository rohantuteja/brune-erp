// The month-end journals the accountant books by hand every month (his September Day Book: #100 and #300931 the GST ledgers into `GST Credit Ledger UP`, #300927 rent, #300928 salary,
// #300929 directors' salary), made by the ERP from what it already holds so the books need nobody's hand (owner, 19 Nov 2026: "end to end accounting").
//
//   GST output   Dr IGST OUTPUT UP / CGST Output UP / SGST Output UP (what the month's sales and returns left on them) / Cr GST Credit Ledger UP, rounded to the rupee, the paise on ROUND OFF.
//   GST input    Dr GST Credit Ledger UP / Cr IGST Input UP / CGST Input UP / SGST Input UP (what the month's bills, payouts and corrections left on them), the same way.
//   Directors    Dr Director Salary / Cr each director's payable: ₹50,000 each, every month of his year (his Trial Balance: ₹3,00,000 each over the six months).
//   Staff salary Dr Salary Expenses / Cr Salary Payable: a month's salary is what the bank shows paid to Salary Payable from the 25th of the month to the 24th of the next (advances at the
//                month end, then the payments of the first weeks: checked to the rupee against the accountant's books for September to November), or a figure the owner gives.
//   Rent         Dr Rent Sector 63 Noida / Cr Rent Payable: ₹18,000 a month, the amount of his September journal #300927 and of the Rent Payable he closed September with (the
//                landlord's payment of 6 Sep, ₹25,512, was ₹18,000 rent + ₹7,512 electricity; October's, ₹30,724, is read the same way by `buildBooks`). `app_settings.rent_monthly`
//                replaces the figure if the lease changes.
// The GST journals are worked out from the vouchers of the month themselves (`accountTotals`), so the ledgers they clear end the month at zero in Tally.
// Pure functions, tested without a database.
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const shift = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

export const MONTH_END = {
  gstCredit: 'GST Credit Ledger UP', roundOff: 'ROUND OFF',
  outputs: ['IGST OUTPUT UP', 'CGST Output UP', 'SGST Output UP'],
  inputs: ['IGST Input  UP', 'CGST Input UP', 'SGST Input UP'],
  directors: { expense: 'Director Salary', payables: [{ account: 'Director Salary Payable- Rohan Tuteja', amount: 50000 }, { account: 'Director Salary Payable- Adrija Halder', amount: 50000 }] },
  salary: { expense: 'Salary Expenses', payable: 'Salary Payable', bucket: 'Salary Payable', fromDay: 25, toDay: 24 },
  rent: { expense: 'Rent Sector 63 Noida', payable: 'Rent Payable', monthly: 18000 },
};

const journal = (id, source, date, number, memo, lines) => {
  const debit = r2(lines.reduce((s, l) => s + l.debit, 0)), credit = r2(lines.reduce((s, l) => s + l.credit, 0));
  return { id, type: 'journal', source, date, number, memo, billRefs: [], lines, debit, credit, balanced: Math.abs(debit - credit) < 0.005 };
};

/** A set of lines on one side and the credit ledger on the other, rounded to the rupee: the paise go to ROUND OFF on whichever side is short. */
function gstSide(rows, creditLedgerIsDebit) {
  const total = r2(rows.reduce((s, r) => s + r.amount, 0)), whole = Math.round(total), diff = r2(whole - total);
  const lines = rows.map(r => creditLedgerIsDebit ? { account: r.account, debit: 0, credit: r.amount } : { account: r.account, debit: r.amount, credit: 0 });
  lines.push(creditLedgerIsDebit ? { account: MONTH_END.gstCredit, debit: whole, credit: 0 } : { account: MONTH_END.gstCredit, debit: 0, credit: whole });
  const dr = lines.reduce((s, l) => s + l.debit, 0), cr = lines.reduce((s, l) => s + l.credit, 0), gap = r2(dr - cr);
  if (Math.abs(gap) > 0.004) lines.push(gap > 0 ? { account: MONTH_END.roundOff, debit: 0, credit: gap } : { account: MONTH_END.roundOff, debit: -gap, credit: 0 });
  return { lines, total, whole, diff };
}

/**
 * @param { from, next, totals }  totals: { account: { debit, credit } } of every voucher in the file (order ledger + bills + bank + card)
 * @param salaryNext   the bank payments to Salary Payable in the first 15 days of the next month [{ txn_date, debit }]
 * @param salaryOverride { 'YYYY-MM': amount }   rentMonthly  number   directors  [{ account, amount }] (default: the table above)
 * @returns { journals, missing: [text], notes: [text] }
 */
export function salaryWindow(from, next) {
  return { from: `${from.slice(0, 7)}-${MONTH_END.salary.fromDay}`, to: `${next.slice(0, 7)}-${MONTH_END.salary.toDay}` };
}

export function monthEndJournals({ from, next, totals = {}, salaryNext = [], salaryOverride = {}, rentMonthly = null, directors = MONTH_END.directors.payables, bankCoveredTo = null }) {
  const month = from.slice(0, 7), last = shift(next, -1), ym = month.replace('-', '').slice(2);
  const out = [], missing = [], notes = [];
  const net = (a, side) => r2(side === 'credit' ? (totals[a]?.credit || 0) - (totals[a]?.debit || 0) : (totals[a]?.debit || 0) - (totals[a]?.credit || 0));

  // GST: what the month's sales left on the output ledgers, and what its purchases left on the input ledgers, set against the credit ledger.
  const outRows = MONTH_END.outputs.map(account => ({ account, amount: net(account, 'credit') })).filter(r => r.amount > 0.004);
  for (const a of MONTH_END.outputs) if (net(a, 'credit') < -0.004) notes.push(`${a} is a debit balance of ${-net(a, 'credit')} this month (returns above sales): left as it is.`);
  if (outRows.length) {
    const s = gstSide(outRows, false);
    out.push(journal(`gstout|${month}`, 'GST output set against the credit ledger', last, `ERP/GS/2627/OUT${ym}`, `Output GST of ${month} (${outRows.map(r => `${r.account} ${r.amount}`).join(', ')}) transferred to ${MONTH_END.gstCredit}`, s.lines));
  }
  const inRows = MONTH_END.inputs.map(account => ({ account, amount: net(account, 'debit') })).filter(r => r.amount > 0.004);
  for (const a of MONTH_END.inputs) if (net(a, 'debit') < -0.004) notes.push(`${a} is a credit balance of ${-net(a, 'debit')} this month: left as it is.`);
  if (inRows.length) {
    const s = gstSide(inRows, true);
    out.push(journal(`gstin|${month}`, 'GST input set against the credit ledger', last, `ERP/GS/2627/INP${ym}`, `Input GST of ${month} (${inRows.map(r => `${r.account} ${r.amount}`).join(', ')}) transferred to ${MONTH_END.gstCredit}`, s.lines));
  }

  // The directors: a fixed ₹50,000 each, as in every month of his year.
  const dsum = r2(directors.reduce((s, d) => s + d.amount, 0));
  out.push(journal(`directors|${month}`, "directors' salary", last, `ERP/SL/2627/DIR${ym}`, `Directors' salary for ${month}`, [{ account: MONTH_END.directors.expense, debit: dsum, credit: 0 }, ...directors.map(d => ({ account: d.account, debit: 0, credit: d.amount }))]));

  // Staff salary: the override, else what the bank paid from the 25th of the month to the 24th of the next.
  const paid = r2(salaryNext.reduce((s, l) => s + Number(l.debit || 0), 0));
  const over = Number(salaryOverride?.[month]) || 0;
  const salary = over || paid;
  const win = salaryWindow(from, next);
  const day = (d) => `${Number(d.slice(8, 10))} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(d.slice(5, 7)) - 1]}`;
  if (salary > 0) out.push(journal(`salary|${month}`, 'staff salary', last, `ERP/SL/2627/SAL${ym}`, over ? `Salary for ${month} (the amount the owner gave)` : `Salary for ${month}: ${salaryNext.length} payment${salaryNext.length === 1 ? '' : 's'} made from ${day(win.from)} to ${day(win.to)}`,
    [{ account: MONTH_END.salary.expense, debit: salary, credit: 0 }, { account: MONTH_END.salary.payable, debit: 0, credit: salary }]));
  else missing.push(`Salary for ${month}: no payment to Salary Payable from ${day(win.from)} to ${day(win.to)} is in the bank lines. Upload the bank statement up to ${day(win.to)} and the ERP takes the payments from it.`);
  if (!over && salary > 0 && bankCoveredTo && bankCoveredTo < win.to) notes.push(`Salary for ${month}: the bank statement runs to ${day(bankCoveredTo)}; a salary paid up to ${day(win.to)} would still be added.`);

  // Rent: the monthly rent of his own September journal, unless the lease changed (`app_settings.rent_monthly`).
  const rent = Number(rentMonthly) || MONTH_END.rent.monthly;
  out.push(journal(`rent|${month}`, 'rent', last, `ERP/RN/2627/RNT${ym}`, `Rent for ${month}`, [{ account: MONTH_END.rent.expense, debit: rent, credit: 0 }, { account: MONTH_END.rent.payable, debit: 0, credit: rent }]));
  if (!Number(rentMonthly)) notes.push(`Rent for ${month}: ${rent.toLocaleString('en-IN')} a month, the figure of the accountant's September rent journal (#300927).`);
  return { journals: out, missing, notes };
}
