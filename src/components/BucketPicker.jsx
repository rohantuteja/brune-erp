import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Check, ChevronDown, Plus, Search, X } from 'lucide-react';
import { searchBuckets } from '../lib/financeView';
import { HeadingForm } from '../pages/BankHeadings';

// Choosing a bucket on Bank & card: a list that can be searched, with "New bucket" in the same place, so a bucket that does not exist
// yet can be made while filing. NewBucketButton makes one without filing anything. The page gives the buckets and the way to add one
// through BucketProvider.

const BucketContext = createContext({ buckets: [], ledgers: [], busy: false, onAdd: async () => false });
export const BucketProvider = BucketContext.Provider;

const field = 'h-8 border border-stone-300 rounded-md px-2 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-stone-900 focus:border-transparent';

/** A button showing the chosen bucket; `onChange(name)` runs on every pick, the same name included. `about` says what is being filed. */
export default function BucketPicker({ value, onChange, label = 'Bucket', placeholder = 'Choose a bucket…', about, disabled, className = '' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-label={value ? `${label}: ${value}` : label} disabled={disabled} onClick={() => setOpen(true)}
        className={`${field} inline-flex items-center justify-between gap-1.5 text-left hover:border-stone-500 disabled:opacity-50 ${className}`}>
        <span className={`truncate ${value ? 'text-stone-900' : 'text-stone-500'}`}>{value || placeholder}</span>
        <ChevronDown className="w-3.5 h-3.5 shrink-0 text-stone-400" />
      </button>
      {open && <BucketDialog value={value} label={label} about={about} onClose={() => setOpen(false)} onPick={(name) => { setOpen(false); onChange(name); }} />}
    </>
  );
}

// The box both dialogs sit in: from the bottom on a phone, in the middle otherwise; closed by the cross, Escape or a press outside.
function Dialog({ label, title, about, onBack, onClose, className = '', children }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-50 bg-stone-900/30 flex items-end sm:items-center justify-center sm:p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={label} className={`bg-white w-full sm:max-w-md rounded-t-xl sm:rounded-lg shadow-xl flex flex-col text-left text-xs text-stone-900 ${className}`}>
        <div className="flex items-start gap-2 p-3 border-b border-stone-200">
          {onBack && <button type="button" onClick={onBack} aria-label="Back to the list" className="p-0.5 text-stone-500 hover:text-stone-900"><ArrowLeft className="w-4 h-4" /></button>}
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">{title}</div>
            {about && <div className="text-[11px] text-stone-500 break-words line-clamp-2">{about}</div>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-0.5 text-stone-500 hover:text-stone-900"><X className="w-4 h-4" /></button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** "New bucket" on its own: it adds the bucket and files nothing (a ledger wanted for a bill, say). */
export function NewBucketButton({ className = '' }) {
  const { buckets, ledgers, busy, onAdd } = useContext(BucketContext);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)} className={className}><Plus className="w-3.5 h-3.5" />New bucket</button>
      {open && (
        <Dialog label="New bucket" title="New bucket" onClose={close} className="max-h-[85vh]">
          <div className="p-3 overflow-y-auto">
            <HeadingForm buckets={buckets} ledgers={ledgers} busy={busy} onAdd={async (form) => { const name = await onAdd(form); if (name) close(); return name; }} />
          </div>
        </Dialog>
      )}
    </>
  );
}

function BucketDialog({ value, label, about, onClose, onPick }) {
  const { buckets, ledgers, busy, onAdd } = useContext(BucketContext);
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const groups = useMemo(() => searchBuckets(buckets, q), [buckets, q]);
  const typed = q.trim().replace(/\s+/g, ' ');
  const exact = buckets.some(b => b.name.toLowerCase() === typed.toLowerCase());
  const onEnter = (e) => {
    if (e.key !== 'Enter' || !typed) return;
    e.preventDefault();
    const only = groups[0]?.list[0]?.name;
    if (only) onPick(only); else setAdding(true);
  };

  return (
    <Dialog label={label} title={adding ? 'New bucket' : 'Choose a bucket'} about={about} onBack={adding ? () => setAdding(false) : null} onClose={onClose} className="h-[80vh] sm:h-[70vh]">
      {adding ? (
        <div className="p-3 overflow-y-auto">
          <HeadingForm initialName={typed} submitLabel="Add and use it" buckets={buckets} ledgers={ledgers} busy={busy}
            onAdd={async (form) => { const name = await onAdd(form); if (name) onPick(name); return name; }} />
        </div>
      ) : (
        <>
          <div className="p-3 pb-2 relative">
            <Search className="w-3.5 h-3.5 text-stone-400 absolute left-5 top-5" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} onKeyDown={onEnter} placeholder="Type to search" aria-label="Search buckets" className={`${field} w-full pl-7`} />
          </div>
          <div className="flex-1 overflow-y-auto px-1.5 pb-2">
            {groups.map(g => (
              <div key={g.kind} role="group" aria-label={g.label}>
                <div className="px-1.5 pt-2 pb-1 text-[11px] font-medium text-stone-500">{g.label}</div>
                {g.list.map(b => (
                  <button key={b.name} type="button" onClick={() => onPick(b.name)}
                    className={`w-full flex items-center justify-between gap-2 px-1.5 py-2 sm:py-1.5 rounded text-left hover:bg-stone-100 ${b.name === value ? 'bg-stone-50 font-medium' : ''}`}>
                    <span className="min-w-0 break-words">{b.name}</span>
                    {b.name === value && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </button>
                ))}
              </div>
            ))}
            {groups.length === 0 && <div className="px-1.5 py-3 text-stone-500">No bucket has that name. Add it below.</div>}
          </div>
          <div className="p-2 border-t border-stone-200">
            <button type="button" onClick={() => setAdding(true)} className="w-full flex items-center gap-1.5 px-1.5 py-2 rounded font-medium text-left hover:bg-stone-100">
              <Plus className="w-3.5 h-3.5 shrink-0" /><span className="min-w-0 break-words">{typed && !exact ? `New bucket “${typed}”` : 'New bucket'}</span>
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
