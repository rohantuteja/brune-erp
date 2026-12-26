# Accounting (main menu, admin only): month checklist and the Tally file

Built 18 Nov 2026 at the owner's request. A page of its own in the main menu (not an Analytics tab): pick a month, see every step still to
do before that month's Tally file can be generated, then generate the file. Nothing is sent to Tally: the accountant imports a JSON file.

## The checklist (`src/lib/accountingChecklist.js`, `accountingData.js`)
Worked out live from what the ERP holds. Each step is done, to do, or information; a to-do step marked **blocks the file** keeps the
Generate button disabled.

| Section | Step | Blocks the file? |
|---|---|---|
| Uploads | the month has ended | yes |
| | ICICI statement runs to the month end (its end date is its LAST TRANSACTION: up to 3 days short is a note that does not block, for a holiday with no transaction; more than 3 blocks) | yes |
| | Kotak card statement covers the cycle ending on the 20th | yes |
| | every Easebuzz credit of the month in the bank is matched to a GoKwik payout line (the bank decides, not the date of the last transaction: payments made in the last days of the month are paid out, and listed in the report, next month; a first version compared the last transaction date and wrongly blocked October on 18 Nov) | yes |
| | Velocity wallet ledger runs to the month end (same 3-day tolerance, same reason) | yes |
| | Myntra settlement reports (how far loaded) | information |
| | GSTR-2B loaded for the month | no |
| Bills | no bill waiting for review | yes |
| | every invoice in GSTR-2B has its bill (only once a 2B is loaded) | yes |
| | the regular supplier invoices (Meta, Velocity, GoKwik dated the 1st of the next month; Easebuzz the last day) | no |
| Clear up | every bank and card line of the month has a bucket | yes |
| | no order needs attention | yes |
| | no order placed in the month is waiting for a Unicommerce invoice (sales are booked on the order date) | yes |
| | no order held back by an outage; the ledger refreshed in the last 36 hours (stale = asked, not blocking) | held: yes |
| | open items (awaiting payout / settlement / return, RTO on the way): they close by themselves | information |
| Tally | every ledger the file uses (order-ledger accounts, bank buckets, the ledgers of the month's bill vendors) is in Tally (`tally_ledgers.status = in_tally`); the others are listed with "to be created / renamed / not in the list" | yes |

**No GST step (owner's correction, 18 Nov 2026).** The checklist has no "file GSTR-3B" or "record it" step and no GST section: GSTR-1 and GSTR-3B are
filed from Tally once the month's data has been imported, so they cannot be a condition for making the file. Only the GSTR-2B matters here (Uploads:
loaded for the month; Bills: every invoice in it has its bill, is booked from it, or is one the accountant books), because it decides which supplier bills
exist to be booked. The GSTR-3B screen under Analytics stays as a working sheet; its "I filed" button only carries the closing credit into the next month.

**A supplier's own ledger that Tally lacks (migration 048, 18 Nov 2026).** A vendor saved with "it is not in my Tally yet" (`vendors.ledger_new`) is a
ledger the file creates. Such ledgers were not in `tally_ledgers`, so the checklist reported them as "not in the list of Tally ledgers" and blocked the
file (VIPUL ENTERPRISES, Mittal Hosiery Private Limited (Delhi), PicknPack Solutions India Pvt Ltd, 18 Nov). Migration 048 adds them to `tally_ledgers` as
`will_create` under Sundry Creditors and a trigger on `vendors` does the same for every vendor saved later, so the file's ledgers section and the
"imported" marking both cover them. What still blocks is only a ledger waiting to be renamed by hand in Tally, or a name that is in no list at all.

**Wholesale was the accountant's from 18 Nov to 23 Dec 2026; the ERP books it now** (see the last section). What follows describes October's lines.

**Wholesale is the accountant's (owner, 18 Nov 2026).** Aggarwal Traders (fabric) and Wakum India (a customer) belong to the wholesale business, which the accountant
books in his own books. In the ERP: a bucket **Wholesale (accountant books)** (kind `ignore`, migration 049; a line filed under it needs no bill and is left out of
every voucher and the ledger check), the three Aggarwal payments / receipts of October filed under it (₹8,46,258 and ₹6,92,392 paid on 20 Oct, ₹15,00,282 received
from Wakum India on 13 Oct), the payee rule `agarwaltraders` pointing at it, and the three Aggarwal invoices (1068, 1069, 1070, ₹15,38,607, uploaded the same day)
marked **"the accountant books this one"** (`gstr2b_handled`): the bills stay in the ERP (PDF, GST check, 2B matching), but no purchase voucher and no stock entry is
made from a bill whose supplier GSTIN + invoice number is in that list (`isHandledBill` in `gstr2b.js`; the purchase-voucher builder must use it). The GSTR-3B credit is
unchanged (the invoices are in the UP GSTIN's 2B). A future Wakum India receipt arrives as an RTGS credit with no payee and is filed under the bucket by hand.

## Purchase and Payment vouchers (`tallyBooks.js`, 18 Nov 2026; migration 050)
Built after the owner's go ("build the purchase vouchers and the payments"; numbering "as per the standard", he does not mind). Rules:
- **Purchase** (one per accepted bill dated in the month; opening bills, `tie_out` suppliers such as Easebuzz and bills marked "the accountant books this one" make none).
  A fabric bill whose lines are all in kilos or metres (and add up to the invoice within ₹1) is an **Item Invoice**: `KNITTED FABRIC` (KGS) or `Shirting Fabric` (MTR), rate and
  quantity as printed, godown `Main Location`, batch `Primary Batch`, accounting allocation `Purchase Raw Material`, HSN from the line (the accountant's own `Purchase UP`
  sample, `Purchase UP_CF_17921.xml`). Every other bill is an **Accounting Invoice** against the supplier's expense ledger (his `GST EXPENSES` vouchers, which his Day Book
  shows are invoice-view vouchers). Voucher number = reference = the supplier's invoice number; party GSTIN and state (from the GSTIN), place of supply Uttar Pradesh;
  `IGST Input  UP`, or `CGST Input UP` + `SGST Input UP` halves; the paise of the invoice on `ROUND OFF`; the supplier's own bill (New Ref, or Agst Ref against an advance).
  A line in another unit makes the whole bill an accounting invoice (stated on the page); a supplier with no expense ledger is a problem that blocks the file.
- **Tax deducted at source:** `vendors.tds_rate` + `tds_ledger` (migration 050): the supplier is credited the invoice less TDS (rounded to the rupee, on the amount before GST) and the TDS ledger the TDS.
  Meta is flagged `tds_to_confirm` and has no rate yet (the owner is to ask the accountant for the ledger): the page lists it as a to-do, not a blocker.
- **Payment** (one per bank payment, ICICI only: the card is the card journal, not built). `ERP/PY/2627/<bank line id>`, dated by the bank, the reference in the narration is the long number inside it
  (UPI / NEFT / IMPS), the bank's date marks it reconciled. A line in a bucket that needs a bill (and in the group `Purchase Accounts`) is a **supplier payment**: it is posted to the
  supplier's ledger, never to the expense (the bill already booked it). Which supplier: a person's link (`finance_lines.vendor_id`), a bucket that is a supplier's ledger,
  a remembered payee (`finance_payee_vendors`), the exact amount of one to three of a supplier's bills, a payee seen on another line, a name in the payee or in the word the payer typed (`Airtel`, `AirtelOfficeBil`). What none of these
  places is asked on the page (a picker: remembering the payee is off by default, a person's own name must not become a supplier). Any other bucket is posted straight to its ledger.
- **Settling bills:** one supplier at a time in date order, a bill opens (New Ref) before the payments of its day; a payment settles bills by the exact sum of up to three, else oldest first;
  what no bill takes is an **Advance** (`ADV-<reference>`), which the supplier's next bill settles first (Agst Ref) before it opens its own New Ref for the rest. Earlier months' payments count, so
  an October advance settles the November invoice. Opening bills (before 1 Oct) take payments but make no voucher (Meta's September invoice is paid by the 1 Oct payment).
- **A prepaid account is not settled bill by bill** (a bucket of kind `asset` that is a supplier's own ledger: Velocity's wallet): each top-up and the monthly invoice is a New Ref of its own.
- **Receipt** for a bank credit that is not an order payout. Left out: ignored lines (wholesale, returned pairs, the founder's card payments) and the payouts the order ledger already receipts.
- **File order:** a voucher that opens a bill (Sales, Purchase) goes before the vouchers that settle it on the same day. The accountant's own export keeps an invoice voucher's entries under
  `ledgerentries` and an accounting voucher's under `allledgerentries`: the file now does the same (it wrote `allledgerentries` for every voucher before), and the bank line carries
  Tally's own keys (`transactiontype`, `bankersdate`, `paymentfavouring`, `instrumentnumber`).
- **Supplier ledgers are created with their details** (owner's rule, 18 Nov): bill by bill, GST registration type, GSTIN, PAN, state, country, mailing name, from the supplier record (`partyDetails`).
  Address and pincode are on the supplier since migration 051 (read from the invoices of Vipul and PicknPack; Mittal Hosiery and Nykaa have no invoice copy yet, so none). **What his own files prove**
  (18 Nov): the accountant's exports hold vouchers (Day Book, XML samples) and the trial balance, no ledger MASTER export; the Day Book shows what Tally keeps on a supplier (mailing name, address
  lines, pincode, state, country, GSTIN, PAN, registration type) and that a list of strings is written `[{ metadata: true, type: 'String' }, line, ...]`. The voucher keys used for purchases
  (`partyledgername`, `partygstin`, `statename`, `placeofsupply`, `gstregistrationtype`, `vchentrymode` ...) are copied from them. The master keys (`ledmailingdetails`, `ledgstregdetails`,
  `ledstatename`, `incometaxnumber`) are Tally's own TDL names, not in his files: the copy-company import of the test file confirms them.
- **An Airtel connection with no GST invoice** (owner, 18 Nov): its payment (₹960.82 on 3 Oct, "AirtelOfficeBil") is filed under `Telephone & Internet Expenses` (no GST), straight to that ledger, and the payee rule `adrija` points there. The registered connection's invoice (₹1,060.82, GST) is a bill like any other.
- **Checked on the real October 2026 data (18 Nov):** 18 purchase vouchers (8 fabric item invoices, 10 expense bills) add up to the bills (₹8,45,020.16; Aggarwal's three wholesale bills and Easebuzz's tie-out
  left out); 52 payment vouchers (₹14,34,270.07) equal the 52 matched bank payments (the one the ERP first could not place, ₹960.82 to "adrija", is Airtel's: the word the payer typed on it,
  "AirtelOfficeBil", places it; it is an advance until its bill is uploaded); every voucher sums to zero (stock items included); advances ₹89,019 to Shree Vinayak (for the 3 Nov invoice) and bills unpaid at month end are listed.
- **Card journal** (founder's Kotak card, 18 Nov): one Journal per statement cycle (21st to 20th) dated the 20th, only for days the uploaded statement covers; Dr what was bought, Cr
  `Rohan (Director Personal Credit Card)`. A supplier's charge goes to its ledger like a bank payment (an advance until its invoice, then settled against it: Google's ₹383.50 paid on 3 Oct, invoice
  dated 31 Oct), the rest to their ledgers (Software Expenses, Subscription Charges, Car Fuel, Telephone & Internet Expenses); undecided lines go to `Suspense` for the accountant to clear (October:
  YouTube ₹149 and a ₹40.71 GST charge). The founder's own card-bill payments and reversal pairs make no entry. October: 9 charges ₹12,341.56.
- **Easebuzz correction:** a confirmed, unvoided `gateway_trueups` row becomes a Journal dated its `voucher_date` (October: Dr Payment Gateway Expenses ₹0.47 / Cr IGST Input UP ₹0.47).
- **Input GST of a bill its supplier has not filed** (the GSTR-2B of the bill's month is loaded and does not list it) is booked to `INPUT NOT CLAIMED FOR INV NOT IN 2A`, and a journal moves it to the input
  ledger in the month a later GSTR-2B shows it. October: Shree Vinayak SVF/26-27/265, ₹517.50. With no GSTR-2B loaded nothing is parked.
- **Provisions: Meta only** (`Marketing Expenses Provision` against `Provision for Expenses`, the accountant's own ledgers): at the month end a Journal provides for the month's spend, taken from the invoice
  dated the 1st of the next month (before GST); on the 1st of the next month it is reversed, the day the invoice itself is booked in full. A month whose Meta invoice dated the 1st is not in yet is reported and
  BLOCKS the file (the month would miss its cost; October: Meta 2380957097, ₹3,37,967.03, provided on 31 Oct). **Velocity is NOT provisioned** (owner, 18 Nov 2026): it is booked on its invoice date, as the accountant's
  books have always done (his Day Book books the 1 Sep Velocity invoice on 1 Sep, his Tally has no Velocity provision ledger); the ledger `Shipping Expenses Provision` added by migration 052 was dropped again (053).
  To provision another supplier add it to `BOOKS.provisions`. October is the first month the ERP provisions, so Meta's 1 Oct invoice (September's spend, ₹5,04,308.30) is booked as October expense; if the accountant
  booked a 30 Sep provision for it, `app_settings.provision_opening` = `{"Meta": 504308.30}` makes the file reverse it on 1 Oct. **Set it only when his Trial Balance at 30 Sep shows `Provision for Expenses` closing
  at that amount**: the files held (Day Book and Trial Balance of 13 Oct) show none at 30 Sep, and an unverified reversal would be wrong.
- **Stock items on sales and credit notes:** the goods of a sale or a return with their pieces are `BRUNE LADIES DRESSES` (HSN 6204, godown `Main Location`, batch `Primary Batch`, rate = amount / pieces);
  the COD charge, return fee and taxes stay ledger lines; the ERP's own fee invoices have no pieces and stay accounting invoices. October: 544 sales and 101 credit notes are item invoices, 571 and 105 pieces,
  the same rupees as the ledger (₹7,72,538.08 and ₹1,40,474.66), 1,307 vouchers in all, every one balanced.
- **Month-end journals the accountant booked by hand, now made by the ERP** (owner, 19 Nov 2026: "end to end accounting"; `tallyMonthEnd.js`, copied from his September Day Book): **GST output**
  (Dr `IGST OUTPUT UP` / `CGST Output UP` / `SGST Output UP` for what the month's sales and returns left on them, Cr `GST Credit Ledger UP`, whole rupees, the paise on ROUND OFF: his #100) and **GST input**
  (Dr `GST Credit Ledger UP`, Cr the three input ledgers: his #300931), both worked out from the month's own vouchers so the ledgers end at zero (the test reproduces his September journals to the paisa:
  ₹35,675 + 0.35 and ₹1,41,894 + 0.23); **directors' salary** (Dr `Director Salary` ₹1,00,000, Cr each payable ₹50,000: ₹3,00,000 each over the six months in his Trial Balance); **staff salary** (Dr `Salary Expenses`
  / Cr `Salary Payable`: a month's salary is what the bank shows paid to `Salary Payable` from the 25th of the month to the 24th of the next (month-end advances, then the payments of the first
  weeks; this matches the accountant's books for September to November). Without any such payment the file waits for the statement; the page notes when the statement stops short of the 24th. `app_settings.salary_expense`
  = `{"2026-10": amount}` exists only as an override); **rent** (Dr `Rent Sector 63 Noida` / Cr `Rent Payable`, ₹18,000 a month: the figure of his September journal #300927 and the Rent Payable he closed September
  with; `app_settings.rent_monthly` replaces it if the lease changes; the Accounting page shows a note saying where the figure comes from). **The landlord's payment** (bank bucket `Rent Payable`) only clears Rent Payable:
  he is paid the following month for what was accrued at the end of the month before (the November books: ₹45,172 paid on 11 Nov cleared the 31 Oct accruals), so splitting it into rent
  and electricity booked the electricity twice. The month's electricity is an own journal (Dr `Electricity Expenses` / Cr `Rent Payable`) entered from the bill; the checklist asks for it
  without blocking the file. A charge on the founder's card that a person filed under an expense heading, with no supplier to be found, is booked to that heading in the card journal. Rent Payable ends October at ₹18,000 Cr as in his books. October: GST output ₹32,210 (the same ₹32,210.01 as the GST
  view), GST input ₹1,17,196 (the ₹517.50 parked on the not-in-2A ledger is not claimed). Still the accountant's own (periodic, not monthly): depreciation, the audit fee, wholesale.
- Not in the file yet: the opening bills of the orders sold before October. (Stock journals: see "Stock" below.)

## The Tally file (`tallyVouchers.js`, `tallyJson.js`)
First version, as the owner asked: a file, not a sync. The order ledger's entries are grouped into vouchers exactly as the ledger holds
them (the owner's rule: reproduce the ledger event by event, nothing lumped into monthly journals):

- **Sales** (type `Sales`): each Unicommerce sale invoice and each ERP fee invoice (₹99 return fee, retained COD charge): Dr Customer (or
  Myntra receivable) / Cr GST SALES + output tax. Party, place of supply (the order's state in Tally's spelling, "Jammu & Kashmir"),
  Unregistered/Consumer, an *accounting invoice* (no stock items). A New Ref bill named by the invoice number.
- **Credit Note**: Unicommerce's and the ERP's own: clears the customer's bill (Agst Ref) of the sale invoice.
- **Receipt**: one per UTR (gateway payouts, COD remittances, Myntra settlements), dated by the bank, the UTR as the bank instrument number,
  a bill per order on the receivable (Easebuzz, COD receivable (Velocity), Myntra receivable).
- **Journal**: the per-order clearing of the customer's bill: gateway payment, COD delivery, store credit used and issued, goodwill, round off.
  Numbered `GW/<order>/<ddmm>` (gateway), `COD/`, `SC/`, `SCU/`, ...; a second one on the same day gets `-2`.

Format: JSON in the shape of TallyPrime's own Day Book export of the same vouchers (the accountant's `DayBook.json`): `tallymessage` of vouchers,
a debit has `isdeemedpositive: true` and a negative amount, a credit a positive one, dates `YYYYMMDD`, a stable GUID per voucher (a second import
is recognised, not duplicated). **Only the keys an import needs are written; the import itself has not been tested on a real Tally.** Hence the
**small test file** (3 vouchers of each type): import it into a COPY company first; whatever Tally says goes into `tallyJson.js` (one place).

Built-in checks shown after generating: every voucher sums to zero in the file; every ledger's debit and credit total in the file equals the
order ledger's own; no voucher was left out (an order with no state, or a set of entries that does not balance, is left out and named).

**Field order in stock lines (26 Dec 2026).** Tally reads an item line's fields in order: `isdeemedpositive` / `islastdeemedpositive` must come
**before** `rate`, `amount` and the quantities, and a sale must say `false`. Left out, or written after them, Tally stores the sale as minus one piece
and it ADDS to stock (November showed 3,551 dresses instead of 2,061; the money was unaffected). Re-importing the corrected vouchers alters them in place.

## The ledgers file (`tallyLedgers.js`, migration 046)
Tally imports ledgers from a file of the same kind as the vouchers, and reads an import file's messages in order, so the ledgers the file needs that are
not in Tally yet are created by **the same file: they come first, then the vouchers** (the owner's idea, 18 Nov 2026; `withLedgers`). A separate ledgers
file stays available as a fallback if Tally refuses a combined file (untested). Built from tally_ledgers (the ledger list): built from `tally_ledgers` (status `will_create`, each under its group; the customer control ledgers
bill by bill and Unregistered/Consumer), nothing typed. Seven today: Customer (order control), Myntra receivable (order control), Goodwill credits, Myntra
Return Fees, Myntra Commission (added to the list by migration 046), Tax Deducted at source 26-27, Tax Collected at source 26-27. **Renames (3) are not in
the file**: the accountant does them by hand (Alter Ledger), because an import cannot be trusted to rename rather than make a second ledger next to a year
of vouchers. The ledgers the file creates do not block the checklist (information only); the 3 renames and any name not in the list do. After the first real import
the owner presses "The accountant imported this file into Tally" (and "I renamed them" for the renames): `tally_ledgers_mark`, admin only, logged in
`tally_ledger_log`; the ledgers are then in_tally and later months do not create them again. The master shape (`metadata.type` Ledger, `parent`, `isbillwiseon`) is Tally's own pattern but, like the
vouchers, **has not been imported on a real Tally**: try it on a copy company.

## Not in the first version (listed on the page)
Purchase vouchers from the bills (the gateway true-up), payment and receipt vouchers for the other
bank lines (salaries, rent, suppliers, Suspense), the card journal (`Rohan (Director Personal Credit Card)`), stock items on sales and the monthly stock
journal, the Meta and Velocity month-end provisions, an export log that stops an already-exported voucher from changing (rule: an entry exported to
Tally is never changed; a correction is a new document dated when it is found). Decisions still open are in the memory notes `tally-accountant-answers`
and `tally-ledgers-to-create`.

## Voucher types and ledger names: as his Tally has them (checked on his Tally, 22 Dec 2026)
The first real import was refused with **"Referenced master is missing: Voucher Type"**. His Tally has **no voucher type called `Purchase`**: Tally's own purchase type
is renamed **`Purchase UP`**, with **`GST EXPENSES`** under it. (The note of 18 Nov that these were voucher *names* was wrong.) The file uses: **Sales, Credit Note,
Receipt, Payment, Journal, Stock Journal**, **`Purchase UP`** for fabric bills and **`GST EXPENSES`** for service and expense bills.

The ERP keeps its own ledger names; the file is written in Tally's (`TALLY_NAMES` in `src/lib/tallyJson.js`): Velocity Prepaid Recharge Account → `Velocity Wallet
Recharge`, COD receivable (Velocity) → `COD Receivable (Velocity)`, Cash and `CASH AT POS DELHI` (the wholesale cash deposits, owner 22 Dec) → `CASH IN HAND` (the accountant's cash
ledger; Tally also has `Petty Cash`), PicknPack,
Mittal Hosiery (Delhi), VIPUL ENTERPRISES and the TDS ledger. Ledgers Tally already has are never sent again as masters (a bare or different master could overwrite
the accountant's). **`FINANCE COST` (a group in Tally) has no ledger**: the file's checks warn, and Tally refuses those vouchers until a ledger exists or the
owner names the one to use.

**Proven on his Tally (November, 22 Dec 2026):** the ledger masters, sales, credit notes, journals, payments, receipts, `GST EXPENSES` bills and a `Purchase UP`
fabric bill (metres and rates into stock, supplier invoice number, bill-wise reference) all import with no exception. Tally numbers `Purchase UP` vouchers itself
(automatic numbering); the supplier's invoice number stays in "Supplier Invoice No.". Not yet tried: the month-end journals and a whole month in one file.

Stock: sales stay accounting invoices (no stock items); closing stock stays a journal, as the accountant does it today
(a stock journal turning fabric into dresses and work in progress, and his own entry for the wholesale stock). The ERP will generate that monthly Stock Journal from
the cutting and production data (next slice).

## How each "covers the month" step decides (checked 18 Nov 2026)
Each date a step reads has a different meaning: a **bank statement** and a **Velocity ledger** end at their last transaction; a **card statement** ends at its billing date
(the period in the PDF header, exact); **GoKwik's report** is judged by the bank (every Easebuzz credit of the month matched to a payout), never by the last transaction
date, because payments made on the last days of a month are paid out in the next month and appear in the next month's report.
- **Advances name the invoice they will settle (19 Nov 2026).** One invoice is often paid in several parts, the first before it is even dated (Shree Vinayak: ₹15,000 on 10 Oct + ₹74,019 on 27 Oct towards
  invoice SVF/26-27/306 dated 3 Nov, ₹89,061). In October both are advances on the supplier (the invoice does not exist in October's books); in November the invoice's voucher settles BOTH (two `Agst Ref` lines) and the
  ₹42 left is its own open `New Ref`. The Accounting page now groups the advances by supplier and invoice and says so, instead of listing "two advances paid before the invoice": `buildBooks` gives each advance
  `against` { no, date, total, stillDue } from the supplier's uploaded invoices dated after the month.
- **A supplier's discount (migration 054, `vendor_invoice_discounts`, 19 Nov 2026).** When a supplier accepts less than its invoice, the invoice is booked IN FULL as the supplier issued it (the input GST is the invoice's, a discount after the invoice does not
  change it) and one small journal clears what is left: Dr the supplier (`Agst Ref` the invoice) / Cr `DISCOUNT RECEIVED` (`ERP/DS/2627/<invoice id>`, dated the invoice date). One row per invoice: `invoice_id`, `amount`, `ledger`,
  `reason`; admin functions `vendor_invoice_discount_set` / `_clear` exist, a screen for them does not. First use: Shree Vinayak SVF/26-27/306 (dated 3 Nov, ₹89,061): the supplier quoted ₹89,019, was paid that in two
  parts (10 and 27 Oct), then invoiced ₹89,061; the owner confirmed it is paid in full, so ₹42 is the discount. October shows the two payments as advances against it; November books the invoice (advances `Agst Ref` ₹15,000 + ₹74,019,
  ₹42 `New Ref`) and the discount journal; the supplier ends at nil and is not listed as unpaid. A discount not less than the invoice is a problem, not a journal.
- **The banner adds up (19 Nov 2026).** "16 of 19 steps done: 2 must be finished before the file, 1 other is a to-do that does not stop it", and the steps that stop the file are listed by name under it (it used to say "2 steps to finish" and, next to it, "1 more to do that do not block the file", which read as a contradiction).
- **A supplier invoice that does not carry our GSTIN (19 Nov 2026, Google 5722067380, ₹975 + IGST ₹175.50 = ₹1,150.50, billed to our PAN only).** The supplier reports it against no GSTIN, so it never appears in GSTR-2B and the GST cannot be claimed; it would sit on the parking ledger for ever. Done: the bill is voided (kept with its PDF and the reason) and the card charge is filed to the non-GST `Software Expenses`, so the whole ₹1,150.50 is expense, no input GST, nothing parked. The accountant booked the same charge in September as `Domain Expenses Non GST` (card journal 20 Sep), same effect on profit. The owner has added the GSTIN to the supplier's billing profile, so later invoices carry it. A card charge of this kind is filed by hand to `Software Expenses` until then (the payee rule sends it to `Software Expenses @ 18%` and a supplier advance).
- **Meta's TDS (owner, 19 Nov 2026): not an ERP step.** Meta's own method: do NOT deduct TDS from the invoice; pay the full invoice, deposit the TDS yourself, send Meta the TDS certificate and Meta refunds the amount. The ERP already books the full invoice and credits Meta the full amount, so there is nothing to apply and the "Tax deducted at source not applied for Meta" to-do was removed (`vendors.tds_to_confirm` = false). If a TDS deposit and Meta's later refund appear as bank lines, the deposit is a debit and the refund a credit on Meta's ledger (a refundable amount); whether and when TDS must be deposited is the accountant's tax question, not the ERP's.
- **Wording fixes (19 Nov 2026).** The note "Not in the file yet: the stock journals ... Sales and credit notes carry the dress item and its pieces" read as if the sales items were missing: they are built (October: 544 of 586 Sales vouchers and 101 of 139 Credit Notes carry BRUNE LADIES DRESSES with their pieces, 571 and 105 pieces; the others are the ERP's own fee invoices and COD-fee credit notes, which have no pieces), so the last sentence was removed from that note (the description above already says it). **Rent is paid in the same month** (6 Sep, 10 Oct) and **salary in the next month**: the code comment that said the landlord is paid "in the first days of the next month" was wrong and is corrected; the entries are unchanged (rent journal on the last day of the month, the landlord's payment clears Rent Payable, the excess is electricity).
- **A gateway that takes its own invoices out of a payout (19 Nov 2026, GoKwik).** Two October payouts reached the bank lower than GoKwik's report: 23 Oct UTR YESF262966190252 (report ₹4,616.08, bank ₹3,021.58) and 26 Oct YESF262995929826 (report ₹24,046.42, bank ₹17,564.92): ₹8,076.00 together, exactly GoKwik's invoices GKHR/2627/031367 (₹7,231.00) and GKHR/2627/035032 (₹845.00), recovered from those settlements. The order ledger is unchanged (each order's receipt is what GoKwik reported). The Tally file now books such a receipt **at what the bank really received** and puts the difference on the gateway's SUPPLIER ledger: Dr ICICI Bank (3,021.58) + Dr Gokwik Commerce Solutions Private Limited (1,594.50, `Agst Ref` the bills it settles) + fees / Cr Easebuzz Private Limited (gross), in one voucher. `findRecoveries` (tallyBooks.js) finds every payout whose bank credit (matched by UTR in the narration) is lower than the ledger's receipt; `buildBooks` treats each as a payment to the GoKwik supplier (oldest bills first, or the exact ones: here 845 + 749.50 and 6,481.50), so both bills are settled and no longer listed as unpaid; `applyRecoveries` (tallyVouchers.js) adjusts the receipt voucher; the Accounting page says "2 payouts reached the bank ₹8,076.00 short: the gateway took its own invoices out", nothing to do. A shortfall with no open GoKwik bill is left as an advance on its ledger. Computed from existing data; no migration.

## Your own entries, wholesale and the last differences (23 Dec 2026, migration 066)

The layout stays one voucher per order (the accountant's per-state monthly invoices were only to save him typing; the figures agree state by state).

- **Your own entries** (Accounting page, admin): **journals** (any balanced debit / credit between ledgers) and **wholesale sale invoices** (date, number, buyer, GSTIN,
  item, HSN, pieces, rate, GST %). Both join the month's Tally file and its month-end totals; **Already in Tally** keeps one out of the file while still counting it.
  Table `manual_entries`, written only by `manual_entry_save` / `manual_entry_update` (removing keeps the row). `src/lib/manualEntries.js`, `src/pages/OwnEntries.jsx`.
- A wholesale invoice is written as an item invoice of voucher type **`SALES UP`** (GST SALES, CGST + SGST Output UP for a UP buyer, else IGST OUTPUT UP). A bank receipt
  filed under the buyer's ledger settles its invoices oldest first (`Agst Ref`); what is left is an `Advance`. The GSTR-3B working sheet adds these invoices to Table
  3.1(a); the GST view names them apart (they are B2B, GSTR-1 Table 4).
- **Bills left to the accountant** ("the accountant books this one") are listed on the same section with **Book it in the ERP**.
- A payment filed under a supplier's expense ledger that equals one of that supplier's invoices (within ₹1) settles the invoice instead of booking the cost twice.
- **Nykaa's first orders (30 Nov) are booked on 1 December**: November's books had been given to the accountant without them (`bookFrom` in `_shared/marketplaces.ts`).
- **One bill under another ledger:** Bills → open an accepted expense bill → *This bill is booked under* (`vendor_invoices.expense_ledger`, `vendor_invoice_ledger_set`).
  GoExcelsior (KwikChat) is **Software Expenses @ 18%**; only its November 2026 bill sits under Marketing Expenses, as the accountant booked November. GoKwik's COD
  fee invoices are **Commision on COD** (his spelling), from the vendor's usual ledger.
- TDS and TCS post to the ERP's own yearly ledgers and are written to his Tally as `Tax Deducted At Source 2026-27` and `TCS Deducted by Myntra-Ecom`.


## Stock (`tallyStock.js`, `stockData.js`, 25 Dec 2026)

Tally's closing quantity of each item must equal the ERP's month-end count, and its rupees the ERP's value.

| Tally item | ERP count at the month end |
|---|---|
| KNITTED FABRIC (kg), Shirting Fabric (m) | inventory snapshot: rolls, thans |
| Fabric Cutting, In Productioin (pcs) | WIP snapshot |
| BRUNE LADIES DRESSES (pcs) | Shopify stock snapshot (listed) plus the pieces made and not listed (nothing before October: Tally holds the listed 1,880 at 30 Sep) |

The month's file gets two Stock Journals dated the last day: **production** (fabric used in cutting, pieces cut, issued, completed) and **stock difference**
(count minus start, bills, sales, returns and production: stock changed outside those records, e.g. pieces added by hand in Unicommerce, a billed roll not yet
entered in the ERP). The Accounting page lists each item with its movements and the **Standard Cost rate** (ERP value / quantity) to set on the item in Tally,
applicable from the month end: that is what makes the rupees match (tested on a copy, dresses only). The start of a month is the ERP's count of the month before,
so it holds only if that month's stock is in Tally.

- Cloth bought from Aggarwal Traders (wholesale) goes to `Cotton Fabric for Ladies Dress`, not Shirting Fabric; the ERP never journals that item.
- **Tested 25 Dec 2026 on a throwaway copy:** both November stock journals import (no errors, quantity changes exact). With Standard Cost the five values match the ERP
  (within a few rupees of rate rounding). **The first time**, give each item its current rate from 1 April and each earlier month end its own rate, or Tally restates
  those dates (31 October knitted fabric jumped by ₹39,606 at the last purchase rate). The two sides of a Stock Journal need not balance.
- **October is the accountant's month** (never imported from the ERP). At 31 October the accountant's books already hold the ERP's quantities for both fabrics, cutting
  and production; only dresses differ: 1,993 (listed) against 2,216, the 223 made and not listed. For that first month the ERP makes only that one entry (dated the last day), and "Stock entries only" on the Accounting page downloads it on its own.

## Fee invoices kept out of payouts (26 Dec 2026, `src/lib/feeInvoices.js`)

Easebuzz (monthly) and Myntra (fee invoices) keep their fee out of the payout, so the payout receipts book the fee and its GST, and no Tally entry carried the invoice number. Each such invoice in the month's GSTR-2B (or a bill of a tie-out supplier) now goes into the file as a `GST EXPENSES` voucher under its own number, followed by a journal `ERP/FR/<number>` that reverses the same amounts, dated the invoice date: **no ledger balance moves**, and the order ledger and receipts are unchanged.

- An invoice already uploaded as a bill (ads, onboarding) is booked as a bill and left alone here.
- Guard: a payer whose invoices carry more GST than its payouts booked in the month gets none of them, with a note on the Accounting page (one was paid separately: upload its bill).
- Needs the month's GSTR-2B loaded (Myntra); Easebuzz also works from its uploaded bill.
- In Tally's GSTR-2B report the reversal journal shows as a negative line next to the invoice.
