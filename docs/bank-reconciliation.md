# Bank & card: statements matched line by line

Analytics → **Bank & card** (admins only) takes the company's bank statement, the founder's credit card statement and GoKwik's settlement report, works out what every line is, and lets a person file the rest under a bucket. It is the input for the accountant's Tally file; nothing here posts to Tally, Shopify or Unicommerce.

## What gets uploaded

| File | Account | Read by | Checked before anything is stored |
|---|---|---|---|
| ICICI "DetailedStatement" `.xlsx` | ICICI current account (bank, company) | `xlsxRows` + `parseBankRows` in `_shared/statements.ts` (a small zip/XML reader: no dependency, runs on Deno and Node) | running balance follows from every amount; transaction ids unique; serial numbers without a gap |
| Kotak credit card statement `.pdf` | Kotak credit card (card, holder = founder) | `unpdf` text (page by page; merged text loses line breaks) + `parseCardText` | purchases, fees, payments and "total amount due" all agree with the statement's own totals |
| GoKwik `rawSettlementReport` `.csv` | none (feeds the matching) | `_shared/gokwik-report.ts` | each payment: amount − fee − GST = what was credited; payment ids unique |

A file that does not add up is refused whole (nothing is stored) and the failed checks are shown. The same file twice is recognised by its hash. An overlapping statement (July–Sep, then July–Oct) adds only the new lines: each line's key is the bank's transaction id (card: a hash of date, description and amount, numbered when repeated). **Only the lines are stored, never the file.** `settlement_v2` carries the same numbers as `rawSettlementReport`; upload only the raw one.

Upload goes through the `finance-import` edge function (admin login or `x-cron-key`), actions `statement`, `gokwik`, `rematch`, `preview` (read-only: what remembering a payee or note would move), `delete_statement`, `delete_gokwik`. Files up to 5 MB.

## How a line is classified (`_shared/bank-match.ts`, first match wins)

1. **Pairs that cancel**: a bank credit saying RETURN/REVERS that repeats an earlier debit of the same amount within 5 days (the ICICI bounce glitch on the ₹1,06,000 payments), or a card credit that repeats a charge. A UPI reversal (`UPI/RVSL<ref>/…`) is paired by the reference it names (`UPI/<ref>/…`), so it cancels that payment and not another of the same amount. Both lines become `Returned or reversed (no entry)`, status *no entry needed*.
2. **Proof from another system** (status *matched*): an `Easebuzz` credit equal to a GoKwik payout (grouped by settlement UTR, within 3 days); a `White Wizard` (Velocity) credit equal to a COD payout in the ledger (`finance_velocity_payouts()`: `ledger_orders.facts.remitted` grouped by UTR); a `FACEBOOK` debit whose narration ends in the number of a stored Meta invoice and equals its total (or the total less 2% TDS on the pre-GST amount). When nothing proves it the line is only *suggested* (upload the report/invoice that covers it) or *needs review* (amount differs from the invoice).
3. **Your rules and your notes.** Two signals, kept apart: the **note** you type on a payment says what it was for (`trims`, `tea`, `cutting`), the **payee** says who was paid.
   - A **payee rule** (`finance_rules`): this payee always goes to that bucket. A **note word** (`finance_note_rules`, edited under *Note words* on the page): this word always means that bucket. A word you filed yourself (`origin = 'learned'`) is trusted and *matched*; a built-in one (`built_in`) is only *suggested*.
   - Both speak and agree: *matched*. Only one speaks: it decides. **They disagree: *needs review* (`conflict`), the note's bucket shown as the pick, both reasons in the line.** Nothing is moved silently.
   - A built-in `fabric` / `purchase` under ₹5,000 is read as petty fabric (Fabric and Consumbale), not a supplier bill (Purchase Accounts); `fabricadv` and a word you filed yourself are left as they are.
   - The built-in words are `NOTE_BUCKET` in `bank-match.ts`; migration 033 seeds `finance_note_rules` from it (a test keeps them in step) and the matching uses the table. Words the owner had already filed by hand under one bucket every time were seeded as *yours*.
4. **Built-in guesses** (status *suggested*): known merchants on the card (Google Workspace → Software Expenses @ 18%, Claude/ChatGPT → Software Expenses, GoKwik on the card → Goexcelsior Private Limited (KwikChat), Shopify, Amazon → Subscription Charges, YouTube/Google Play → Suspense …), the card's Fuel category → Car Fuel Expenses, bank and card charges → Bank Charges, cash deposits → CASH AT POS DELHI, RTGS credits → Suspense.
5. Anything else is *needs review*.

Founder's card: a purchase is a company expense owed to the founder; the founder paying his own card bill is `Founder card payment (no company entry)`.

## Who was paid: the payee key

`parseRemarks` turns the narration into a payee key. A UPI handle with a name in it (`seema.tailor@ybl`, `ramachal.55@okaxis`) is keyed by the name (`seematailor`, `ramachal`), so one person on two apps is one payee. A **masked or numeric handle** (`XX6586@ptsbi`, `9873178806@ybl`) says nothing about who it is: the whole handle, bank included, is the key (`xx6586@ptsbi`). Before 14 Oct 2026 every masked handle was squashed to the key `xx`, so one rule ("payments to xx go to Cleaning Expenses Factory") reached 20 different handles and moved 30 lines (₹98,928) to the wrong bucket; a numeric handle fell back to the note word, which made a "payee" of `jobwork` and `pcrate`. A letter or two after the mask (`XXrgaf@ptys` → `xxrgaf`) still tells people apart, so the rules made on those keys keep working. A payee rule is never made on a bare mask (`finance_line_assign` refuses `^x+$`). The payee and note of decided lines are read the same way on every re-match (`finance_set_keys`); the decision itself is never touched.

## A person's decision is final

`finance_line_assign(ids, bucket, remember_payee, remember_note)`, `finance_line_confirm(ids)` and `finance_line_reset(ids)` (security definer, admin only, 1,000 lines per call, every change logged in `finance_line_log` with who and when). A decided line has `decided_at` set and the engine never changes it again: re-matching only touches lines nobody has decided. **Remembering is explicit**: *Remember payee* and *Remember note* are both off by default, and when one is ticked the grey strip under the filing bar lists the other open lines that would move (`finance-import` action `preview`: it runs the real matching on a copy with the hypothetical rule). Filing with either ticked then re-runs the matching so those lines follow at once. **Every automatic move of an undecided line to another bucket is logged** (`finance_line_log.action = 'auto'`, with the reason) and shown under *History* on the line; each line also says where it came from (filed by you, your payee rule, from the note, proved by a payout …). A payout a person has already filed against a line cannot explain another credit.

## The screen

Upload panel (what, file, upload; failed checks listed), statements already uploaded (with the GoKwik coverage), dates (defaults to the accounting start date, 1 Oct 2026, because earlier books are closed; "All dates" shows the rest) and account, status cards, **Label by payee** (one decision files every line to a payee), **By bucket** totals (click to filter), and the lines (status pills, money in/out, search, sort, paging, CSV, multi-select with File / Confirm suggestions / Reopen). Phone: lines become cards. Filters live in the URL (`bstatus`, `bacct`, `bflow`, `bbucket`, `bq`, `bfrom`, `bto`, `ball`, `bsort`, `bdir`, `bpage`, `bsize`).

## Tables and security (migrations 022, 023, 024)

`finance_accounts`, `finance_statements`, `finance_lines` (with `payee` and `note`), `finance_buckets`, `finance_rules`, `finance_note_rules` (migration 033), `finance_line_log`, `gokwik_payments`, `vendor_invoices` (the four Meta invoices, Jun–Sep 2026, are seeded). Row level security: only `finance_admin()` (role `admin`) can read; **nobody writes from a browser**: imports run as the service role and decisions go through the logged functions. `finance_velocity_payouts()` and `finance_apply_matches()` are service-role only.

**A bucket is a Tally ledger** (migration 029, 14 Oct 2026): its name is the ledger's name, from the owner's `tally-names-proposed.xlsx`, spelling included (`Fabric and Consumbale`, `Miscelleneous Expenses`, `Shopify Commerce Signapore Pte. Ltd.`). The Tally file therefore needs no mapping, and the three ledgers the order ledger also posts to are the same strings on both sides (`Easebuzz Private Limited` = GoKwik payouts, `COD receivable (Velocity)` = Velocity remittances, `Razorpay Payment Private Limited`; `bank-match.test.ts` checks them against `ledger.ts`). The list is `BUCKETS` in `supabase/functions/_shared/bank-match.ts` and is mirrored by the migration (a test compares the two). Not ledgers: `Returned or reversed (no entry)`, `Founder card payment (no company entry)`, and `Purchase Accounts` (a Tally group, kept as the bucket for fabric and supplier-bill payments: a payment of ₹5,000 and over settles the supplier's invoice, so the Tally file posts it to that supplier's own ledger, linked per payee; that link is still to be built). `Myntra receivable (order control)` is a bucket too, for Myntra's payouts.

What changed from the first list: salary, rent, software, telephone and travelling split into several ledgers (Salary Payable, Director Salary Payable- Rohan Tuteja / Adrija Halder, Staff Welfare Expenses; Rent Payable, Rent - Director Resident; Software Expenses @ 18% / Software Expenses / Subscription Charges / Apps Charges; Telephone and Internet Expenses GST / Telephone & Internet Expenses; Travelling Expenses / Car Fuel Expenses / CAR SERVICE EXPENSES), `GoKwik payout` → `Easebuzz Private Limited`, `Velocity COD remittance` → `COD receivable (Velocity)`, `Velocity wallet recharge` → `Velocity Prepaid Recharge Account`, `Meta ads (invoice payment)` → `Facebook India Online Services Private Limited`, the `To confirm: …` family → `Suspense` (cash deposit → `CASH AT POS DELHI`, machinery → `Sewing Machine GST`). `Purchase Accounts` and `FINANCE COST` (interest and other finance costs) were kept under their old names after the owner asked on 14 Oct 2026 (migration 030, which also added `Myntra receivable (order control)`).

**`Wholesale (accountant books)` (migration 049, 18 Nov 2026):** the owner's wholesale business (Aggarwal Traders, Wakum India) is booked by the accountant in his own books, so the ERP makes no entry. It is a bucket of kind `ignore` (a line under it is `ignored`, needs no bill, and is left out of the Tally file), like the founder's own card payments. The payee rule `agarwaltraders` files under it; a note word that still says `purchase` disagrees with it, so a new Aggarwal payment goes to *needs review* for a person to decide, never moves silently. Wakum India's RTGS credits have no payee, so each is filed by hand.

**Moving the data (migration 029, run 14 Oct 2026 on 160 lines and 17 rules):** a line or rule on a bucket that became one ledger moved to it; one that became several moved to the closest (Salary Payable, Rent Payable, Software Expenses @ 18%, Telephone and Internet Expenses GST), except a decided salary payment of exactly ₹50,000 naming a director, which went to that director's ledger. 19 decided lines moved and each is logged in `finance_line_log` as `renamed`; no decision was undone (`decided_by`, `decided_at`, status unchanged). A re-match then recomputed the undecided lines with the new rules (6 changed: ChatGPT/Claude, KwikChat, Shopify, Amazon, fuel). Decided lines the owner may want to check: the split buckets' lines default to the first ledger, so a payment that belongs to `Rent - Director Resident`, `Staff Welfare Expenses`, `Software Expenses` (no GST bill) or `Telephone & Internet Expenses` (no GST) has to be refiled by hand.

## Taking an upload back (migration 026)

Each upload on the Bank & card and Velocity wallet pages has a **Delete** button (an "Uploaded files" list on the Velocity page; "Statements uploaded" on the Bank page, which also lists the GoKwik reports). It asks the server for a **dry run** first and shows what would happen; only "Delete this upload" deletes. Nothing is deleted unless the request says `dry_run: false` exactly.

- **What goes:** the upload's record and the lines it brought in. A line is stored once, by the first upload that had it, so a line another upload of the **same account / ledger** also covers (that upload's period contains the line's date; a statement or report holds every line of its period) is **moved to that upload, not deleted**. That upload's new/duplicate counts are corrected.
- **What falls back:** the bank matching is re-run straight after, so a payment only the deleted upload proved goes back to "suggested" (bank payments proved by deleted Velocity top-ups or GoKwik payouts; Velocity top-ups lose their bank payment when the bank statement goes).
- **A person's decision:** lines a person filed go only when their own statement goes (the confirmation counts them: "N were filed by you"); a confirmed match to a deleted proof stays as filed.
- **GoKwik:** payments carry the file that last held them (`source_file`), so deleting a report removes the payments still attributed to it; a payment also in a later report goes with whichever file last carried it (upload that report again to bring it back).
- **Log:** every delete is written to `upload_deletions` (who, when, what, counts), shown as "Recently deleted" under the list. Admin read only. A Meta (or other vendor) invoice cannot be deleted from here: `velocity_delete_invoice` only touches `vendor = 'Velocity'`.
- **Functions:** `finance-import` (`delete_statement`, `delete_gokwik`) and `velocity-import` (`delete_ledger`, `delete_invoice`); SQL `finance_delete_statement`, `velocity_delete_import`, `velocity_delete_invoice`, `gokwik_delete_report` (service role only; atomic), `gokwik_reports()` (admin, for the list).

## Not built yet

- The Tally import file from this data and the ledger (needs the accountant's chart of accounts, voucher types and numbering).
- Myntra settlements (no settlement has landed yet).
- Reading vendor invoices automatically (Gmail read access is a later session); GoKwik/Easebuzz fee invoices for the GST input credit.
- Questions for the accountant (RTGS ₹7.82L and the cash deposits, the founder's ledger, GoKwik receivable at 30 Sep, TDS on Meta, closing stock) are collected only when the owner asks for the list.

## The sweep FD and cash withdrawals (19 Nov 2026, migration 055)
The ICICI current account has a **sweep FD** (`FDR (022510011444)`, a ledger the accountant already has under Investments, with `Interest on FDRs` as its income: he adds the interest to the FD ledger, ₹64,356 in April to September). When the current account runs short the bank moves money from the FD ("022510011444: Rev Sweep From"), and it closes small FD slices ("022510011444: Closure Proceeds"). These are movements between the owner's own accounts, never income or expense: bucket **`FDR (022510011444)`** (kind transfer), and the Tally file gets Dr ICICI Bank / Cr FDR (022510011444). A cash withdrawal at the bank ("CAM/.../CASH WDL/...") goes to bucket **`Cash`** (Dr Cash / Cr ICICI Bank). Two "contains" rules of the owner's own file them (`022510011444`, `CASH WDL`); the engine only honours a rule whose bucket is in `BUCKETS`, so **the `finance-import` function must be redeployed from this code** for new lines to file themselves (the first eight, 1 to 11 Nov, were filed by hand through the logged path: ₹4,25,000 reverse sweeps, ₹4,747 closure proceeds, ₹20,000 cash). Interest the FD pays out is also a credit to the FD ledger, as the accountant keeps interest on it.
Also corrected: the directors' payee rules had been remembered under `Salary Payable` on 6 Nov, which counted their ₹50,000 each as staff salary; they now settle `Director Salary Payable- ...` (the note word `fsalary` no longer points at staff salary in the owner's note list). October's staff salary, from the first days of November, is ₹1,03,852 (five payments).

## Your own headings, saved rules, and Cashfree (23 Dec 2026, migration 066)

- **Buckets on screen:** every place a line is filed uses one list that can be searched, with **New bucket** at its foot
  (`components/BucketPicker.jsx`): a ledger Tally already has, or a new name with its Tally group, which the next export creates
  (`finance_bucket_add`). The *New bucket* button above the lines opens the same form and files nothing. A line's bucket is chosen by pressing it on the line (a suggestion also has
  *Confirm*); ticked lines are filed together from the bar at the bottom of the list. The matching reads added buckets from
  `finance_buckets` (`Ctx.added`), so rules and note words can point to them without a code change. A customer's own ledger is such a
  bucket.
- **Saved payee rules** are listed there and can be removed (`finance_rule_delete`, then a re-match).
- **Not a company expense:** `Personal (not a company expense)` is for a **card** charge. A payment from the company bank account can never be filed where it makes no
  entry (only a returned or reversed pair): the bank balance would not agree. `finance_line_assign` and `finance_note_set` refuse it.
- **A Cashfree handle names nobody** (any company is paid through it). The three saved masked rules to the Velocity wallet were removed; a payment is Velocity's when
  the payee says Velocity / shipfast, or a Cashfree payment with no other word on it is proved by the wallet ledger. Otherwise the note word decides: `shipping` →
  the wallet, `packaging` → Packaging Expenses (`mayBeVelocity` in `_shared/velocity-ledger.ts`).


## GoKwik keeps its own bills out of a payout (October and November 2026)
The settlement report's `gokwik Deduction` column is what GoKwik took out of a payout for its own invoices; its `Credit` column does not take it off. The importer keeps the column (`gokwik_payments.deduction`, migration 064) and a payout is matched on what reached the bank (credit less deduction). A report uploaded before this was read fills the column when it is uploaded again. The order ledger books the payments in full; the Tally file books the shortfall against GoKwik's bills. An Easebuzz credit filed by hand also counts as accounted for on the Accounting page when the report has a payout with its bank reference and the same amount (`src/lib/gokwikProof.js`).

The Accounting page also blocks a month's file while the report shows settled payments the stored ledger has not booked (it was calculated before the report was loaded), and looks for GoKwik's deductions from the books' start, so that an earlier month's deduction settles that month's GoKwik bills and this month's settles this month's.
