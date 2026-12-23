// finance-import v8
// Takes an uploaded bank statement (ICICI .xlsx), credit card statement (Kotak .pdf), GoKwik settlement report (.csv) or Myntra settlement report (.xlsx / .csv),
// checks that it adds up, stores the LINES (never the file), and works out what each line is. Admins only (an admin's
// login, or the project's internal x-cron-key for server-to-server calls).
// The reading and the matching rules are in _shared (statements.ts, gokwik-report.ts, bank-match.ts) and tested there.
//
// Actions (POST with an admin user's JWT):
//   statement  { account_id, filename, data }   data = the file, base64. Refused whole if its own totals do not add up.
//   gokwik     { filename, csv }                GoKwik's rawSettlementReport (or settlement_v2) as text
//   myntra     { filename, data | csv }         Myntra's monthly SETTLED report (.xlsx, data = base64) or PAYMENT DETAILS report (.csv, as text);
//                                               refused whole if a line does not add up; each payout is tied to its bank credit (see docs/myntra-settlements.md)
//   rematch    {}                               re-run the matching on every line no person has decided
//   preview    { ids, bucket, payee, note }     read-only: if these lines were filed under `bucket` and the payee and/or the note word
//                                               remembered, which OTHER open lines would move to a different bucket? Saves nothing.
//   delete_statement { statement_id, dry_run }  take back a statement and the lines it brought in (see migration 026)
//   delete_gokwik    { source_file, dry_run }   take back a GoKwik report's payments
//   delete_myntra    { source_file, dry_run }   take back a Myntra report's lines
//   A delete is a DRY RUN (counts only, nothing changes) unless dry_run is exactly false; a real delete re-runs the matching.
//
// Nothing here posts to Tally, Shopify, Unicommerce or any other system: it only reads, and writes the finance_* tables.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { extractText, getDocumentProxy } from 'npm:unpdf@0.12.1';
import { CORS, cronKeyValid, json, requireAdmin } from '../_shared/shopify-admin.ts';
import { fileKind, parseBankRows, parseCardText, xlsxRows, xlsxSheets, type ParsedStatement } from '../_shared/statements.ts';
import { BUCKETS, classify, lineKeys, type Ctx, type Line, type NoteRule, type Payout, type Rule } from '../_shared/bank-match.ts';
import { parseGokwikReport, payoutsOf } from '../_shared/gokwik-report.ts';
import { isXlsx, parsePaymentDetails, parseSettledReport, payoutsOf as myntraPayoutsOf, tiePayouts, type ParsedSettlement, type SettlementLine } from '../_shared/myntra-settlement.ts';
import { matchTopUps, VELOCITY_RECHARGE_BUCKET } from '../_shared/velocity-ledger.ts';

const CHUNK = 200;

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const admin: any = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { autoRefreshToken: false, persistSession: false } });
  try {
    const cronKey = req.headers.get('x-cron-key');
    let user: { id?: string; name: string };
    if (cronKey) {
      if (!(await cronKeyValid(admin, cronKey))) return json({ error: 'bad cron key' }, 401);
      user = { name: 'system' };
    } else {
      const denied = await requireAdmin(admin, req);
      if (denied) return denied;
      user = await whoAmI(admin, req);
    }
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case 'statement': return await uploadStatement(admin, user, body);
      case 'gokwik':    return await uploadGokwik(admin, body);
      case 'myntra':    return await uploadMyntra(admin, body);
      case 'rematch':   return json(await rematch(admin));
      case 'preview':   return await previewRemember(admin, body);
      case 'delete_statement': return await removeUpload(admin, user, 'finance_delete_statement', { p_id: String(body.statement_id ?? '') }, body.dry_run);
      case 'delete_gokwik':    return await removeUpload(admin, user, 'gokwik_delete_report', { p_source_file: String(body.source_file ?? '') }, body.dry_run);
      case 'delete_myntra':    return await removeUpload(admin, user, 'myntra_delete_report', { p_source_file: String(body.source_file ?? '') }, body.dry_run);
      default:          return json({ error: 'action must be statement, gokwik, myntra, rematch, preview, delete_statement, delete_gokwik or delete_myntra' }, 400);
    }
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

async function whoAmI(admin: any, req: Request) {
  const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
  const { data: { user } } = await admin.auth.getUser(jwt);
  const { data: p } = await admin.from('user_profiles').select('username, name').eq('id', user?.id).maybeSingle();
  return { id: user?.id as string | undefined, name: (p?.username || p?.name || 'user') as string };
}

async function fetchAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

const sha256 = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
const fromBase64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: false });     // page by page: merged text loses the line breaks
  return (text as string[]).join('\n');
}

// ── A statement ──────────────────────────────────────────────────────────────────────────────
async function uploadStatement(admin: any, user: { id?: string; name: string }, body: any) {
  const { data: account } = await admin.from('finance_accounts').select('id, name, kind').eq('id', body.account_id).maybeSingle();
  if (!account) return json({ error: 'choose which account this statement is for' }, 400);
  if (!body.data) return json({ error: 'no file received' }, 400);
  const bytes = fromBase64(String(body.data));
  const kind = fileKind(bytes);
  if (account.kind === 'bank' && kind !== 'xlsx') return json({ error: `${account.name} is a bank account: upload its Excel statement (.xlsx)${kind === 'pdf' ? ', not a PDF' : ''}` }, 400);
  if (account.kind === 'card' && kind !== 'pdf') return json({ error: `${account.name} is a credit card: upload its statement PDF${kind === 'xlsx' ? ', not an Excel file' : ''}` }, 400);

  const hash = await sha256(bytes);
  const { data: same } = await admin.from('finance_statements').select('id, uploaded_at, line_count').eq('account_id', account.id).eq('file_hash', hash).maybeSingle();
  if (same) return json({ already_imported: true, statement_id: same.id, uploaded_at: same.uploaded_at, line_count: same.line_count, new_lines: 0 });

  let parsed: ParsedStatement;
  try {
    parsed = account.kind === 'bank' ? parseBankRows(await xlsxRows(bytes)) : parseCardText(await pdfText(bytes));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return json({ error: /password|encrypt/i.test(msg) ? 'the PDF is password protected: remove the password and upload it again' : `could not read the file: ${msg}` }, 422);
  }
  if (parsed.checks.some(c => !c.ok)) return json({ error: 'the statement does not add up, so nothing was imported', checks: parsed.checks }, 422);
  if (!parsed.lines.length) return json({ error: 'no transactions found in the file', checks: parsed.checks }, 422);

  // Lines already stored (an overlapping earlier upload) are kept as they are.
  const keys = parsed.lines.map(l => l.key);
  const have = new Set<string>();
  for (let i = 0; i < keys.length; i += CHUNK) {
    const { data, error } = await admin.from('finance_lines').select('line_key').eq('account_id', account.id).in('line_key', keys.slice(i, i + CHUNK));
    if (error) throw new Error(error.message);
    for (const r of data ?? []) have.add(r.line_key);
  }
  const fresh = parsed.lines.filter(l => !have.has(l.key));

  const { data: stmt, error: se } = await admin.from('finance_statements').insert({
    account_id: account.id, filename: body.filename ?? null, file_hash: hash, period_from: parsed.period_from, period_to: parsed.period_to, opening: parsed.opening, closing: parsed.closing,
    line_count: parsed.lines.length, new_lines: fresh.length, duplicate_lines: parsed.lines.length - fresh.length, checks: parsed.checks, uploaded_by: user.id ?? null, uploaded_by_name: user.name,
  }).select('id').single();
  if (se) throw new Error(`saving the statement: ${se.message}`);

  for (let i = 0; i < fresh.length; i += CHUNK) {
    const { error } = await admin.from('finance_lines').insert(fresh.slice(i, i + CHUNK).map(l => ({
      account_id: account.id, statement_id: stmt.id, line_key: l.key, txn_date: l.txn_date, value_date: l.value_date, ref: l.ref, remarks: l.remarks,
      debit: l.debit, credit: l.credit, balance: l.balance, fx: l.fx, category: l.category, section: l.section,
    })));
    if (error) throw new Error(`saving lines: ${error.message}`);
  }
  const matched = await rematch(admin);
  return json({
    statement_id: stmt.id, account: account.name, period_from: parsed.period_from, period_to: parsed.period_to, opening: parsed.opening, closing: parsed.closing,
    line_count: parsed.lines.length, new_lines: fresh.length, duplicate_lines: parsed.lines.length - fresh.length, checks: parsed.checks, matching: matched,
  });
}

// ── GoKwik's settlement report ───────────────────────────────────────────────────────────────
async function uploadGokwik(admin: any, body: any) {
  let report;
  try { report = parseGokwikReport(String(body.csv ?? '')); } catch (err) { return json({ error: err instanceof Error ? err.message : String(err) }, 422); }
  const broken = report.checks.filter(c => !c.ok && c.id !== 'all_settled');
  if (broken.length) return json({ error: 'the report does not add up, so nothing was imported', checks: report.checks }, 422);
  let fresh = 0;
  const ids = report.rows.map(r => r.payment_id);
  const have = new Set<string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await admin.from('gokwik_payments').select('payment_id').in('payment_id', ids.slice(i, i + CHUNK));
    if (error) throw new Error(error.message);
    for (const r of data ?? []) have.add(r.payment_id);
  }
  fresh = report.rows.filter(r => !have.has(r.payment_id)).length;
  for (let i = 0; i < report.rows.length; i += CHUNK) {
    const { error } = await admin.from('gokwik_payments').upsert(report.rows.slice(i, i + CHUNK).map(r => ({ ...r, source_file: body.filename ?? null })), { onConflict: 'payment_id' });
    if (error) throw new Error(`saving payments: ${error.message}`);
  }
  const payouts = payoutsOf(report.rows);
  const matched = await rematch(admin);
  return json({
    payments: report.rows.length, new_payments: fresh, payouts: payouts.length, to_bank: Math.round(payouts.reduce((s, p) => s + p.amount, 0) * 100) / 100,
    settled_from: payouts.map(p => p.date).sort()[0] ?? null, settled_to: payouts.map(p => p.date).sort().pop() ?? null, checks: report.checks, matching: matched,
  });
}

// ── Myntra's settlement reports ──────────────────────────────────────────────────────────────
// The monthly SETTLED report (.xlsx) or the PAYMENT DETAILS report (.csv) is read into payout lines, checked (every line must add up:
// paid = product - commission - fees - TCS - TDS), stored, and each payout is tied to the bank credit that carries it. A line is stored
// once (a later report holding it replaces it), so overlapping reports and the two kinds of report never double anything. The order
// ledger books a payout only when its bank credit exists and agrees to the paisa; the answer here says which payouts are ready.
async function uploadMyntra(admin: any, body: any) {
  let parsed: ParsedSettlement;
  try {
    if (body.data) {
      const bytes = fromBase64(String(body.data));
      if (!isXlsx(bytes)) throw new Error('send the monthly settled report as an Excel file (.xlsx), or the payment details report as a CSV');
      parsed = parseSettledReport(await xlsxSheets(bytes));
    } else {
      parsed = parsePaymentDetails(String(body.csv ?? ''));
    }
  } catch (err) { return json({ error: err instanceof Error ? err.message : String(err) }, 422); }
  if (parsed.checks.some(c => !c.ok)) return json({ error: 'the report does not add up, so nothing was imported', checks: parsed.checks }, 422);
  if (!parsed.lines.length) return json({ error: 'no settled lines found in the file: nothing to import', checks: parsed.checks }, 422);

  const key = (l: { utr: string; line_id: string; stream: string; dir: string }) => `${l.utr}|${l.line_id}|${l.stream}|${l.dir}`;
  const utrs = [...new Set(parsed.lines.map(l => l.utr))];
  const UTR_CHUNK = 40;                                  // a UTR is about 30 characters: keep the request address short
  const have = new Set<string>();
  for (let i = 0; i < utrs.length; i += UTR_CHUNK) {
    const rows = await fetchAll<any>((f, t) => admin.from('myntra_settlement_lines').select('utr, line_id, stream, dir').in('utr', utrs.slice(i, i + UTR_CHUNK)).order('id').range(f, t));
    for (const r of rows) have.add(key(r));
  }
  const fresh = parsed.lines.filter(l => !have.has(key(l))).length;
  const now = new Date().toISOString();
  for (let i = 0; i < parsed.lines.length; i += CHUNK) {
    const { error } = await admin.from('myntra_settlement_lines').upsert(parsed.lines.slice(i, i + CHUNK).map((l: SettlementLine) => ({
      utr: l.utr, settled_on: l.settled_on, invoice: l.invoice, line_id: l.line_id, order_ref: l.order_ref || null, stream: l.stream, dir: l.dir,
      product: l.product, commission: l.commission, fee: l.fee, tcs: l.tcs, tds: l.tds, net: l.net, source_file: body.filename ?? null, source_kind: parsed.kind, imported_at: now,
    })), { onConflict: 'utr,line_id,stream,dir' });
    if (error) throw new Error(`saving lines: ${error.message}`);
  }

  // The payouts as they now stand (a payout can be split over two reports) against the bank credits from Myntra.
  const stored: any[] = [];
  for (let i = 0; i < utrs.length; i += UTR_CHUNK) {
    const rows = await fetchAll<any>((f, t) => admin.from('myntra_settlement_lines').select('utr, settled_on, invoice, line_id, dir, stream, net').in('utr', utrs.slice(i, i + UTR_CHUNK)).order('id').range(f, t));
    stored.push(...rows.map(r => ({ ...r, net: Number(r.net) })));
  }
  const banks = (await fetchAll<any>((f, t) => admin.from('finance_lines').select('id, txn_date, credit, remarks').gt('credit', 0).ilike('remarks', '%MYNTRA DESIGNS%').order('id').range(f, t)))
    .map(b => ({ id: Number(b.id), txn_date: String(b.txn_date), credit: Number(b.credit), remarks: String(b.remarks) }));
  const payouts = tiePayouts(myntraPayoutsOf(stored), banks).map(p => ({ utr: p.utr, settled_on: p.settled_on, orders: p.orders, lines: p.lines, net: p.net, state: p.state, bank_credit: p.bank?.credit ?? null, bank_date: p.bank?.txn_date ?? null, diff: p.diff ?? null, together: !!p.together }));
  const matched = await rematch(admin);
  const count = (s: string) => payouts.filter(p => p.state === s).length;
  return json({
    kind: parsed.kind, lines: parsed.lines.length, new_lines: fresh, payouts: payouts.length, tied: count('tied'), differs: count('differs'), not_in_bank: count('not_in_bank'),
    to_bank: Math.round(payouts.reduce((s, p) => s + p.net, 0) * 100) / 100, settled_from: payouts.map(p => p.settled_on).filter(Boolean).sort()[0] ?? null,
    settled_to: payouts.map(p => p.settled_on).filter(Boolean).sort().pop() ?? null, checks: parsed.checks, payout_list: payouts, matching: matched,
  });
}

// ── Taking an upload back ────────────────────────────────────────────────────────────────────
// The database function counts what would go (dry run) or deletes it and writes the log; the matching is then re-run so a payment
// that only the deleted upload proved goes back to "suggested". Anything but an explicit dry_run:false is a dry run.
async function removeUpload(admin: any, user: { id?: string; name: string }, fn: string, args: Record<string, string>, dryRun: unknown) {
  if (!Object.values(args).every(v => v)) return json({ error: 'say which upload to delete' }, 400);
  const dry = dryRun !== false;
  const { data, error } = await admin.rpc(fn, { ...args, p_dry_run: dry, p_by: user.id ?? null, p_by_name: user.name });
  if (error) throw new Error(`${dry ? 'checking' : 'deleting'} the upload: ${error.message}`);
  if (!data) return json({ error: 'that upload was not found: it may already have been deleted' }, 404);
  if (dry) return json(data);
  let matching = null, matching_error = null;
  try { matching = await rematch(admin); } catch (err) { matching_error = err instanceof Error ? err.message : String(err); }
  return json({ ...data, matching, matching_error });
}

// ── Matching ─────────────────────────────────────────────────────────────────────────────────
async function loadContext(admin: any): Promise<Ctx> {
  const gk = await fetchAll<{ utr: string; settlement_date: string; credit: number; deduction: number }>((f, t) => admin.from('gokwik_payments').select('utr, settlement_date, credit, deduction').not('utr', 'is', null).range(f, t));
  const payouts: Payout[] = payoutsOf(gk.map(r => ({ utr: r.utr, settlement_date: r.settlement_date, credit: Number(r.credit), deduction: Number(r.deduction ?? 0) }))).map(p => ({ source: 'gokwik' as const, ...p }));
  // Myntra's payouts (its settlement reports): one per UTR, the sum of its lines is what the bank received.
  const my = await fetchAll<any>((f, t) => admin.from('myntra_settlement_lines').select('utr, settled_on, invoice, dir, net').order('id').range(f, t));
  for (const p of myntraPayoutsOf(my.map(l => ({ utr: l.utr, settled_on: l.settled_on, invoice: l.invoice, dir: l.dir, net: Number(l.net) })))) {
    payouts.push({ source: 'myntra', utr: p.utr, date: p.settled_on ?? '', amount: p.net, payments: p.lines });
  }
  const { data: vel, error: ve } = await admin.rpc('finance_velocity_payouts');
  if (ve) throw new Error(`velocity payouts: ${ve.message}`);
  for (const v of vel ?? []) payouts.push({ source: 'velocity', utr: v.utr, date: v.paid_on, amount: Number(v.amount), payments: v.payments });
  // a voided bill (Analytics → Bills) no longer proves a payment
  const invoices = await fetchAll<any>((f, t) => admin.from('vendor_invoices').select('vendor, invoice_no, invoice_date, period, subtotal, tax, total').neq('status', 'void').range(f, t));
  const rules = await fetchAll<any>((f, t) => admin.from('finance_rules').select('id, match_type, pattern, bucket').range(f, t));
  // The note words (what a "trims" or "tea" on a payment means). 'learned' ones were filed by the owner and are trusted.
  const noteRows = await fetchAll<any>((f, t) => admin.from('finance_note_rules').select('note, bucket, origin').order('note').range(f, t));
  const notes: NoteRule[] = noteRows.map(n => ({ note: n.note, bucket: n.bucket, learned: n.origin === 'learned' }));
  // Top-ups Velocity's wallet ledger shows: they prove the bank payments that funded the wallet.
  const wallet = await fetchAll<any>((f, t) => admin.from('velocity_wallet_lines').select('line_key, txn_at, txn_date, amount').eq('kind', 'recharge').order('id').range(f, t));
  // Headings the owner made himself on the Bank & card page: his rules and notes may point to them.
  const added = await fetchAll<any>((f, t) => admin.from('finance_buckets').select('name, needs_bill').order('name').range(f, t));
  return {
    payouts, rules, notes, added: added.map(b => ({ name: b.name, needs_bill: !!b.needs_bill })),
    topups: wallet.map(w => ({ key: w.line_key, at: String(w.txn_at).replace('T', ' ').slice(0, 19), date: w.txn_date, amount: Number(w.amount) })),
    invoices: invoices.map(i => ({ vendor: i.vendor, invoice_no: i.invoice_no, invoice_date: i.invoice_date, period: i.period, subtotal: Number(i.subtotal), tax: Number(i.tax), total: Number(i.total) })),
  };
}

// What the matching works from: every line, the ones nobody has decided, and the reference data (with the adjustments for
// what a person has already tied to a payout or a wallet top-up).
async function prepare(admin: any) {
  const accounts = new Map<string, 'bank' | 'card'>(((await admin.from('finance_accounts').select('id, kind')).data ?? []).map((a: any) => [a.id, a.kind]));
  const all = await fetchAll<any>((f, t) => admin.from('finance_lines').select('id, account_id, txn_date, remarks, debit, credit, category, section, kind, match_ref, decided_at, bucket, payee, note').order('id').range(f, t));
  const open = all.filter(l => !l.decided_at);
  const ctx = await loadContext(admin);
  // A payout a person has already filed against a line cannot explain another credit.
  const taken = new Set(all.filter(l => l.decided_at && (l.kind === 'gokwik_payout' || l.kind === 'velocity_remittance' || l.kind === 'myntra_payout') && l.match_ref).map(l => String(l.match_ref).replace(/^UTR /, '')));
  ctx.payouts = ctx.payouts.filter(p => !taken.has(p.utr));
  // Likewise a top-up a person has already tied to a payment.
  const takenTopups = new Set(all.filter(l => l.decided_at && l.kind === 'velocity_recharge' && l.match_ref).map(l => String(l.match_ref).replace(/^Wallet recharge /, '')));
  ctx.topups = (ctx.topups ?? []).filter(t => !takenTopups.has(t.at));
  // And a top-up whose payment a person filed by hand under the wallet recharge bucket.
  const filedByHand = all.filter(l => l.decided_at && l.kind !== 'velocity_recharge' && l.bucket === VELOCITY_RECHARGE_BUCKET && Number(l.debit) > 0)
    .map(l => ({ id: l.id, date: l.txn_date, amount: Number(l.debit), remarks: l.remarks, filed: true }));
  const reserved = matchTopUps(ctx.topups, filedByHand);
  ctx.topups = ctx.topups.filter(t => !reserved.has(t.key));
  return { accounts, all, open, ctx };
}

const toLine = (accounts: Map<string, 'bank' | 'card'>) => (l: any): Line =>
  ({ key: String(l.id), account_kind: accounts.get(l.account_id) ?? 'bank', txn_date: l.txn_date, remarks: l.remarks, debit: Number(l.debit), credit: Number(l.credit), category: l.category, section: l.section });

async function rematch(admin: any) {
  const { accounts, all, open, ctx } = await prepare(admin);
  const result = classify(open.map(toLine(accounts)), ctx);
  const rows = open.map(l => ({ id: l.id, ...result.get(String(l.id))! })).map(r => ({
    id: r.id, status: r.status, kind: r.kind, bucket: r.bucket, match_ref: r.match_ref, reason: r.reason, needs_bill: r.needs_bill, payee: r.payee, rule_id: r.rule_id, note: r.note,
  }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await admin.rpc('finance_apply_matches', { p_rows: rows.slice(i, i + 500) });
    if (error) throw new Error(`saving matches: ${error.message}`);
  }
  // The payee and note of lines a person has decided are read the same way (they never change the decision).
  const noteWords = new Set((ctx.notes ?? []).map(n => n.note));
  const keys = all.filter(l => l.decided_at).map(l => ({ id: l.id, ...lineKeys({ account_kind: accounts.get(l.account_id) ?? 'bank', remarks: l.remarks }, k => noteWords.has(k)), had: l }))
    .filter(k => (k.payee ?? null) !== (k.had.payee ?? null) || k.note !== (k.had.note ?? ''))
    .map(({ id, payee, note }) => ({ id, payee, note }));
  for (let i = 0; i < keys.length; i += 500) {
    const { error } = await admin.rpc('finance_set_keys', { p_rows: keys.slice(i, i + 500) });
    if (error) throw new Error(`saving payees: ${error.message}`);
  }
  const count = (s: string) => rows.filter(r => r.status === s).length;
  const moved = open.filter(l => l.bucket && result.get(String(l.id))!.bucket !== l.bucket).length;       // lines the matching put under a different bucket than before
  return { lines: all.length, decided_by_you: all.length - open.length, matched: count('matched'), suggested: count('suggested'), needs_review: count('needs_review'), ignored: count('ignored'), moved };
}

// ── "What would remembering this move?" ──────────────────────────────────────────────────────
// The screen asks before it saves: if the chosen lines were filed under `bucket` and their payee and/or note word remembered, which
// other lines nobody has decided would end up under a different bucket? Nothing is written.
async function previewRemember(admin: any, body: any) {
  const ids = new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Number.isFinite).slice(0, 1000));
  const bucket = String(body.bucket ?? '');
  if (!ids.size) return json({ error: 'choose the lines first' }, 400);
  if (!BUCKETS.some(b => b.name === bucket)) return json({ error: 'choose a bucket first' }, 400);
  const { accounts, all, open, ctx } = await prepare(admin);
  const others = open.filter(l => !ids.has(l.id));            // the chosen lines become decided: they do not move again
  const lines = others.map(toLine(accounts));
  const before = classify(lines, ctx);
  const chosen = all.filter(l => ids.has(l.id));
  const rules: Rule[] = [...ctx.rules];
  if (body.payee) {
    for (const pattern of new Set<string>(chosen.map(l => l.payee).filter((p: string | null) => !!p && !/^x+$/.test(p)))) {
      const at = rules.findIndex(r => r.match_type === 'payee' && r.pattern === pattern);
      const rule: Rule = { id: at >= 0 ? rules[at].id : -1, match_type: 'payee', pattern, bucket };
      if (at >= 0) rules[at] = rule; else rules.push(rule);
    }
  }
  const notes: NoteRule[] = [...(ctx.notes ?? [])];
  if (body.note) {
    for (const note of new Set<string>(chosen.map(l => l.note).filter((n: string | null) => !!n))) {
      const at = notes.findIndex(n => n.note === note);
      if (at >= 0) notes[at] = { note, bucket, learned: true }; else notes.push({ note, bucket, learned: true });
    }
  }
  const after = classify(lines, { ...ctx, rules, notes });
  const moves = others.filter(l => (before.get(String(l.id))?.bucket ?? null) !== (after.get(String(l.id))?.bucket ?? null))
    .map(l => ({ id: l.id, txn_date: l.txn_date, remarks: l.remarks, debit: Number(l.debit), credit: Number(l.credit), from: before.get(String(l.id))?.bucket ?? null, to: after.get(String(l.id))?.bucket ?? null }));
  const money = Math.round(moves.reduce((s, m) => s + m.debit + m.credit, 0) * 100) / 100;
  return json({ count: moves.length, amount: money, lines: moves.slice(0, 40) });
}
