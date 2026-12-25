// Reads a supplier's tax invoice from the text of its PDF. Pure rules, no network, no AI, no paid service: the caller
// extracts the text with its position (pdf.js, as the card-statement reader does) and hands it in.
//
//   readInvoicePdf(items, { companyGstin })  → every invoice found in the file, with checks that say whether to trust it
//
// How it reads (the layouts differ between billing programs, so nothing depends on where a field sits):
//   - a GSTIN has a fixed shape and a check digit: the first one that is not ours and not the transporter's is the supplier's
//   - "Invoice No" / "Date" are found by their label, the value being the next thing to its right (or below it)
//   - the amounts are SOLVED, not located: it looks for a taxable value, a GST amount at a standard rate and a total that
//     agree with each other to within a rupee of rounding, wherever they are printed
//   - the line items are read by column: every header is a column, text goes to the column it starts under, numbers to the
//     nearest one, and a "Qty Unit" cell is split
//   - the supplier's name is the "for <name>" line above the signature, which every Indian tax invoice carries
// Every field is then checked (the GSTIN's check digit, taxable + GST = total, lines add up, quantity × rate = amount,
// billed to us, IGST vs CGST/SGST for the states involved). Anything doubtful is `review`, never silently accepted.
//
// A file can hold one invoice printed twice ("original for recipient", "duplicate for transporter"): the copies are
// recognised by supplier + invoice number and read once. An invoice that runs onto a second page is joined.

import { GST_STATES, resolveState } from './gst-states.ts';

export type TextItem = { page: number; x: number; y: number; w: number; s: string };   // y as pdf.js gives it: up from the bottom
export type ReadOptions = { companyGstin: string; today?: string };                      // today: YYYY-MM-DD, to refuse a future date
export type InvoiceLine = { description: string; hsn: string | null; qty: number | null; unit: string | null; rate: number | null; amount: number | null };
export type Check = { id: string; ok: boolean; detail: string };
export type ReadInvoice = {
  status: 'ok' | 'review' | 'unreadable';
  kind: 'goods' | 'service';                      // goods carry an HSN and quantities; services carry a SAC and only amounts (Meta, Velocity, Easebuzz ...)
  supplier: { name: string | null; name_source: 'signature' | 'header' | null; gstin: string | null; pan: string | null; state_code: string | null; state: string | null };
  buyer_gstin: string | null;
  invoice_no: string | null;
  invoice_date: string | null;                    // YYYY-MM-DD
  place_of_supply: string | null;                 // GST state name
  irn: string | null;                             // the e-invoice reference, when the invoice has one
  period: string | null;                          // the billing period as printed ("Sep'26", "01/09/2026 to 30/09/2026")
  period_from: string | null;                     // YYYY-MM-DD; a month alone is its first and last day
  period_to: string | null;
  taxable: number | null;
  tax_type: 'IGST' | 'CGST+SGST' | null;
  tax_rate: number | null;                        // per cent, the whole GST (5 for 2.5 + 2.5)
  tax: number | null;
  round_off: number | null;                       // total − taxable − tax
  total: number | null;
  lines: InvoiceLine[];
  checks: Check[];
  copies: number;                                 // how many times this invoice is printed in the file
};
export type ReadResult = { invoices: ReadInvoice[]; pages: number; problem: 'no_text' | 'no_invoice' | null };

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (s: string) => Number(String(s).replace(/,/g, ''));

// ── GSTIN ────────────────────────────────────────────────────────────────────────────────────
const GSTIN = /\b(\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b/g;
const GSTIN_HERE = /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/;
const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** A GSTIN's 15th character is a check digit over the first 14. */
export function gstinChecksumOk(g: string): boolean {
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) { const p = GSTIN_CHARS.indexOf(g[i]) * (i % 2 ? 2 : 1); sum += Math.floor(p / 36) + (p % 36); }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36] === g[14];
}
export const panOf = (g: string) => g.slice(2, 12);

// ── Dates and units ──────────────────────────────────────────────────────────────────────────
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** 04-10-2026, 4/10/26, 3-Oct-26, 03 October 2026 → 2026-10-04. Null when it is not a real date. */
export function parseInvoiceDate(s: string): string | null {
  let d: number, mo: number, y: number;
  let m = /(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(s);
  if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = /(\d{1,2})[-/. ]([A-Za-z]{3})[A-Za-z]*[-/., ]+(\d{2,4})/.exec(s))) { d = +m[1]; mo = MONTHS[m[2].toLowerCase()] ?? 0; y = +m[3]; }
  else if ((m = /([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(s))) { d = +m[2]; mo = MONTHS[m[1].toLowerCase()] ?? 0; y = +m[3]; }   // Sept. 30, 2026
  else return null;
  if (y < 100) y += 2000;
  if (!mo || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const back = new Date(`${iso}T00:00:00Z`);
  return back.getUTCDate() === d && back.getUTCMonth() + 1 === mo ? iso : null;
}

/** "01/09/2026 to 30/09/2026", "11 Sep 2026 to 10 Oct 2026", "Sep'26", "September-2026" → { from, to }. */
export function parsePeriod(raw: string): { from: string; to: string } | null {
  const parts = raw.split(/\s+(?:to|-|–)\s+/i);
  if (parts.length === 2) {
    const [a, b] = [parseInvoiceDate(parts[0]), parseInvoiceDate(parts[1])];
    if (a && b && a <= b) return { from: a, to: b };
  }
  const m = /^([A-Za-z]{3})[A-Za-z]*\.?[-'’ ]*\s*(\d{4}|\d{2})$/.exec(raw.trim());
  const mo = m ? MONTHS[m[1].toLowerCase()] : undefined;
  if (m && mo) {
    const y = m[2].length === 2 ? 2000 + +m[2] : +m[2];
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    return { from: `${y}-${String(mo).padStart(2, '0')}-01`, to: `${y}-${String(mo).padStart(2, '0')}-${String(last).padStart(2, '0')}` };
  }
  return null;
}

/** The units fabric comes in, as one spelling each: KGS, MTR, PCS; anything else as printed, upper case. */
export function normalizeUnit(u: string | null | undefined): string | null {
  const t = String(u ?? '').trim().replace(/\.$/, '');
  if (!t) return null;
  if (/^(kgs?|kilo(gram)?s?)$/i.test(t)) return 'KGS';
  if (/^(mtrs?|metres?|meters?|m)$/i.test(t)) return 'MTR';
  if (/^(pcs?|pieces?|nos?)$/i.test(t)) return 'PCS';
  return t.toUpperCase();
}

// ── Rows of text ─────────────────────────────────────────────────────────────────────────────
type Cell = { x: number; w: number; s: string };
type Row = { y: number; cells: Cell[]; text: string };

const PAGE_GAP = 100000;      // pages are stacked into one tall sheet so rows of different pages never merge

function rowsOf(items: Array<{ x: number; y: number; w: number; s: string }>): Row[] {
  const rows: Row[] = [];
  for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const s = it.s.trim();
    if (!s) continue;
    const row = rows.find(r => Math.abs(r.y - it.y) <= 3);
    const cell = { x: it.x, w: it.w, s };
    if (row) row.cells.push(cell); else rows.push({ y: it.y, cells: [cell], text: '' });
  }
  for (const r of rows) { r.cells.sort((a, b) => a.x - b.x); r.text = r.cells.map(c => c.s).join(' | '); }
  return rows;
}

/** The value printed after a label: the rest of the same cell, else the next non-empty cell to its right, else the row below. */
function valueAfter(rows: Row[], label: RegExp, accept: (v: string) => boolean = () => true, not?: RegExp): string | null {
  for (let i = 0; i < rows.length; i++) {
    const cells = rows[i].cells.map(c => c.s);
    for (let j = 0; j < cells.length; j++) {
      if (!label.test(cells[j]) || (not && not.test(cells[j]))) continue;
      const candidates: string[] = [cells[j].replace(label, '').replace(/^[\s:.\-]+/, '')];
      for (let k = j + 1; k < cells.length; k++) candidates.push(cells[k].replace(/^[\s:]+/, ''));
      if (rows[i + 1]) candidates.push(rows[i + 1].cells[0]?.s ?? '');
      for (const c of candidates) { const v = c.trim(); if (v && v !== ':' && accept(v)) return v; }
    }
  }
  return null;
}

// ── The amounts ──────────────────────────────────────────────────────────────────────────────
const AMOUNT = /(?<![\d.,])(?:\d{1,3}(?:,\d{2,3})*|\d+)\.\d{1,2}(?!\d)/g;
const GST_RATES = [0.25, 3, 5, 12, 18, 28];
export type Solved = { taxable: number; rate: number; kind: 'IGST' | 'CGST+SGST'; tax: number; total: number; round_off: number };

/**
 * Finds the taxable value, the GST and the total among every amount on the invoice: a taxable value T, a standard rate, a
 * GST amount that is T × rate (IGST, or two equal halves for CGST + SGST), and a total that is T + GST within a rupee of
 * rounding. Of the combinations that agree, the one with the least rounding wins, then the one whose taxable value sits
 * next to a "taxable / before tax" label.
 */
export function solveAmounts(text: string, extraTaxable: number[] = [], hint: 'IGST' | 'CGST+SGST' | null = null): Solved | null {
  const all = [...text.matchAll(AMOUNT)].map(m => r2(num(m[0])));
  const values = [...new Set(all)].filter(v => v >= 50);
  const taxables = [...new Set([...values, ...extraTaxable.map(r2).filter(v => v >= 50)])];       // a taxable value that is only the sum of the lines is not printed anywhere
  const count = (v: number) => all.filter(x => Math.abs(x - v) <= 0.005).length;
  const near = (v: number, tol: number) => values.find(x => Math.abs(x - v) <= tol);
  const labelled = new Set<number>();
  for (const m of text.matchAll(/(?:taxable|before\s+tax)[^\d\n]{0,40}((?:\d{1,3}(?:,\d{2,3})*|\d+)\.\d{1,2})/gi)) labelled.add(r2(num(m[1])));

  let best: (Solved & { cost: number }) | null = null;
  for (const rate of GST_RATES) {
    for (const T of taxables) {
      const tax = r2(T * rate / 100);
      const halves = rate >= 3 ? near(r2(tax / 2), 0.51) : undefined;
      const igst = near(tax, 1.01);
      const split = halves !== undefined && count(halves) >= 2;          // CGST and SGST are both printed
      const options: Array<{ kind: 'IGST' | 'CGST+SGST'; tax: number }> = [];
      if (split && hint !== 'IGST') options.push({ kind: 'CGST+SGST', tax: r2((halves as number) * 2) });
      else if (igst !== undefined) options.push({ kind: hint ?? 'IGST', tax: igst });     // the GST is printed once, as a total, whichever head it is
      for (const o of options) {
        const total = values.find(x => x > T && Math.abs(x - (T + o.tax)) <= 1.0);
        if (total === undefined) continue;
        const ro = r2(total - T - o.tax);
        const cost = Math.abs(ro) * 1000 + (labelled.has(T) ? 0 : 50) - T / 1e4;
        if (!best || cost < best.cost) best = { taxable: T, rate, kind: o.kind, tax: o.tax, total, round_off: ro, cost };
      }
    }
  }
  if (!best) return null;
  const { cost: _cost, ...solved } = best;
  return solved;
}

// ── The line items ───────────────────────────────────────────────────────────────────────────
type Col = 'desc' | 'hsn' | 'qty' | 'unit' | 'rate' | 'amount' | 'other';
const HEADER_COL: Array<[Col, RegExp]> = [
  ['desc', /description|design|particulars|item/i], ['hsn', /^(hsn|sac)/i], ['qty', /^(qty|quantity|weight|meters?|mtrs?)\b/i],
  ['unit', /^unit$/i], ['rate', /^(rate|price)$/i], ['amount', /^(amount|total)/i],
];
// a number, or a number with its unit ("10.000 kgs"): placed by where its middle is, not by where it starts
const isNumeric = (s: string) => /^[₹\d,.\-%\s]+$/.test(s) || /^[\d,]*\.?\d+\s*(kgs?|mtrs?|metres?|meters?|pcs?|nos)\.?$/i.test(s);

function lineItems(rows: Row[]): InvoiceLine[] {
  const hi = rows.findIndex(r => /description|design name|particulars/i.test(r.text) && /hsn|sac/i.test(r.text) && /amount|total/i.test(r.text) && r.cells.length >= 3);
  if (hi < 0) return [];
  const cols = rows[hi].cells.map(c => ({ left: c.x, mid: c.x + c.w / 2, col: (HEADER_COL.find(([, re]) => re.test(c.s))?.[0] ?? 'other') as Col }));
  const colOf = (c: Cell): Col => {
    if (!isNumeric(c.s)) {      // text sits under the header where it starts (a left-aligned description, a colour, a unit)
      const under = [...cols].filter(h => h.left <= c.x + 3).sort((a, b) => b.left - a.left)[0];
      if (under) return under.col;
    }
    const mid = c.x + c.w / 2;
    return [...cols].sort((a, b) => Math.abs(a.mid - mid) - Math.abs(b.mid - mid))[0].col;
  };
  const hsnHead = cols.find(h => h.col === 'hsn');
  const items: Array<Partial<Record<Col, string>>> = [];
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i];
    if (/^(total|grand total|remark|payment status|add |less |igst|cgst|sgst|r\/o|round|hsn\/sac|tax rate|tax analysis|amount chargeable)/i.test(r.cells[0].s)) break;
    const hsnCell = r.cells.find(c => /^\d{4,8}$/.test(c.s));
    const isItem = /^\d+\.?$/.test(r.cells[0].s) || !!hsnCell;
    // The description is whatever sits between the serial number and the HSN (headers are often centred over a left-aligned
    // description, so where the header sits says little about where the text starts); without an HSN, the first text.
    const afterSerial = /^\d+\.?$/.test(r.cells[0].s) ? r.cells.slice(1) : r.cells;
    const before = isItem && hsnCell ? afterSerial.filter(c => c.x < hsnCell.x) : [];
    // (a service invoice puts the SAC first and the description after it)
    const descCells = !isItem ? [] : before.length ? before : afterSerial.filter(c => !isNumeric(c.s)).slice(0, 1);
    const row: Partial<Record<Col, string>> = {};
    for (const c of r.cells) {
      const left = !isItem && !isNumeric(c.s) && hsnHead && c.x + c.w / 2 < hsnHead.mid;     // a continuation line of the description
      const col: Col = descCells.includes(c) || left ? 'desc' : colOf(c);
      row[col] = `${row[col] ?? ''} ${c.s}`.trim();
    }
    if (isItem) items.push(row);
    else if (items.length && row.desc && !row.amount) items[items.length - 1].desc = `${items[items.length - 1].desc ?? ''} ${row.desc}`;
  }
  return items.map(it => {
    const qtyCell = it.qty ?? '';
    const qty = /[\d,]*\.?\d+/.exec(qtyCell)?.[0];
    const unitWord = /(kgs?|mtrs?|metres?|meters?|pcs?)\b/i.exec(qtyCell)?.[1] ?? it.unit ?? null;
    const money = (s?: string) => { const m = /[\d,]*\.?\d+/.exec(s ?? ''); return m ? num(m[0]) : null; };
    return {
      description: (it.desc ?? '').replace(/\s+\d+\.\d\d$/, '').replace(/\s+/g, ' ').trim(),
      hsn: /\d{4,8}/.exec(it.hsn ?? '')?.[0] ?? null,
      qty: qty ? num(qty) : null, unit: normalizeUnit(unitWord), rate: money(it.rate), amount: money(it.amount),
    };
  });
}

// ── The supplier's name ──────────────────────────────────────────────────────────────────────
const NOT_A_NAME = /\b(the|any|all|this|that|your|goods|payment|delivery|each|every|you|us|office|use|recipient|transporter|customer)\b/i;
const SUFFIX = /\b(pvt|private|limited|ltd|llp|inc|corporation)\b/i;
function supplierName(rows: Row[], companyWords: RegExp, supplierGstin: string | null): { name: string; source: 'signature' | 'header' } | null {
  // "for CHANDRA FASHION" above the signature. Of several, the one that ends like a company's name ("... Limited"); else the last.
  const signed: string[] = [];
  for (const r of rows) for (const c of r.cells) {
    const m = /^for[,.]?\s+([A-Za-z0-9][A-Za-z0-9\s&.,'()\-]{2,60})$/i.exec(c.s);
    if (m && !NOT_A_NAME.test(m[1]) && !companyWords.test(m[1]) && m[1].trim().split(/\s+/).length <= 7) signed.push(m[1].trim().replace(/[.,]+$/, ''));
  }
  const found = signed.find(n => SUFFIX.test(n)) ?? signed[signed.length - 1];
  if (found) return { name: found, source: 'signature' };
  // else a line of the header above the supplier's own GSTIN that looks like a business name
  const gi = supplierGstin ? rows.findIndex(r => r.text.includes(supplierGstin)) : -1;
  const head = rows.slice(0, gi < 0 ? 6 : Math.max(gi, 1));
  const noise = /^(tax\s+)?invoice$|^original|^duplicate|^triplicate|^\(?(original|duplicate)|copy|^!!|^gstin|^shop|^plot|^phone|^mobile|^tel|^e-?mail|^pan|^cin|^msme|^bill of supply|^page|^bill(ed)?\s*to|^invoice\s*to|^ship(ped)?\s*to|^address|^postpaid|^invoice date|^date/i;
  const looksLikeName = (t: string) => /^[A-Za-z][A-Za-z0-9 &.,'()\-]{3,60}$/.test(t) && !noise.test(t) && !companyWords.test(t) && !/bank/i.test(t);
  const single = (r: Row) => (r.cells.length === 1 ? r.cells[0].s : '');
  const SUFFIX_ONLY = /^(pvt\.?|private|ltd\.?|limited|llp)(\s+(pvt\.?|private|ltd\.?|limited))*$/i;
  // a name broken over two lines ("GOKWIK COMMERCE SOLUTIONS" / "PVT LTD") is one name
  for (let i = 0; i < head.length; i++) {
    const t = single(head[i]);
    if (t && SUFFIX_ONLY.test(t) && i > 0 && single(head[i - 1]) && looksLikeName(single(head[i - 1]))) return { name: `${single(head[i - 1])} ${t}`.replace(/,+$/, ''), source: 'header' };
  }
  const company = head.map(single).find(t => t && looksLikeName(t) && SUFFIX.test(t) && !SUFFIX_ONLY.test(t));
  if (company) return { name: company.replace(/,+$/, ''), source: 'header' };
  const first = head.map(single).find(t => t && /^[A-Z]/.test(t) && looksLikeName(t));
  return first ? { name: first.replace(/,+$/, ''), source: 'header' } : null;
}

// ── One invoice ──────────────────────────────────────────────────────────────────────────────
type Found = { gstin: string; valid: boolean };
function gstinsOf(rows: Row[], company: string): { supplier: Found | null; buyerIsUs: boolean } {
  let supplier: Found | null = null, buyerIsUs = false;
  for (const r of rows) {
    for (const m of r.text.matchAll(GSTIN)) {
      const g = m[1];
      if (g === company) { buyerIsUs = true; continue; }
      if (/transport|carrier|logistic/i.test(r.text)) continue;
      if (!supplier) supplier = { gstin: g, valid: gstinChecksumOk(g) };
    }
  }
  return { supplier, buyerIsUs };
}

// Goods carry an HSN, services a SAC, and a SAC always starts with 99: so the codes say which an invoice is (an airline or a telecom bill
// labels its SAC "HSN"). Without a code on the page, the word SAC without HSN is the hint.
function kindOf(rows: Row[], text: string): ReadInvoice['kind'] {
  const codes = [
    ...rows.filter(r => r.cells.some(c => /^\d[\d,]*\.\d{1,2}$/.test(c.s))).flatMap(r => r.cells.filter(c => /^\d{6,8}$/.test(c.s)).map(c => c.s)),
    ...[...text.matchAll(/\b(?:HSN|SAC)\s*:?\s*(\d{4,8})\b/gi)].map(m => m[1]),
  ];
  if (codes.length) return codes.every(c => c.startsWith('99')) ? 'service' : 'goods';
  return /\bSAC\b/.test(text) && !/\bHSN\b/.test(text) ? 'service' : 'goods';
}

const money = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function readOne(items: Array<{ x: number; y: number; w: number; s: string }>, opts: ReadOptions): ReadInvoice {
  const rows = rowsOf(items);
  const text = rows.map(r => r.text).join('\n');
  const company = opts.companyGstin;
  const companyWords = /rethought/i;
  const { supplier, buyerIsUs: byGstin } = gstinsOf(rows, company);
  // Some invoices (Google's) print the buyer's PAN and state code instead of the GSTIN: PAN + state code is the GSTIN's body, and the
  // GST appears in GSTR-2B against it. Our PAN on its own is not enough.
  const ourPan = panOf(company), ourState = company.slice(0, 2);
  const byPan = !byGstin && new RegExp(`\\b${ourPan}\\b`).test(text) && new RegExp(`state\\s*code\\s*:?\\s*${ourState}\\b`, 'i').test(text);
  const buyerIsUs = byGstin || byPan;

  const invoice_no = valueAfter(rows, /^(tax\s+)?invoice\s*(no|number|#)\.?\s*:?/i, v => !/^(date|dated|gr|l\.?r|e-?way|ack|irn)/i.test(v) && v.length <= 40, /date/i)
    ?? valueAfter(rows, /^bill\s*(no|number)\.?\s*:?/i, v => v.length <= 40);
  const dateRaw = [/^(invoice\s*date|date\s*of\s*invoice|bill\s*date)\s*:?/i, /^dated\s*:?/i, /^date\b\s*:?/i]
    .map(re => valueAfter(rows, re, v => parseInvoiceDate(v) !== null)).find(Boolean) ?? null;
  const invoice_date = dateRaw ? parseInvoiceDate(dateRaw) : null;
  const posRaw = valueAfter(rows, /^place\s*of\s*supply\s*:?/i);
  const pos = posRaw ? resolveState({ name: posRaw.replace(/\s*\(\d+\)\s*$/, ''), code: /\((\d{2})\)/.exec(posRaw)?.[1] ?? null }) : null;
  const irn = /\b[0-9a-f]{64}\b/i.exec(text)?.[0] ?? null;
  const period = valueAfter(rows, /^(invoice|service|billing|bill|statement)\s*period\s*:?/i, v => parsePeriod(v) !== null)
    ?? (/processed\s+for\s+the\s+month\s*~?[\s\S]{0,700}?\b([A-Za-z]{3,9}\s*-\s*\d{4})\b/i.exec(text)?.[1] ?? null);   // Easebuzz: "Transactions processed for the Month ~" and, a line below, "- September-2026"
  const span = period ? parsePeriod(period) : null;

  const kind = kindOf(rows, text);
  // A service invoice is booked from its totals. Its lines are kept only when they are a plain table of SAC, description and
  // amount (Velocity's); a campaign list or a free-form table (Meta's) is not read as lines.
  const rawLines = lineItems(rows);
  const lines = kind === 'service' && !rawLines.every(l => l.hsn) ? [] : rawLines;
  const lineSum = r2(lines.reduce((t, l) => t + (l.amount ?? 0), 0));
  // An invoice that names only IGST, or only CGST and SGST, has said which it is; one that lists all three columns (with dashes) has not.
  const hasIgst = /\bIGST\b|\bIntegrated\s+GST/i.test(text), hasSplit = /\b(CGST|SGST)/i.test(text);
  const solved = solveAmounts(text, lines.length ? [lineSum] : [], hasIgst && !hasSplit ? 'IGST' : hasSplit && !hasIgst ? 'CGST+SGST' : null);
  const name = supplierName(rows, companyWords, supplier?.gstin ?? null);
  const stateCode = supplier ? supplier.gstin.slice(0, 2) : null;
  const state = stateCode ? GST_STATES.find(s => s.code === stateCode)?.name ?? null : null;

  // ── the checks ──
  const checks: Check[] = [];
  const add = (id: string, ok: boolean, detail: string) => checks.push({ id, ok, detail });
  add('supplier_gstin', !!supplier && supplier.valid, !supplier ? 'no supplier GSTIN found' : supplier.valid ? `${supplier.gstin} is a valid GSTIN (${state ?? 'state ' + stateCode})` : `${supplier.gstin} fails the GSTIN check digit: misprinted or misread`);
  add('billed_to_us', buyerIsUs, byGstin ? 'billed to our GSTIN' : byPan ? `billed to our PAN with state code ${ourState} (no GSTIN is printed: the GST is claimed from GSTR-2B)` : 'neither our GSTIN nor our PAN is on the invoice: it may be addressed to someone else');
  add('invoice_number', !!invoice_no, invoice_no ? `invoice ${invoice_no}` : 'no invoice number found');
  const future = invoice_date && opts.today && invoice_date > opts.today;
  add('invoice_date', !!invoice_date && !future, !invoice_date ? 'no valid invoice date found' : future ? `${invoice_date} is in the future` : `dated ${invoice_date}`);
  add('amounts', !!solved, solved ? `${money(solved.taxable)} + ${solved.kind} ${solved.rate}% ${money(solved.tax)} = ${money(solved.total)}${solved.round_off ? ` (round-off ${money(solved.round_off)})` : ''}` : 'could not find a taxable value, GST and total that agree');
  if (solved) {
    const supplyState = pos?.code ?? company.slice(0, 2);
    const wantsIgst = !!stateCode && stateCode !== supplyState;
    const fits = !stateCode || (wantsIgst === (solved.kind === 'IGST'));
    add('tax_type', fits, fits ? `${solved.kind} fits supply from ${state ?? stateCode} to ${pos?.name ?? 'the buyer\'s state'}` : `${solved.kind} charged, but supply from ${state ?? stateCode} to ${pos?.name ?? 'the buyer\'s state'} needs ${wantsIgst ? 'IGST' : 'CGST + SGST'}`);
    if (lines.length) {
      const sum = r2(lines.reduce((s, l) => s + (l.amount ?? 0), 0));
      add('lines_total', Math.abs(sum - solved.taxable) <= 1, Math.abs(sum - solved.taxable) <= 1 ? `the lines add up to ${money(sum)}` : `the lines add up to ${money(sum)} but the taxable value is ${money(solved.taxable)}`);
    }
  }
  const counted = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.qty !== null && l.rate !== null && l.amount !== null);
  if (counted.length) {
    const bad = counted.filter(({ l }) => Math.abs(l.qty! * l.rate! - l.amount!) > Math.max(1, l.amount! * 0.005));
    add('line_math', bad.length === 0, bad.length === 0 ? 'every line: quantity × rate = amount' : `line ${bad.map(b => b.i + 1).join(', ')}: quantity × rate does not equal the amount`);
  } else if (kind === 'goods') add('line_items', false, lines.length ? 'the lines have no quantity and rate to check' : 'no line items found');
  // a service invoice (Meta, Velocity, a gateway fee) is booked from its totals: no quantities to check, and its lines are optional

  // unreadable: neither a supplier nor an invoice number could be found. review: something was found but a check failed. ok: every check passed.
  const status: ReadInvoice['status'] = !supplier && !invoice_no ? 'unreadable' : checks.every(c => c.ok) ? 'ok' : 'review';
  return {
    status, kind,
    supplier: { name: name?.name ?? null, name_source: name?.source ?? null, gstin: supplier?.gstin ?? null, pan: supplier ? panOf(supplier.gstin) : null, state_code: stateCode, state },
    buyer_gstin: buyerIsUs ? company : null,
    invoice_no, invoice_date, place_of_supply: pos?.name ?? null, irn, period, period_from: span?.from ?? null, period_to: span?.to ?? null,
    taxable: solved?.taxable ?? null, tax_type: solved?.kind ?? null, tax_rate: solved?.rate ?? null, tax: solved?.tax ?? null, round_off: solved?.round_off ?? null, total: solved?.total ?? null,
    lines, checks, copies: 1,
  };
}

// ── Shopify's bill ───────────────────────────────────────────────────────────────────────────
// Shopify Commerce Singapore bills from abroad: "Bill #606552533", no Indian GSTIN (its 9921SGP29003OS0 is a foreign supplier's
// number, not the usual shape), no GST line, dated by its billing cycle. The category amounts must add up to the total.
const SHOPIFY = /Shopify\s+Commerce\s+Singapore/i;

function readShopify(rows: Row[], opts: ReadOptions): ReadInvoice {
  const text = rows.map(r => r.cells.map(c => c.s).join(' ')).join('\n');
  const invoice_no = /Bill\s*#\s*(\d{6,})/i.exec(text)?.[1] ?? null;
  // "Billing cycle" heads a column: its date is the one printed below it, not the "Paid on" date beside it
  let cycle: string | null = null;
  rows.forEach((r, i) => {
    const label = r.cells.find(c => /^Billing\s+cycle$/i.test(c.s));
    if (label && !cycle) cycle = rows.slice(i + 1, i + 3).flatMap(n => n.cells).find(c => Math.abs(c.x - label.x) < 20 && parseInvoiceDate(c.s))?.s ?? null;
  });
  const invoice_date = cycle ? parseInvoiceDate(cycle) : null;
  const amount = (label: string) => { const m = new RegExp(`(?:^|\\n)${label}[^\\n]*?₹\\s*([\\d,]+\\.\\d{2})`).exec(text); return m ? num(m[1]) : null; };
  const total = amount('Total(?!\\s+due)');
  const parts = ['Apps', 'Transaction fees', 'Messaging', 'Subscription', 'Shipping', 'Credit'].map(amount).filter((n): n is number => n !== null);
  const sum = r2(parts.reduce((t, n) => t + n, 0));
  const us = text.includes(opts.companyGstin);
  const future = !!invoice_date && !!opts.today && invoice_date > opts.today;
  const checks: Check[] = [
    { id: 'billed_to_us', ok: us, detail: us ? 'billed to our GSTIN' : 'our GSTIN is not on the bill: it may be addressed to someone else' },
    { id: 'invoice_number', ok: !!invoice_no, detail: invoice_no ? `bill ${invoice_no}` : 'no bill number found' },
    { id: 'invoice_date', ok: !!invoice_date && !future, detail: invoice_date ? `dated ${invoice_date}` : 'no billing cycle date found' },
    { id: 'amounts', ok: total !== null && Math.abs(sum - total) <= 0.01 && !/\b[IC]GST\b\s*[(:₹\d]/.test(text),
      detail: total === null ? 'no total found' : Math.abs(sum - total) <= 0.01 ? `the sections add up to ${money(total)}, with no GST charged` : `the sections add up to ${money(sum)} but the total is ${money(total)}` },
  ];
  return {
    status: checks.every(c => c.ok) ? 'ok' : 'review', kind: 'service',
    supplier: { name: 'Shopify Commerce Singapore', name_source: 'header', gstin: null, pan: null, state_code: null, state: null },
    buyer_gstin: us ? opts.companyGstin : null,
    invoice_no, invoice_date, place_of_supply: null, irn: null, period: null, period_from: null, period_to: null,
    taxable: total, tax_type: null, tax_rate: total === null ? null : 0, tax: total === null ? null : 0, round_off: total === null ? null : 0, total,
    lines: [], checks, copies: 1,
  };
}

// ── A whole file ─────────────────────────────────────────────────────────────────────────────
/** The page's own supplier GSTIN and invoice number: what tells one invoice from the next, and a copy from a continuation. */
function headerOf(rows: Row[], opts: ReadOptions): { gstin: string | null; no: string | null } {
  const { supplier } = gstinsOf(rows, opts.companyGstin);
  const no = valueAfter(rows, /^(tax\s+)?invoice\s*(no|number|#)\.?\s*:?/i, v => !/^(date|dated|gr|l\.?r|e-?way|ack|irn)/i.test(v) && v.length <= 40, /date/i);
  return { gstin: supplier?.gstin ?? null, no };
}

/** "Page 2 of 3": a page that says it is the second or later page of its invoice. */
function isLaterPage(rows: Row[]): boolean {
  for (const r of rows) {
    if (!/page/i.test(r.text)) continue;
    for (const c of r.cells) {
      const m = /^(?:page\s*:?\s*)?(\d+)\s+of\s+(\d+)$/i.exec(c.s);
      if (m && +m[1] >= 2 && +m[2] >= +m[1]) return true;
    }
  }
  return false;
}

export function readInvoicePdf(items: TextItem[], opts: ReadOptions): ReadResult {
  const pages = items.length ? Math.max(...items.map(i => i.page)) : 0;
  if (!items.some(i => i.s.trim())) return { invoices: [], pages, problem: 'no_text' };

  if (items.some(i => SHOPIFY.test(i.s))) {
    const stacked = items.map(it => ({ x: it.x, y: it.y - (it.page - 1) * PAGE_GAP, w: it.w, s: it.s, page: 1 }));
    return { invoices: [readShopify(rowsOf(stacked), opts)], pages, problem: null };
  }

  // Group the pages into invoices: a page that names the same supplier and number as the invoice before it is a copy of
  // it (read once, counted); a page with no supplier or no number is the next page of the invoice before it.
  type Doc = { key: string; pages: number[]; copies: number };
  const docs: Doc[] = [];
  const byPage = new Map<number, TextItem[]>();
  for (const it of items) (byPage.get(it.page) ?? byPage.set(it.page, []).get(it.page)!).push(it);
  for (const p of [...byPage.keys()].sort((a, b) => a - b)) {
    const pageRows = rowsOf(byPage.get(p)!);
    const h = headerOf(pageRows, opts);
    const key = h.gstin && h.no ? `${h.gstin}|${h.no}` : '';
    const last = docs[docs.length - 1];
    if (last && isLaterPage(pageRows)) { last.pages.push(p); continue; }       // "Page 2 of 2" repeats the header but is not a copy
    if (key && last && last.key === key) { last.copies++; continue; }
    if (!key && last) { last.pages.push(p); continue; }
    docs.push({ key, pages: [p], copies: 1 });
  }

  const invoices = docs.map(d => {
    const stacked = d.pages.flatMap((p, n) => byPage.get(p)!.map(it => ({ x: it.x, y: it.y - n * PAGE_GAP, w: it.w, s: it.s })));
    return { ...readOne(stacked, opts), copies: d.copies };
  });
  const real = invoices.filter(i => i.status !== 'unreadable' || i.supplier.gstin || i.invoice_no);
  return real.length ? { invoices: real, pages, problem: null } : { invoices: [], pages, problem: 'no_invoice' };
}
