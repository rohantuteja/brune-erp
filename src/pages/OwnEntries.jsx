import { useState } from 'react';
import { X, Plus } from 'lucide-react';
import { wholesaleInvoice, wholesaleLines, WHOLESALE } from '../lib/manualEntries';
import { localToday } from '../lib/constants';

// Accounting page: the owner's own entries for the month (journals, wholesale sale invoices) and the bills left to the accountant.
// What is added here goes into the month's Tally file and its month-end totals; docs/accounting-page.md.

const field = 'h-8 border border-stone-300 rounded-md px-2 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-stone-900 focus:border-transparent';
const btn = 'inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded-md border border-stone-300 bg-white hover:border-stone-500 disabled:opacity-50';
const btnDark = 'inline-flex items-center gap-1 h-8 px-3 text-xs rounded-md bg-stone-900 text-white hover:bg-stone-700 disabled:opacity-40';
const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d) => String(d).slice(0, 10);
const emptyLine = () => ({ account: '', debit: '', credit: '' });

function EntryRow({ v, onUpdate, busy }) {
  const [asking, setAsking] = useState(false);
  return (
    <li className="px-3 sm:px-4 py-2 flex flex-wrap items-start gap-x-3 gap-y-1">
      <span className="text-xs tabular-nums text-stone-700 w-20 shrink-0">{v.date}</span>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-stone-900 break-words">{v.type === 'wholesale' ? `Wholesale invoice ${v.number} · ${v.party}` : `${v.number} · ${v.memo}`}</div>
        <div className="text-[11px] text-stone-500">{v.lines.map(l => `${l.debit ? 'Dr' : 'Cr'} ${l.account} ${money(l.debit || l.credit)}`).join(' · ')}</div>
      </div>
      <label className="inline-flex items-center gap-1 text-[11px] text-stone-600"><input type="checkbox" checked={v.inTally} disabled={busy} onChange={e => onUpdate(v.entryId, { inTally: e.target.checked })} />Already in Tally (leave out of the file)</label>
      {asking
        ? <span className="inline-flex items-center gap-1 text-[11px] text-stone-700">Remove this entry?<button type="button" className={btn} disabled={busy} onClick={() => onUpdate(v.entryId, { void: true })}>Remove</button><button type="button" className={btn} onClick={() => setAsking(false)}>Keep</button></span>
        : <button type="button" className="p-1 text-stone-400 hover:text-red-700" aria-label={`Remove ${v.number}`} onClick={() => setAsking(true)}><X className="w-3.5 h-3.5" /></button>}
    </li>
  );
}

function JournalForm({ month, ledgerNames, onSave, onClose, busy }) {
  const [date, setDate] = useState(() => defaultDay(month));
  const [narration, setNarration] = useState('');
  const [lines, setLines] = useState([emptyLine(), emptyLine()]);
  const set = (i, patch) => setLines(ls => ls.map((l, j) => j === i ? { ...l, ...patch } : l));
  const known = new Set(ledgerNames);
  const used = lines.filter(l => l.account || l.debit || l.credit);
  const dr = used.reduce((s, l) => s + (Number(l.debit) || 0), 0), cr = used.reduce((s, l) => s + (Number(l.credit) || 0), 0);
  const bad = used.find(l => !known.has(l.account) || (Number(l.debit) > 0) === (Number(l.credit) > 0));
  const ready = date && narration.trim() && used.length >= 2 && !bad && dr > 0 && Math.abs(dr - cr) < 0.005;
  const save = () => onSave({ kind: 'journal', date, number: '', narration: narration.trim(), lines: used.map(l => ({ account: l.account, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 })) });
  return (
    <div className="px-3 sm:px-4 py-3 space-y-2 bg-stone-50 border-t border-stone-200">
      <div className="text-xs font-medium text-stone-900">A journal</div>
      <div className="flex flex-wrap gap-2">
        <input type="date" value={date} onChange={e => setDate(e.target.value)} className={field} aria-label="Journal date" />
        <input value={narration} onChange={e => setNarration(e.target.value)} placeholder="What it is for" aria-label="Narration" className={`${field} flex-1 min-w-48`} />
      </div>
      <datalist id="own-ledgers">{ledgerNames.map(n => <option key={n} value={n} />)}</datalist>
      {lines.map((l, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <input list="own-ledgers" value={l.account} onChange={e => set(i, { account: e.target.value })} placeholder="Ledger" aria-label={`Ledger of line ${i + 1}`} className={`${field} w-72 max-w-full ${l.account && !known.has(l.account) ? 'border-red-400' : ''}`} />
          <input type="number" min="0" step="0.01" value={l.debit} onChange={e => set(i, { debit: e.target.value, credit: '' })} placeholder="Debit" aria-label={`Debit of line ${i + 1}`} className={`${field} w-28`} />
          <input type="number" min="0" step="0.01" value={l.credit} onChange={e => set(i, { credit: e.target.value, debit: '' })} placeholder="Credit" aria-label={`Credit of line ${i + 1}`} className={`${field} w-28`} />
          {lines.length > 2 && <button type="button" className="p-1 text-stone-400 hover:text-red-700" aria-label={`Remove line ${i + 1}`} onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}><X className="w-3.5 h-3.5" /></button>}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={btn} onClick={() => setLines(ls => [...ls, emptyLine()])}><Plus className="w-3 h-3" />Line</button>
        <span className="text-[11px] text-stone-600 tabular-nums">Debit {money(dr)} · Credit {money(cr)}</span>
        <span className="flex-1" />
        <button type="button" className={btn} onClick={onClose}>Cancel</button>
        <button type="button" className={btnDark} disabled={!ready || busy} onClick={save}>Save journal</button>
      </div>
      {bad && <div className="text-[11px] text-red-700">Each line needs a ledger from the list and either a debit or a credit. A ledger that is not there can be added as a heading on Bank &amp; card.</div>}
    </div>
  );
}

function WholesaleForm({ month, buyers, lastInvoices, onSave, onClose, busy }) {
  const last = lastInvoices[lastInvoices.length - 1];
  const [f, setF] = useState(() => ({ date: defaultDay(month), number: '', party: last?.party ?? '', gstin: last?.gstin ?? '', item: last?.item ?? WHOLESALE.item, hsn: last?.hsn ?? WHOLESALE.hsn, qty: '', rate: '', gstRate: String(last?.gstRate ?? WHOLESALE.gstRate), inTally: true }));
  const set = (patch) => setF(x => ({ ...x, ...patch }));
  const pickBuyer = (party) => { const prev = [...lastInvoices].reverse().find(i => i.party === party); set({ party, ...(prev ? { gstin: prev.gstin } : {}) }); };
  const inv = Number(f.qty) > 0 && Number(f.rate) > 0 ? wholesaleInvoice(f) : null;
  const gstinOk = !f.gstin || /^[0-9]{2}[A-Z0-9]{13}$/i.test(f.gstin.trim());
  const ready = f.date && f.number.trim() && f.party && inv && gstinOk;
  const save = () => onSave({ kind: 'wholesale_sale', date: f.date, number: f.number.trim(), narration: '', lines: wholesaleLines(inv), invoice: inv, inTally: f.inTally });
  return (
    <div className="px-3 sm:px-4 py-3 space-y-2 bg-stone-50 border-t border-stone-200">
      <div className="text-xs font-medium text-stone-900">A wholesale sale invoice</div>
      <div className="flex flex-wrap gap-2">
        <input type="date" value={f.date} onChange={e => set({ date: e.target.value })} className={field} aria-label="Invoice date" />
        <input value={f.number} onChange={e => set({ number: e.target.value })} placeholder="Invoice number" aria-label="Invoice number" className={`${field} w-40`} />
        <select value={f.party} onChange={e => pickBuyer(e.target.value)} className={`${field} w-64 max-w-full`} aria-label="Buyer">
          <option value="">Buyer (a Tally ledger)…</option>
          {buyers.map(b => <option key={b} value={b}>{b}</option>)}
        </select>
        <input value={f.gstin} onChange={e => set({ gstin: e.target.value.toUpperCase() })} placeholder="Buyer's GSTIN" aria-label="Buyer's GSTIN" className={`${field} w-44 ${gstinOk ? '' : 'border-red-400'}`} />
      </div>
      <div className="flex flex-wrap gap-2">
        <input value={f.item} onChange={e => set({ item: e.target.value })} aria-label="Stock item" className={`${field} w-48`} />
        <input value={f.hsn} onChange={e => set({ hsn: e.target.value })} aria-label="HSN code" className={`${field} w-28`} />
        <input type="number" min="0" value={f.qty} onChange={e => set({ qty: e.target.value })} placeholder="Pieces" aria-label="Pieces" className={`${field} w-24`} />
        <input type="number" min="0" step="0.01" value={f.rate} onChange={e => set({ rate: e.target.value })} placeholder="Rate" aria-label="Rate per piece" className={`${field} w-24`} />
        <label className="inline-flex items-center gap-1 text-[11px] text-stone-600">GST %<input type="number" min="0" value={f.gstRate} onChange={e => set({ gstRate: e.target.value })} aria-label="GST rate" className={`${field} w-16`} /></label>
      </div>
      {inv && <div className="text-[11px] text-stone-700 tabular-nums">Taxable {money(inv.taxable)}{inv.cgst ? ` · CGST ${money(inv.cgst)} · SGST ${money(inv.sgst)}` : ''}{inv.igst ? ` · IGST ${money(inv.igst)}` : ''} · Total {money(inv.total)}</div>}
      <label className="flex items-center gap-1 text-[11px] text-stone-600"><input type="checkbox" checked={f.inTally} onChange={e => set({ inTally: e.target.checked })} />The accountant has already entered it in Tally (count it, but leave it out of the file)</label>
      <div className="flex items-center justify-end gap-2">
        <button type="button" className={btn} onClick={onClose}>Cancel</button>
        <button type="button" className={btnDark} disabled={!ready || busy} onClick={save}>Save invoice</button>
      </div>
    </div>
  );
}

function defaultDay(month) {
  const today = localToday();
  if (today.startsWith(month)) return today;
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

export default function OwnEntries({ month, entries, handled, ledgerNames, buyers, lastInvoices, onSave, onUpdate, onBookHandled }) {
  const [form, setForm] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (fn) => { setBusy(true); const ok = await fn(); setBusy(false); return ok; };
  const save = (e) => run(async () => { const ok = await onSave(e); if (ok) setForm(''); return ok; });
  return (
    <section className="bg-white rounded-lg border border-stone-200">
      <div className="px-3 sm:px-4 py-2 border-b border-stone-100 flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium text-stone-900">Your own entries</div>
        <div className="flex gap-2">
          <button type="button" className={btn} onClick={() => setForm(f => f === 'journal' ? '' : 'journal')}><Plus className="w-3 h-3" />Journal</button>
          <button type="button" className={btn} onClick={() => setForm(f => f === 'sale' ? '' : 'sale')}><Plus className="w-3 h-3" />Wholesale invoice</button>
        </div>
      </div>
      {entries.length === 0 && !form && <div className="px-3 sm:px-4 py-2 text-xs text-stone-500">None for this month. A journal (an adjustment the accountant would pass) or a wholesale sale invoice added here joins the Tally file.</div>}
      {entries.length > 0 && <ul className="divide-y divide-stone-100">{entries.map(v => <EntryRow key={v.id} v={v} busy={busy} onUpdate={(id, patch) => run(() => onUpdate(id, patch))} />)}</ul>}
      {form === 'journal' && <JournalForm month={month} ledgerNames={ledgerNames} busy={busy} onSave={save} onClose={() => setForm('')} />}
      {form === 'sale' && <WholesaleForm month={month} buyers={buyers} lastInvoices={lastInvoices} busy={busy} onSave={save} onClose={() => setForm('')} />}
      {handled.length > 0 && (
        <div className="border-t border-stone-100">
          <div className="px-3 sm:px-4 pt-2 text-xs text-stone-700">Bills of this month with no entry here, because they were left to the accountant:</div>
          <ul className="divide-y divide-stone-100">
            {handled.map(h => (
              <li key={`${h.gstin}|${h.invoice_key}`} className="px-3 sm:px-4 py-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-xs font-medium text-stone-900">{h.supplier} {h.invoice_no}</span>
                <span className="text-[11px] text-stone-500 min-w-0 flex-1">{h.note}</span>
                <button type="button" className={btn} disabled={busy} onClick={() => run(() => onBookHandled(h))}>Book it in the ERP</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
