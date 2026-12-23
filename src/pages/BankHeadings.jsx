import { useId, useMemo, useState } from 'react';
import { X } from 'lucide-react';

// Bank & card: make a bucket of your own (the Tally ledger of that name) and see or remove the saved payee rules.
// docs/bank-reconciliation.md.

const field = 'h-8 border border-stone-300 rounded-md px-2 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-stone-900 focus:border-transparent';
const btnDark = 'h-8 px-2.5 text-xs rounded-md bg-stone-900 text-white disabled:opacity-40';
const KINDS = [
  { id: 'expense', label: 'An expense', group: 'Indirect Expenses' },
  { id: 'asset', label: 'Something owed to us, an advance or a deposit', group: 'Loans & Advances (Asset)' },
  { id: 'liability', label: 'Someone we owe', group: 'Sundry Creditors' },
  { id: 'income', label: 'An income', group: 'Indirect Incomes' },
  { id: 'transfer', label: 'Money moved between our own accounts', group: 'Bank Accounts' },
];

/**
 * ledgers = tally_ledgers rows { name, under }. A name Tally already has is used as it is; a new one needs a Tally group and is created
 * by the next export. `stacked` puts one field under the other (inside the bucket list); `initialName` is what was being searched for.
 */
export function HeadingForm({ buckets, ledgers, busy, onAdd, initialName = '', stacked = false }) {
  const listId = useId();
  const [name, setName] = useState(initialName);
  const [kind, setKind] = useState('expense');
  const [group, setGroup] = useState('');
  const [needsBill, setNeedsBill] = useState(false);
  const taken = useMemo(() => new Set(buckets.map(b => b.name.toLowerCase())), [buckets]);
  const spare = useMemo(() => ledgers.filter(l => !taken.has(l.name.toLowerCase())).map(l => l.name).sort((a, b) => a.localeCompare(b)), [ledgers, taken]);
  const groups = useMemo(() => [...new Set(ledgers.map(l => l.under).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [ledgers]);
  const clean = name.trim().replace(/\s+/g, ' ');
  const inTally = ledgers.find(l => l.name.toLowerCase() === clean.toLowerCase());
  const preset = KINDS.find(k => k.id === kind)?.group;
  const chosen = group || (groups.includes(preset) ? preset : '');
  const ready = clean && !taken.has(clean.toLowerCase()) && (inTally || chosen);
  const add = async () => { if (await onAdd({ name: clean, kind, group: inTally ? null : chosen, needsBill })) { setName(''); setGroup(''); setNeedsBill(false); } };
  return (
    <div className="space-y-2">
      <p className="text-xs text-stone-600">A bucket is a Tally ledger. Pick a ledger your Tally already has, or type a new name: the next Tally file creates it first. A charge on your card that is not the company’s goes to <i>Personal (not a company expense)</i>, which is already in the list.</p>
      <div className={stacked ? 'flex flex-col items-stretch gap-2' : 'flex flex-wrap items-center gap-2'}>
        <input list={listId} value={name} onChange={e => setName(e.target.value)} placeholder="Bucket name" aria-label="New bucket name" className={`${field} ${stacked ? 'w-full' : 'w-72 max-w-full'}`} />
        <datalist id={listId}>{spare.map(n => <option key={n} value={n} />)}</datalist>
        <select value={kind} onChange={e => { setKind(e.target.value); setGroup(''); }} aria-label="What kind of bucket" className={`${field} max-w-full`}>
          {KINDS.map(k => <option key={k.id} value={k.id}>{k.label}</option>)}
        </select>
        {clean && !inTally && (
          <select value={chosen} onChange={e => setGroup(e.target.value)} aria-label="Tally group for the new ledger" className={`${field} max-w-full`}>
            <option value="">Tally group…</option>
            {groups.map(g => <option key={g} value={g}>{g}</option>)}
          </select>
        )}
        <label className="inline-flex items-center gap-1 text-[11px] text-stone-600"><input type="checkbox" checked={needsBill} onChange={e => setNeedsBill(e.target.checked)} />Needs a supplier bill</label>
        <button type="button" disabled={!ready || busy} onClick={add} className={btnDark}>{stacked ? 'Add and use it' : 'Add bucket'}</button>
      </div>
      {clean && <div className="text-[11px] text-stone-500">{taken.has(clean.toLowerCase()) ? 'There is already a bucket with this name.' : inTally ? `Your Tally has this ledger (under ${inTally.under}).` : 'New in Tally: the next file creates it under the group you choose.'}</div>}
    </div>
  );
}

function RuleRow({ rule, busy, onRemove }) {
  const [asking, setAsking] = useState(false);
  return (
    <div className="py-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span className="font-medium text-stone-900 min-w-0 break-all w-56">{rule.match_type === 'payee' ? rule.pattern : `contains “${rule.pattern}”`}</span>
      <span className="text-stone-700 min-w-0 flex-1">{rule.bucket}</span>
      <span className="text-[11px] text-stone-400">{rule.created_by_name}</span>
      {asking
        ? <span className="inline-flex items-center gap-1 text-[11px]">Remove?
            <button type="button" disabled={busy} onClick={() => onRemove(rule)} className="h-7 px-2 rounded border border-stone-300 hover:border-red-600">Remove</button>
            <button type="button" onClick={() => setAsking(false)} className="h-7 px-2 rounded border border-stone-300">Keep</button>
          </span>
        : <button type="button" onClick={() => setAsking(true)} aria-label={`Remove the rule for ${rule.pattern}`} className="p-1 text-stone-400 hover:text-red-700"><X className="w-3.5 h-3.5" /></button>}
    </div>
  );
}

export function RulesPanel({ rules, busy, onRemove }) {
  const [q, setQ] = useState('');
  const k = q.trim().toLowerCase();
  const shown = rules.filter(r => !k || `${r.pattern} ${r.bucket}`.toLowerCase().includes(k));
  return (
    <div className="space-y-2">
      <p className="text-xs text-stone-600">Every payee you ticked <i>Remember payee</i> for. Removing a rule reopens nothing you filed yourself: it only stops the matching from using it.</p>
      <input value={q} onChange={e => setQ(e.target.value)} placeholder="Find a payee or bucket" aria-label="Search rules" className={`${field} w-64 max-w-full`} />
      <div className="divide-y divide-stone-100 max-h-80 overflow-y-auto">
        {shown.map(r => <RuleRow key={r.id} rule={r} busy={busy} onRemove={onRemove} />)}
        {shown.length === 0 && <div className="py-2 text-xs text-stone-500">No rules.</div>}
      </div>
    </div>
  );
}
