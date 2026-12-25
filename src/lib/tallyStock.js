// The stock side of a month's Tally file (docs/accounting-page.md, "Stock"). Tally already gets the pieces sold and returned and the fabric bought on the
// bills; this adds what only the ERP knows, so that Tally's closing QUANTITY of each item equals the ERP's month-end count:
//   1. a Stock Journal for production: fabric used in cutting, pieces cut, issued to karigars and completed;
//   2. a second Stock Journal, "stock difference", for whatever is still left between that and the count (stock changed outside these records).
// Rupees: Tally values each item's closing stock at its Standard Cost, so the month-end rate (ERP value / ERP quantity) is set on the item in Tally.
// Pure functions, tested without a database.

export const STOCK_ITEMS = [
  { key: 'knit', name: 'KNITTED FABRIC', unit: 'KGS' },
  { key: 'shirt', name: 'Shirting Fabric', unit: 'MTR' },
  { key: 'cutting', name: 'Fabric Cutting', unit: 'Pcs' },
  { key: 'inprod', name: 'In Productioin', unit: 'Pcs' },          // spelt as the item is in his Tally
  { key: 'dress', name: 'BRUNE LADIES DRESSES', unit: 'Pcs' },
];
const q3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const r2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
const byName = Object.fromEntries(STOCK_ITEMS.map(i => [i.name, i.key]));

/** What the rest of the month's file already moves, per item: + into stock, − out of it. */
export function fileMovements(vouchers = [], books = []) {
  const net = Object.fromEntries(STOCK_ITEMS.map(i => [i.key, 0]));
  // Sales and credit notes of the order ledger: the goods lines with pieces are the dress item (tallyJson.js writes exactly these as stock).
  for (const v of vouchers) {
    if ((v.type !== 'sales' && v.type !== 'credit_note') || v.balanced === false) continue;
    for (const l of v.lines) {
      if (l.part !== 'goods' || !(Number(l.qty) > 0) || r2(l.debit - l.credit) === 0) continue;
      net.dress += (Number(l.debit) > Number(l.credit) ? 1 : -1) * Math.round(Number(l.qty));      // a sale credits the goods, a return debits them
    }
  }
  // Fabric bills (item invoices) and wholesale invoices. Entries already in Tally count too: their stock is there.
  for (const v of books) {
    if (v.balanced === false) continue;
    if (v.type === 'purchase') for (const i of v.items || []) { if (byName[i.name]) net[byName[i.name]] += Number(i.qty) || 0; }
    if (v.type === 'wholesale' && byName[v.invoice?.item]) net[byName[v.invoice.item]] -= Number(v.invoice.qty) || 0;
  }
  return Object.fromEntries(Object.entries(net).map(([k, n]) => [k, q3(n)]));
}

const lastDay = (next) => { const d = new Date(`${next}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
const journal = (month, date, kind, memo, consumed, produced) => (!consumed.length && !produced.length ? null : {
  id: `${month}|${kind}`, type: 'stock_journal', source: kind, date, number: `ERP/SJ/${month.replace('-', '')}/${kind === 'production' ? 1 : 2}`,
  memo, orders: [], lines: [], consumed, produced, debit: 0, credit: 0, balanced: true,
});

/**
 * @param opening  { knit: {qty, value}, ... } what Tally holds at the start of the month (the ERP count of the month before)
 * @param closing  the same at the end of the month
 * @param made     { usedKg, usedM, cut, issued, completed } the ERP's production records of the month
 * @returns { rows, journals, missing }
 */
export function buildStock({ month, next, opening, closing, made, vouchers = [], books = [], missing = [], firstMonth = false }) {
  if (missing.length || !opening || !closing || !made) return { rows: [], journals: [], missing: missing.length ? missing : ['the month-end stock counts'] };
  // The books' first month (October 2026) is the accountant's own: his Tally already ends it on the ERP's count, listed dresses only. All it lacks is
  // the pieces made and not listed, so it gets that one entry and nothing that would repeat his.
  if (firstMonth) {
    opening = { ...closing, dress: { ...closing.dress, qty: closing.dress.listed } };
    made = { usedKg: 0, usedM: 0, cut: 0, issued: 0, completed: 0 };
  }
  const inFile = firstMonth ? Object.fromEntries(STOCK_ITEMS.map(i => [i.key, 0])) : fileMovements(vouchers, books);
  const production = {
    knit: { out: q3(made.usedKg), in: 0 }, shirt: { out: q3(made.usedM), in: 0 },
    cutting: { out: q3(made.issued), in: q3(made.cut) }, inprod: { out: q3(made.completed), in: q3(made.issued) },
    dress: { out: 0, in: q3(made.completed) },
  };
  const rows = STOCK_ITEMS.map(item => {
    const o = opening[item.key], c = closing[item.key], p = production[item.key];
    const rated = c.qty > 0 ? c : o.qty > 0 ? o : null;
    const rate = rated ? r2(rated.value / rated.qty) : 0;
    const expected = q3(o.qty + inFile[item.key] + p.in - p.out);
    return { ...item, opening: o.qty, inFile: inFile[item.key], madeIn: p.in, usedOut: p.out, difference: q3(c.qty - expected), closing: c.qty, value: r2(c.value), rate, tallyValue: r2(c.qty * rate) };
  });
  const line = (r, qty) => ({ name: r.name, unit: r.unit, qty, rate: r.rate });
  const date = lastDay(next);
  const journals = [
    journal(month, date, 'production', `ERP stock journal · production of ${month}: fabric used, pieces cut, issued and completed`,
      rows.filter(r => r.usedOut > 0).map(r => line(r, r.usedOut)), rows.filter(r => r.madeIn > 0).map(r => line(r, r.madeIn))),
    journal(month, date, 'difference', firstMonth ? `ERP stock entry · pieces made by the end of ${month} and not yet listed for sale, not counted in the books so far`
        : `ERP stock difference · brings ${month} closing quantities to the ERP's count (stock changed outside production, bills and sales)`,
      rows.filter(r => r.difference < 0).map(r => line(r, -r.difference)), rows.filter(r => r.difference > 0).map(r => line(r, r.difference))),
  ].filter(Boolean);
  return { rows, journals, missing: [] };
}
