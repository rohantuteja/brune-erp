# Nykaa Fashion

Nykaa Fashion is a marketplace like Myntra: Unicommerce channel `NYKAA_FASHION`, first orders on 30 Nov 2026. Nykaa sends the order to Unicommerce, Unicommerce invoices it to the end customer (B2C), Nykaa's couriers deliver it
(Bluedart, NF Delhivery, Shadowfax: drop-ship), and Nykaa collects the money and pays us later. Unicommerce pushes the same stock pool
to Shopify, Myntra and Nykaa.

What differs between the marketplaces is kept in one list: `supabase/functions/_shared/marketplaces.ts` (functions) and
`src/lib/marketplaces.js` (screens; `marketplaces.test.js` checks they agree).

## Unicommerce cannot search Nykaa orders (found 5 Dec 2026)

`oms/saleOrder/search` fails with `[Vault] Internal Server Error` whenever a Nykaa order would be in its results: searching channel
`NYKAA_FASHION`, or every channel over days that have a Nykaa order. Uniware's own Orders screen fails the same way ("Something went
wrong") when filtered to Nykaa. The cause: Unicommerce stores a Nykaa customer's name and address encrypted
(`cipher:brune_NYKAA_FASHION_uniware:...`) and the search cannot read them. This is Unicommerce's bug, to report to their support.

What does work, and what the ERP uses:

| Need | Call | Notes |
|---|---|---|
| List the orders | `oms/shippingPackage/search` `{ channelCode, searchOptions: { displayLength, displayStart } }` | every package of the channel, oldest first, `totalRecords`; each names its order (`saleOrderCode`) |
| Only what changed | the same with `updatedSinceInMinutes` | `fromDate`, `dateRange` and `channel` are refused by this API |
| Read one order | `oms/saleorder/get { code }` | the code is `NYK-<Nykaa order>-<n>-1`, e.g. `NYK-48309667-2295677-2-1`, not the `NYKF…` number Uniware shows |
| Read its invoice | `invoice/details/get { shippingPackageCode }` | same shape as Myntra's; series `VAACS27091000NN`, then `101098942709100009` |

An order Unicommerce has not packaged yet (waiting for stock) is not found through the packages; nothing about it can be booked
before it has an invoice anyway. `_shared/marketplace-orders.ts` (`listOrders`) lists a marketplace either way (Myntra still by its
order search). The sold-at-zero job's all-channel search (`_shared/backorders.ts`) fails while a fresh Nykaa order is CREATED /
PROCESSING; it now falls back to searching channel by channel (SHOPIFY, CUSTOM, KITTING_INTERNAL, MYNTRAPPMP).

## What the ERP does with Nykaa orders

- **Pipeline Health velocity** = Shopify + Myntra + Nykaa (`pipeline_health()`, migration 056: new column `nykaa_velocity`; the split
  under the velocity shows `Shopify + Myntra + Nykaa`). `myntra-velocity` v2 keeps one row per piece of every marketplace order in
  `myntra_order_lines` (the name is historical; `channel` says which), each marketplace on its own so a problem with one never stops
  the other. Nykaa is listed through its packages: all of them on the first run, then only those updated since the last good run (with
  an hour's margin) plus the stored orders, to keep Supabase egress down. Same counting rule as Myntra (ordered − cancelled − returns
  received, never below zero per SKU).
- **Order ledger** (`accounting-ledger`): Nykaa orders are read like Myntra's (`buildMarketplaceFacts`), named by their Unicommerce
  invoice number, booked on Nykaa's order date against **`Nykaa receivable (order control)`**, and stay `awaiting_settlement`
  ("Nykaa Fashion collected … and has not paid us yet (monthly, net of its charges, TCS and TDS)")
  until a settlement import exists. Not invoiced yet = `waiting_invoice` under the Unicommerce code. Full runs read Nykaa from
  `app_settings.nykaa_ledger_from` (default 2026-11-01); a Nykaa listing error is recorded in `ledger_runs.summary.marketplace_errors`
  and stops nothing else. The run queue keeps `M:<code>` for every marketplace order.
- **GST view and Excel**: Nykaa's sales are in Table 7 with everyone else's and, in a month Nykaa sold, get their own Table 14(a)
  sheet and summary line. Nykaa's tax collector (TCS) GSTIN is **not known yet**: the page, the Excel and a warning check say so. Read it
  from the GST portal (GSTR-2A, TCS credits) once Nykaa has filed, then put it in `src/lib/marketplaces.js` (`ecoGstin`).
  27AAGCN3932M1Z3 is Nykaa Fashion Limited's ordinary registration (its fee invoices), not the Table 14(a) number.
- **Tally**: `Nykaa receivable (order control)` (Sundry Debtors) is in `tally_ledgers` as to be created (migration 056), so the
  Tally file creates it; its vouchers carry the sale invoice as the bill, like Myntra's.
- **Stock audit** replays Nykaa orders too.
- **Myntra's own jobs leave Nykaa alone**: `myntra-returns` reads only Myntra rows and refuses a non-Myntra order; `myntra-fulfil`
  works on MYNTRAPPMP only.

Checked on the real orders (5 Dec 2026, read-only, run through the new rules locally): 12 orders, 10 invoiced (₹19,133; 5% and 18%
by price; IGST, or CGST + SGST for the one to Uttar Pradesh), 2 cancelled before invoicing (left out); every sale voucher balances on
the Nykaa receivable. Three were placed on 30 Nov (₹7,888): they are November sales for GSTR-1.

## Not built yet (each needs real Nykaa data first)

- **Returns received automatically** (as `myntra-returns` does for Myntra): needs Nykaa returns in Unicommerce to learn which tracking
  status means "back with us", and Nykaa's return policy.
- **Invoice, label and dispatch automatically** (as `myntra-fulfil`): Nykaa penalises late shipping. Unicommerce channel settings:
  label type LABEL_ONLY, "Skip Invoice URL".
- **Settlement import + bank match**: needs a sample of Nykaa's payout report and the first payout in a bank statement (expected
  in January 2027). Then Nykaa's charges, TCS and TDS are booked per order like Myntra's, and its receivable
  closes. Bank bucket `Nykaa receivable (order control)` comes with it.
- **GSTR-3B**: Nykaa's TCS / TDS from the settlements; its fee invoices already match as bills by supplier GSTIN.

## Commercial terms

Nykaa's commission, charges, payment cycle and penalties are in the owner's agreement with Nykaa, which is confidential and is not
kept in this repository. The settlement import will need them (and Nykaa's payout report) when it is built.
