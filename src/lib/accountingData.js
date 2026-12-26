// Reads what the Accounting page needs for one month: the checklist's inputs and the ledger entries the Tally vouchers are built from.
// Read-only. The rules are in accountingChecklist.js and tallyVouchers.js.
import { pages, accountingStart } from './gstData.js';
import { monthBounds } from './gstReport.js';
import { buildGstr3b } from './gstr3b.js';
import { missingLedgers } from './accountingChecklist.js';
import { buildBooks, findRecoveries, BOOKS } from './tallyBooks.js';
import { salaryWindow } from './tallyMonthEnd.js';
import { manualVouchers, wholesaleRefs } from './manualEntries.js';
import { tcsBooked, tcsVoucher } from './tcsFiled.js';
import { feeInvoiceVouchers } from './feeInvoices.js';
import { unprovenEasebuzz, unbookedSettlements } from './gokwikProof.js';
import { fetchStock } from './stockData.js';

const missingTable = (error) => !!error && (error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache|Could not find the table/i.test(error.message || ''));
const must = (r) => { if (r.error) throw new Error(r.error.message); return r.data; };

export async function fetchAccounting(supabase, month, today) {
  const { from, next } = monthBounds(month);
  const start = (await accountingStart(supabase)) || from;
  const first = async (table, col) => (must(await supabase.from(table).select(col).order(col, { ascending: false }).limit(1)))?.[0]?.[col] ?? null;

  const [accounts, statements, gokwikSettledTo, velocityTo, myntraSettledTo] = await Promise.all([
    supabase.from('finance_accounts').select('id, kind, name').then(must),
    supabase.from('finance_statements').select('account_id, period_to').order('period_to', { ascending: false }).then(must),
    first('gokwik_payments', 'settlement_date'), first('velocity_ledger_imports', 'period_to'), first('myntra_settlement_lines', 'settled_on'),
  ]);
  const accountRows = accounts.map(a => ({ kind: a.kind, name: a.name, periodTo: statements.find(s => s.account_id === a.id)?.period_to ?? null }));

  // Every Easebuzz credit in the bank in the month should be proven by a GoKwik payout line: that, not the date of the last transaction, says whether the report is complete
  // (payments made in the last days of the month are paid out, and appear in the report, in the next month).
  const easebuzz = await pages((a, b) => supabase.from('finance_lines').select('kind, remarks, credit, txn_date').gte('txn_date', from).lt('txn_date', next).gt('credit', 0).ilike('remarks', '%easebuzz%').order('id').range(a, b));
  // The report's payments settled around the month: they also account for a credit that was filed by hand (gokwikProof.js). A payout reaches the bank the day it is settled.
  const lastDays = new Date(`${next}T00:00:00Z`); lastDays.setUTCDate(lastDays.getUTCDate() + 5);
  const firstDays = new Date(`${from}T00:00:00Z`); firstDays.setUTCDate(firstDays.getUTCDate() - 5);
  const settled = await pages((a, b) => supabase.from('gokwik_payments').select('utr, credit, deduction, order_name, settlement_date').gte('settlement_date', firstDays.toISOString().slice(0, 10)).lt('settlement_date', lastDays.toISOString().slice(0, 10)).order('payment_id').range(a, b));
  const gokwikUnprovenLines = unprovenEasebuzz(easebuzz, settled).map(l => ({ date: l.txn_date, amount: Number(l.credit) }));
  const gokwikUnproven = gokwikUnprovenLines.length, gokwikPayouts = easebuzz.length - gokwikUnproven;
  const bankUnresolved = (await supabase.from('finance_lines').select('id', { count: 'exact', head: true }).gte('txn_date', from).lt('txn_date', next).not('status', 'in', '(matched,ignored)')).count ?? 0;

  const bills = await pages((a, b) => supabase.from('vendor_invoices').select('id, vendor, vendor_id, invoice_no, invoice_date, subtotal, tax, total, tax_type, tax_rate, supplier_gstin, status, opening, kind, file_path, source, lines, expense_ledger').neq('status', 'void').order('id').range(a, b));
  const vendors = await pages((a, b) => supabase.from('vendors').select('id, name, gstin, pan, state_code, address, pincode, booking, tally_ledger_name, expense_ledger, tds_rate, tds_ledger, tds_to_confirm').order('id').range(a, b));
  const billsReview = bills.filter(b => b.status === 'review' && !b.opening).length;

  let twoB = null;
  const f = await supabase.from('gstr2b_files').select('docs').eq('month', month).maybeSingle();
  if (f.error && !missingTable(f.error)) throw new Error(f.error.message);
  if (f.data) twoB = { docs: f.data.docs || [], warnings: [], checks: [], period: month, gstin: null };
  let toUpload = [], noCopy = [];
  // Invoices the owner said the accountant books (wholesale, or a supplier that never sent the bill): no voucher or stock entry is made from them here.
  const hd = await supabase.from('gstr2b_handled').select('gstin, invoice_key, invoice_no, supplier, month, note');
  if (hd.error && !missingTable(hd.error)) throw new Error(hd.error.message);
  const handled = hd.data || [];
  if (twoB) {
    const stub = { states: [], totals: { all: { net: { taxable: 0, igst: 0, cgst: 0, sgst: 0 } } } };
    const lists = buildGstr3b({ month, gst: stub, ownGstin: '', bills, vendors, twoB, handled }).itc.lists;
    toUpload = lists.toUpload.filter(x => !x.handled).map(x => ({ vendor: x.vendor || x.gstin, no: x.no, date: x.date, tax: x.twoB.igst + x.twoB.cgst + x.twoB.sgst }));
    noCopy = lists.noCopy.map(b => ({ vendor: b.vendor, no: b.no, date: b.date }));
  }

  const orderRows = await pages((a, b) => supabase.from('ledger_orders').select('order_name, status, exception_type').gte('sale_date', from).lt('sale_date', next).order('order_name').range(a, b));
  const open = {};
  for (const o of orderRows) if (o.status === 'open' && o.exception_type) open[o.exception_type] = (open[o.exception_type] ?? 0) + 1;
  const attentionAll = (await supabase.from('ledger_orders').select('order_name', { count: 'exact', head: true }).eq('status', 'attention')).count ?? 0;
  const run = (must(await supabase.from('ledger_runs').select('id, status, finished_at, summary').eq('status', 'done').order('id', { ascending: false }).limit(1)))?.[0] ?? null;

  const tally = await pages((a, b) => supabase.from('tally_ledgers').select('name, status, under, renamed_from').order('name').range(a, b));
  const entries = await pages((a, b) => supabase.from('ledger_entries').select('order_name, entry_date, voucher, account, debit, credit, doc, issued_by, memo, part, qty').gte('entry_date', from).lt('entry_date', next).order('id').range(a, b));
  const orderNames = [...new Set(entries.map(e => e.order_name))];
  const orders = [];
  for (let i = 0; i < orderNames.length; i += 100) {
    const { data, error } = await supabase.from('ledger_orders').select('order_name, state, channel, saleDoc:facts->>saleDoc').in('order_name', orderNames.slice(i, i + 100));
    if (error) throw new Error(error.message);
    orders.push(...(data || []));
  }
  // The bills and the bank payments from the books' start to the end of the month: a payment of an earlier month still settles (or advances) this month's bills.
  const buckets = await pages((a, b) => supabase.from('finance_buckets').select('name, kind, needs_bill').order('name').range(a, b));
  const bankIds = accounts.filter(a => a.kind === 'bank').map(a => a.id);
  const bankLines = bankIds.length ? await pages((a, b) => supabase.from('finance_lines').select('id, txn_date, debit, credit, status, bucket, remarks, payee, vendor_id, note').gte('txn_date', start).lt('txn_date', next).in('account_id', bankIds).order('id').range(a, b)) : [];
  const pl = await supabase.from('finance_payee_vendors').select('payee, vendor_id');
  if (pl.error && !missingTable(pl.error)) throw new Error(pl.error.message);
  // The founder's card (one journal per statement cycle, only for the days a statement covers), the confirmed gateway true-ups, every GSTR-2B loaded (to park the input GST of a bill the
  // supplier has not filed) and the provisions the accountant booked at 30 Sep (the owner tells them; none by default).
  const cardIds = accounts.filter(a => a.kind === 'card').map(a => a.id);
  const cardLines = cardIds.length ? await pages((a, b) => supabase.from('finance_lines').select('id, txn_date, debit, credit, status, bucket, remarks, payee, vendor_id, note, kind').gte('txn_date', start).lt('txn_date', next).in('account_id', cardIds).order('id').range(a, b)) : [];
  const cardCoveredTo = accountRows.find(a => a.kind === 'card')?.periodTo ?? null;
  const tu = await supabase.from('gateway_trueups').select('id, voucher_date, invoice, lines, confirmed_at, voided_at');
  if (tu.error && !missingTable(tu.error)) throw new Error(tu.error.message);
  const dc = await supabase.from('vendor_invoice_discounts').select('invoice_id, amount, ledger, reason');
  if (dc.error && !missingTable(dc.error)) throw new Error(dc.error.message);
  const tb = await supabase.from('gstr2b_files').select('month, docs');
  if (tb.error && !missingTable(tb.error)) throw new Error(tb.error.message);
  const po = await supabase.from('app_settings').select('value').eq('key', 'provision_opening').maybeSingle();
  let provisionOpening = {};
  try { const v = po.data?.value; provisionOpening = typeof v === 'string' ? JSON.parse(v) : (v || {}); } catch { provisionOpening = {}; }
  // The month-end journals (GST, directors, salary, rent): the salary of a month is paid in the first days of the next, so those bank lines are read too; the rent and a salary figure the owner gives are settings.
  const salaryDays = salaryWindow(from, next);
  const salaryNext = bankIds.length ? must(await supabase.from('finance_lines').select('id, txn_date, debit').in('account_id', bankIds).eq('bucket', 'Salary Payable').eq('status', 'matched').gte('txn_date', salaryDays.from).lte('txn_date', salaryDays.to).gt('debit', 0).order('txn_date')) : [];
  const bankCoveredTo = accountRows.filter(a => a.kind === 'bank').map(a => a.periodTo).filter(Boolean).sort().pop() ?? null;
  const setting = async (key) => { const r = await supabase.from('app_settings').select('value').eq('key', key).maybeSingle(); let v = r.data?.value; if (typeof v === 'string') { try { v = JSON.parse(v); } catch { /* keep the text */ } } return v ?? null; };
  const rentSetting = Number(await setting('rent_monthly')) || null;
  const monthEndInput = { salaryNext, bankCoveredTo, rentMonthly: rentSetting, salaryOverride: (await setting('salary_expense')) || {} };
  // What GoKwik kept from payouts is looked for from the books' start, not only in this month: an earlier month's deduction has already settled that month's GoKwik
  // bills, and without it those bills look open and take this month's deduction. Only this month's receipts carry the voucher lines.
  const payoutBank = await pages((a, b) => supabase.from('ledger_entries').select('entry_date, voucher, account, debit, credit, doc').eq('voucher', 'payout').eq('account', 'ICICI Bank').gte('entry_date', start).lt('entry_date', next).order('id').range(a, b));
  const books = buildBooks({ from, next, start, bills, vendors, handled, bankLines, buckets, payeeLinks: pl.data || [], cardLines, cardCoveredTo, trueups: tu.data || [], twoB: tb.data || [], provisionOpening, discounts: dc.data || [], recoveries: findRecoveries({ entries: payoutBank, bankLines }) });
  // His own entries (journals, wholesale invoices). A receipt from a wholesale buyer settles that buyer's invoices, oldest first.
  const me = await supabase.from('manual_entries').select('id, kind, entry_date, number, narration, lines, invoice, in_tally, voided_at').is('voided_at', null).order('entry_date').order('id');
  if (me.error && !missingTable(me.error)) throw new Error(me.error.message);
  const own = me.data || [];
  const buyers = new Set(own.filter(r => r.kind === 'wholesale_sale').map(r => r.invoice?.party));
  const refs = wholesaleRefs(own, bankLines.filter(l => l.status === 'matched' && Number(l.credit) > 0 && buyers.has(l.bucket))
    .map(l => ({ lineId: l.id, party: l.bucket, date: l.txn_date, amount: Number(l.credit), number: `ERP/RC/2627/${String(l.id).padStart(5, '0')}` })));
  for (const v of books.vouchers) if (v.type === 'receipt' && refs.has(v.lineId)) v.billRefs = refs.get(v.lineId);
  const manual = manualVouchers(own, { from, next });
  books.vouchers.push(...manual);

  // The TCS Myntra filed for the month (entered on the Accounting page): one journal brings the books to it.
  const tf = await supabase.from('tcs_filed').select('amount').eq('month', month).maybeSingle();
  if (tf.error && !missingTable(tf.error)) throw new Error(tf.error.message);
  const tcs = { filed: tf.data ? Number(tf.data.amount) : null, booked: tcsBooked(entries), myntra: orders.some(o => o.channel === 'myntra') };
  const filedVoucher = tcsVoucher({ month, next, ...tcs });
  if (filedVoucher) books.vouchers.push(filedVoucher);

  // Fee invoices kept out of payouts (Easebuzz, Myntra): entered under their own number and reversed, for GSTR-2B matching.
  const fees = feeInvoiceVouchers({ month, bills, vendors, twoB: tb.data || [], entries });
  books.vouchers.push(...fees.vouchers);
  books.notes.push(...fees.notes);

  const used = [
    ...entries.map(e => e.account),
    ...books.vouchers.flatMap(v => [...v.lines, ...(v.itemLines || [])].map(l => l.account)),
  ];

  // Payments the report has settled in the month that the stored ledger has not booked yet (it was calculated before the report was loaded).
  const waitingPayout = await pages((a, b) => supabase.from('ledger_orders').select('order_name').eq('exception_type', 'awaiting_payout').order('order_name').range(a, b));
  const gokwikUnbooked = unbookedSettlements({ payments: settled.filter(p => p.settlement_date >= from && p.settlement_date < next), entries, waiting: waitingPayout.map(o => o.order_name) });
  // The ERP's month-end stock and production records, for the stock journals.
  const stock = await fetchStock(supabase, { month, from, next, start });
  const checklistInput = {
    month, today, tcs, accounts: accountRows, gokwikSettledTo, gokwikPayouts, gokwikUnproven, gokwikUnprovenLines, gokwikUnbooked, velocityTo, myntraSettledTo, billsReview, bills, toUpload, noCopy, twoBLoaded: !!twoB, bankUnresolved,
    orders: { total: orderRows.length, waitingInvoice: orderRows.filter(o => o.status === 'waiting_invoice').length, open }, attentionAll,
    ledgerRun: run ? { finishedAt: run.finished_at, held: (run.summary?.held || []).length } : null,
    missing: missingLedgers({ used, tally }), exportedAt: null,
    electricityEntered: own.some(e => e.entry_date >= from && e.entry_date < next && (e.lines || []).some(l => l.account === BOOKS.rent.electricity && Number(l.debit) > 0)),
    books: { unlinked: books.unlinked, problems: books.problems, notes: books.notes, advances: books.advances, unpaid: books.unpaid, tdsPending: books.tdsPending, purchases: books.summary.purchases.count, payments: books.summary.payments.count,
      provisionsMissing: books.provisionsMissing, provisionNotes: books.provisionNotes, provisions: books.vouchers.filter(v => /provision/.test(v.source)).length, parked: books.parked, card: books.summary.card },
  };
  return { checklistInput, stock, entries, orders, tally, books, vendors, monthEndInput, bounds: { from, next }, manual, handled: handled.filter(h => h.month === month),
    ledgerNames: [...new Set([...tally.map(t => t.name), ...buckets.filter(b => b.kind !== 'ignore' && b.name !== BOOKS.purchaseGroup).map(b => b.name)])].sort((a, b) => a.localeCompare(b)),
    buyers: [...new Set([...tally.filter(t => t.under === 'Sundry Debtors').map(t => t.name), ...buyers])].sort((a, b) => a.localeCompare(b)),
    lastInvoices: own.filter(r => r.kind === 'wholesale_sale').map(r => r.invoice) };
}

/** The accountant created or renamed these ledgers in Tally: they stop blocking the file. Returns how many moved. */
export async function markLedgers(supabase, names) {
  const { data, error } = await supabase.rpc('tally_ledgers_mark', { p_names: names });
  if (error) throw new Error(error.message);
  return data;
}

/** A person says which supplier a bank payment went to (and, by default, that the same payee is that supplier from now on). */
export async function linkVendor(supabase, lineIds, vendorId, remember = true) {
  const { data, error } = await supabase.rpc('finance_line_link_vendor', { p_ids: lineIds, p_vendor_id: vendorId, p_remember: remember });
  if (error) throw new Error(error.message);
  return data;
}
