# Nykaa Fashion

Nykaa Fashion is a marketplace like Myntra: Unicommerce channel `NYKAA_FASHION`, first orders on 30 Nov 2026. Nykaa sends the order to Unicommerce, Unicommerce invoices it to the end customer (B2C), Nykaa's couriers deliver it
(Bluedart, Ekart, NF Delhivery, Shadowfax: drop-ship), and Nykaa collects the money and pays us later. Unicommerce pushes the same stock pool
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
| Only the open ones | the same with `statuses: ['CREATED', 'READY_TO_SHIP']` | `status`, `statusCode` and `shippingPackageStatus` are refused |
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
- **Invoice, label and dispatch**: automatic, by its own job (`nykaa-fulfil`, next section).
- **Returns**: received automatically by its own job (`nykaa-returns`, below). Myntra's jobs leave Nykaa alone: each job reads only its own channel's rows.

Checked on the real orders (5 Dec 2026, read-only, run through the new rules locally): 12 orders, 10 invoiced (₹19,133; 5% and 18%
by price; IGST, or CGST + SGST for the one to Uttar Pradesh), 2 cancelled before invoicing (left out); every sale voucher balances on
the Nykaa receivable. Three were placed on 30 Nov (₹7,888): they are November sales for GSTR-1.

## Fulfilment: invoiced, labelled and dispatched automatically (Analytics → Nykaa)

Nykaa's orders are handled exactly as Myntra's (the owner's decision, 25 Dec 2026: automatic, the same as Myntra). The steps, the rules,
the edge cases and how to go live are in `docs/myntra-fulfilment.md`. One piece of code does both, `_shared/fulfil-job.ts`; `nykaa-fulfil`
and `myntra-fulfil` each run it on their own marketplace, so neither can touch the other's packages or stop the other:

| | Myntra | Nykaa |
|---|---|---|
| Function | `myntra-fulfil` | `nykaa-fulfil` |
| Table, one row per package | `myntra_fulfilments` (migration 037) | `nykaa_fulfilments` (migration 068, the same columns) |
| Settings | `myntra_fulfil_mode`, `_limit`, `_from`, `_last_run` | `nykaa_fulfil_mode`, `_limit`, `_from`, `_last_run` |
| Schedule | every 5 minutes | every 5 minutes, a minute after Myntra's |
| How open orders are found | the order search | the package search (above), packages `CREATED` or `READY_TO_SHIP` |
| The label file | the invoice page, then a 4 x 6 inch label page | the label alone, on a page of 1000 x 1417 points |

The page is `MyntraSection.jsx` with `market="nykaa"`: the same boxes, lists, label PDF, pick list and returns panel. One thing of Myntra's is not
on it: the "Courier labels only" tick box (there is no invoice page to leave out: Unicommerce's channel settings are label type LABEL_ONLY,
"Skip Invoice URL").

**Labels.** Each label is put on a 4 x 6 inch page like Myntra's, so both print on the same paper with the same printer settings. Checked on a
real label of each courier in use (Bluedart, Ekart, Delhivery Express and Surface, Shadowfax Express and Surface): the whole label is on
the page, nothing cut off.

**Seen on the live account (25 Dec 2026, read only).** About 15 orders a day. A package is `CREATED` with no courier; invoicing gives it the
courier, the tracking number and the label link; closing a manifest makes it `DISPATCHED`. A manifest made by hand for Nykaa has the same shape as
the ones the job makes for Myntra. That day's two open orders, run through the job in dry mode, came out as "would invoice".

**Live since 25 Dec 2026** (limit 50). The first three orders (BRUN02276, BRUN02278, BRUN02280) were invoiced and dispatched by the job.

## Returns: received automatically, as Myntra's (`nykaa-returns`)

The same job as `myntra-returns` (`_shared/returns-job.ts`, rules in `_shared/myntra-returns.ts`, actions and safeguards in
`docs/myntra-returns.md`), with tables `nykaa_returns` / `nykaa_open_returns`, settings `nykaa_returns_*` and a schedule at 52 past every second
hour (migration 069). The one difference: **Nykaa says where a returned parcel is in the return's `providerStatus`**; its `trackingStatus` stays
`STATUS_NOT_DEFINED` / `CIR_STATUS_NOT_DEFINED`. "Back with us" is `COURIER_RETURN-RTO-DELIVERED` or `CUSTOMER_RETURN-DELIVERED`
(also seen: `...-INTRANSIT`, `CUSTOMER_RETURN-OUTFORDELIVERY`). A delivered return that Unicommerce still shows as `CREATED` (no parcel
number) is left to a person, as any odd state is.

Seen on 25 Dec 2026: 36 returns open and none ever received: 18 delivered back (2 of them still `CREATED`), 4 out for delivery, 14 on their way.
Dry until `nykaa_returns_mode = "live"`; go live with a limit of 1 and have the warehouse confirm that parcel before raising it (the
receive call has not yet been made for a Nykaa return).

## Not built yet (each needs real Nykaa data first)

- **Settlement import + bank match**: needs a sample of Nykaa's payout report and the first payout in a bank statement (expected
  in January 2027). Then Nykaa's charges, TCS and TDS are booked per order like Myntra's, and its receivable
  closes. Bank bucket `Nykaa receivable (order control)` comes with it.
- **GSTR-3B**: Nykaa's TCS / TDS from the settlements; its fee invoices already match as bills by supplier GSTIN.

## Commercial terms

Nykaa's commission, charges, payment cycle and penalties are in the owner's agreement with Nykaa, which is confidential and is not
kept in this repository. The settlement import will need them (and Nykaa's payout report) when it is built.
