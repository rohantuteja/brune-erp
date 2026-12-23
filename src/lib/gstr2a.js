// The GSTR-2A file from the GST portal, read in the browser for one thing: the TCS the marketplaces filed for a month ("TCS Credit
// received"). Accepts what the portal gives: the CSV from GSTR-2A → TCS Credits → Download Documents, the GSTR-2A Excel file, or
// the zip the Excel file comes in. The file is not kept: only the month's figure is stored (tcs_filed).
import { unzip, xlsxSheets } from './xlsxRead.js';
import { MARKETPLACES } from './marketplaces.js';

const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]{3}$/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const NOT_IT = 'This is not the TCS part of GSTR-2A. On the GST portal open GSTR-2A, then TCS Credits, and press Download Documents (CSV); or download the GSTR-2A Excel file.';
const r2 = (n) => Math.round(n * 100) / 100;
const panOf = (gstin) => String(gstin ?? '').slice(2, 12);

/** "112026", "Nov-26" or "November 2026" → "2026-11"; null when it is none of these. */
export function periodMonth(s) {
  const t = String(s ?? '').trim();
  const num = /^(\d{1,2})(20\d{2})$/.exec(t);
  if (num) { const m = Number(num[1]); return m >= 1 && m <= 12 ? `${num[2]}-${String(m).padStart(2, '0')}` : null; }
  const name = /^([A-Za-z]{3,9})[\s'’-]*(\d{2}|\d{4})$/.exec(t);
  if (!name) return null;
  const m = MONTHS.indexOf(name[1].slice(0, 3).toLowerCase()) + 1;
  return m ? `${name[2].length === 2 ? `20${name[2]}` : name[2]}-${String(m).padStart(2, '0')}` : null;
}

// One CSV line. The portal ends every line with a quote that is never closed (`…,"0","`), so a line is read on its own.
function csvFields(line) {
  const out = [];
  let cell = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) { if (c !== '"') cell += c; else if (line[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cell); cell = ''; }
    else cell += c;
  }
  out.push(cell);
  return out;
}

// Columns, in the CSV and in the Excel sheet alike: GSTIN, name, period, gross, returned, net liable, integrated, central, state tax.
function rowsOf(table) {
  const rows = [];
  for (const cells of table) {
    const gstin = String(cells[0] ?? '').trim().toUpperCase();
    if (!GSTIN.test(gstin)) continue;
    const month = periodMonth(cells[2]);
    const nums = [3, 4, 5, 6, 7, 8].map(i => Number(String(cells[i] ?? '').replace(/,/g, '').trim() || 0));
    if (!month || nums.some(n => !Number.isFinite(n))) throw new Error(`A line for ${gstin} could not be read. Download the file again from the portal.`);
    const [gross, returned, net, igst, cgst, sgst] = nums;
    rows.push({ gstin, name: String(cells[1] ?? '').trim(), month, gross, returned, net, tax: r2(igst + cgst + sgst) });
  }
  return rows;
}

const isZip = (u8) => u8.length > 3 && u8[0] === 0x50 && u8[1] === 0x4b;

/** A picked file (name + bytes) → its TCS lines. Throws an Error with a plain sentence when the file is not one of the three. */
export async function readGstr2aTcs(name, bytes) {
  let u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (isZip(u8)) {
    let sheets;
    try {
      const inner = await unzip(u8, (n) => /\.xlsx$/i.test(n));          // the portal's download: a zip holding the Excel file
      if (inner.size > 1) throw new Error('the zip holds more than one Excel file');
      if (inner.size === 1) u8 = [...inner.values()][0];
      sheets = await xlsxSheets(u8);
    } catch (e) { throw new Error(`This file could not be opened (${e.message}).`); }
    const tcs = [...sheets.keys()].find(n => n.trim().toUpperCase() === 'TCS');
    if (!tcs) throw new Error(NOT_IT);
    return rowsOf(sheets.get(tcs));
  }
  const lines = new TextDecoder().decode(u8).replace(/^﻿/, '').split(/\r?\n/);
  if (!lines.slice(0, 8).some(l => /net amount liable for tcs/i.test(l))) throw new Error(NOT_IT);
  return rowsOf(lines.map(csvFields));
}

/**
 * The TCS the file shows for `month` from the marketplace the books carry it for (Myntra, told apart by its PAN, whichever state it
 * registered in). Other collectors are named, not counted: their TCS is not booked anywhere yet.
 */
export function summariseTcs(rows, month, marketplace = MARKETPLACES[0]) {
  const ofMonth = rows.filter(r => r.month === month);
  const mine = ofMonth.filter(r => panOf(r.gstin) === panOf(marketplace.ecoGstin));
  const others = new Map();
  for (const r of ofMonth.filter(r => !mine.includes(r))) {
    const o = others.get(r.gstin) ?? { gstin: r.gstin, name: r.name, amount: 0 };
    o.amount = r2(o.amount + r.tax);
    others.set(r.gstin, o);
  }
  return {
    month, count: mine.length, amount: r2(mine.reduce((s, r) => s + r.tax, 0)), net: r2(mine.reduce((s, r) => s + r.net, 0)),
    others: [...others.values()], months: [...new Set(rows.map(r => r.month))].sort(),
  };
}
