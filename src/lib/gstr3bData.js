// Reads one month for Analytics → GSTR-3B and saves the two things the page remembers. Everything is read-only except the three
// functions at the bottom (migration 044). The arithmetic is in gstr3b.js.
//
// Tables that migration 044 creates (the saved GSTR-2B and the opening credit) are read tolerantly: if they are not there yet the page
// still works, it just cannot remember anything (`storeMissing`).
import { fetchGstMonth, pages } from './gstData.js';
import { monthBounds } from './gstReport.js';
import { prevMonth, readRow } from './gstr3bCredit.js';
import { fetchWholesale } from './manualEntries.js';

const missing = (error) => !!error && (error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache|Could not find the table/i.test(error.message || ''));

/** Everything GSTR-3B needs for `month` ('YYYY-MM'). Throws with a readable message when a required read fails. */
export async function fetchGstr3bMonth(supabase, month) {
  const { from, next } = monthBounds(month);
  const gst = await fetchGstMonth(supabase, month);

  const bills = await pages((a, b) => supabase.from('vendor_invoices')
    .select('id, vendor, vendor_id, invoice_no, invoice_date, subtotal, tax, total, tax_type, supplier_gstin, status, opening, kind, file_name, file_path, source')
    .neq('status', 'void').order('id').range(a, b));
  const vendors = await pages((a, b) => supabase.from('vendors').select('id, name, gstin, booking').order('id').range(a, b));
  const ledgerInput = await pages((a, b) => supabase.from('ledger_entries')
    .select('account, voucher, debit, credit, entry_date, order_name')
    .or('account.ilike.IGST Input%,account.ilike.CGST Input%,account.ilike.SGST Input%')
    .gte('entry_date', from).lt('entry_date', next).order('id').range(a, b));
  const tcsRows = await pages((a, b) => supabase.from('ledger_entries')
    .select('account, voucher, debit, credit, entry_date')
    .or('account.ilike.Tax Collected at source%,account.ilike.Tax Deducted at source%')
    .gte('entry_date', from).lt('entry_date', next).order('id').range(a, b));

  const filedTcs = await supabase.from('tcs_filed').select('amount').eq('month', month).maybeSingle();
  if (filedTcs.error && !missing(filedTcs.error)) throw new Error(filedTcs.error.message);
  const tcsFiled = filedTcs.data ? Number(filedTcs.data.amount) : null;

  let trueups = [];
  const tu = await supabase.from('gateway_trueups').select('voucher_date, gst_diff').is('voided_at', null).gte('voucher_date', from).lt('voucher_date', next);
  if (tu.error && !missing(tu.error)) throw new Error(tu.error.message);
  trueups = tu.data || [];

  const company = await supabase.from('app_settings').select('value').eq('key', 'company_gstin').maybeSingle();
  const ownGstin = typeof company.data?.value === 'string' ? company.data.value.replace(/"/g, '') : null;

  const wholesale = await fetchWholesale(supabase, { from, next });

  let storeMissing = false;
  const file = await supabase.from('gstr2b_files').select('month, gstin, period, generated_on, file_name, source, docs, warnings, doc_count, uploaded_by_name, uploaded_at').eq('month', month).maybeSingle();
  if (file.error) { if (missing(file.error)) storeMissing = true; else throw new Error(file.error.message); }
  const credit = await supabase.from('gstr3b_months')
    .select('month, opening_igst, opening_cgst, opening_sgst, note, source, updated_by_name, updated_at, filed_at, filed_by_name, filed, closing_igst, closing_cgst, closing_sgst')
    .in('month', [month, prevMonth(month)]);
  if (credit.error) { if (missing(credit.error)) storeMissing = true; else throw new Error(credit.error.message); }
  const rows = credit.data || [];

  const hd = await supabase.from('gstr2b_handled').select('gstin, invoice_key, invoice_no, note, by_name, at');
  if (hd.error && !missing(hd.error)) throw new Error(hd.error.message);
  const handled = hd.data || [];
  const lc = await pages((a, b) => supabase.from('tally_ledgers').select('name, under, role').eq('role', 'expense').order('name').range(a, b));
  const f = file.data;
  const twoB = f ? { source: f.source, fileName: f.file_name, gstin: f.gstin, period: f.period, generatedOn: f.generated_on, docs: f.docs || [], warnings: f.warnings || [], checks: [], uploadedBy: f.uploaded_by_name, uploadedAt: f.uploaded_at } : null;
  const monthRow = readRow(rows.find(x => x.month === month)), prevRow = readRow(rows.find(x => x.month === prevMonth(month)));
  return { gst, wholesale, bills, vendors, ledgerInput, tcsRows, tcsFiled, trueups, ownGstin, twoB, monthRow, prevRow, storeMissing, handled, ledgerChoices: lc };
}

const fail = (error) => { if (error) throw new Error(error.message); };

/** A typed correction of the credit carried into the month (the portal shows something else). */
export async function saveOpening(supabase, month, { igst, cgst, sgst, note }) {
  const { error } = await supabase.rpc('gstr3b_save_opening', { p_month: month, p_igst: igst, p_cgst: cgst, p_sgst: sgst, p_note: note || null });
  fail(error);
}

/** Keeps the lines of a parsed GSTR-2B for the month (replacing an earlier file). Returns the number of lines kept. */
export async function saveTwoB(supabase, month, parsed) {
  const { data, error } = await supabase.rpc('gstr2b_save', {
    p_month: month, p_file_name: parsed.fileName || null, p_source: parsed.source, p_gstin: parsed.gstin || null, p_period: parsed.period || null,
    p_generated_on: parsed.generatedOn || null, p_docs: parsed.docs, p_warnings: parsed.warnings || [],
  });
  fail(error);
  return data;
}

/** The owner records that the month's return was filed with the figures on the screen: its closing credit carries into the next month by itself. */
export async function markFiled(supabase, month, { opening, source, closing, filed }) {
  const { error } = await supabase.rpc('gstr3b_mark_filed', {
    p_month: month, p_opening_igst: opening.igst, p_opening_cgst: opening.cgst, p_opening_sgst: opening.sgst,
    p_closing_igst: closing.igst, p_closing_cgst: closing.cgst, p_closing_sgst: closing.sgst, p_source: source, p_filed: filed,
  });
  fail(error);
}

export async function unmarkFiled(supabase, month) {
  const { error } = await supabase.rpc('gstr3b_unmark_filed', { p_month: month });
  fail(error);
}

export async function deleteTwoB(supabase, month) {
  const { error } = await supabase.rpc('gstr2b_delete', { p_month: month });
  fail(error);
}

/** The reminder or note against bills the supplier has not filed (Analytics → Supplier filing). Returns the number of bills it was recorded for. */
export async function addFollowup(supabase, invoiceIds, action, note) {
  const { data, error } = await supabase.rpc('gstr2b_followup_add', { p_invoice_ids: invoiceIds, p_action: action, p_note: note || null });
  fail(error);
  return data;
}

/** Everything the supplier-filing page needs: the bills, every GSTR-2B that has been loaded, the vendors, and the reminders made. */
export async function fetchFollowup(supabase, start) {
  const bills = await pages((a, b) => supabase.from('vendor_invoices')
    .select('id, vendor, vendor_id, invoice_no, invoice_date, subtotal, tax, total, tax_type, supplier_gstin, status, opening, kind')
    .neq('status', 'void').gte('invoice_date', start).order('invoice_date').range(a, b));
  const vendors = await pages((a, b) => supabase.from('vendors').select('id, name, gstin, booking').order('id').range(a, b));
  let storeMissing = false;
  const f = await supabase.from('gstr2b_files').select('month, docs, file_name, uploaded_at').order('month');
  if (f.error) { if (missing(f.error)) storeMissing = true; else throw new Error(f.error.message); }
  let followups = [];
  const fu = await supabase.from('gstr2b_followups').select('invoice_id, action, note, by_name, at').order('at', { ascending: false });
  if (fu.error) { if (missing(fu.error)) storeMissing = true; else throw new Error(fu.error.message); } else followups = fu.data || [];
  const company = await supabase.from('app_settings').select('value').eq('key', 'company_gstin').maybeSingle();
  const ownGstin = typeof company.data?.value === 'string' ? company.data.value.replace(/"/g, '') : null;
  return { bills, vendors, files: f.data || [], followups, ownGstin, storeMissing };
}

/** Book an invoice that is in GSTR-2B but has no bill from the 2B details, against an expense ledger. Returns the new bill's id. */
export async function bookFrom2b(supabase, d, ledger, supplierLedger) {
  const { data, error } = await supabase.rpc('gstr2b_book_bill', {
    p_gstin: d.gstin, p_supplier: d.vendor, p_no: d.no, p_date: d.date, p_taxable: d.taxable, p_igst: d.twoB.igst, p_cgst: d.twoB.cgst, p_sgst: d.twoB.sgst,
    p_expense_ledger: ledger, p_supplier_ledger: supplierLedger || null,
  });
  fail(error);
  return data;
}

/** "The accountant books this one": no voucher from the ERP and it stops blocking the file. */
export async function markHandled(supabase, d, month, note) {
  const { error } = await supabase.rpc('gstr2b_mark_handled', { p_gstin: d.gstin, p_no: d.no, p_supplier: d.vendor, p_month: month, p_note: note || null });
  fail(error);
}
export async function unmarkHandled(supabase, d) {
  const { error } = await supabase.rpc('gstr2b_unmark_handled', { p_gstin: d.gstin, p_no: d.no });
  fail(error);
}
