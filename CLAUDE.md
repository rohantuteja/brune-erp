# Brune ERP — Project Briefing for Claude Code

## What This Project Is

Brune ERP is an internal garment manufacturing ERP system built for Brune, a garment manufacturing business producing under 5,000 pieces/month fully in-house. It is a custom internal tool, not a commercial product.

**Owner:** Rohan (founder)  
**Deployed at:** https://brune-erp.vercel.app  
**Repo:** brune-erp  

---

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React 19 + Vite 6 |
| Backend/DB | Supabase (PostgreSQL, Auth, Edge Functions, Realtime) |
| Hosting | Vercel |
| Styling | Tailwind CSS |
| Language | JavaScript (JSX) |
| Icons | lucide-react |
| Routing | react-router-dom v7 |
| Testing | Playwright |
| PWA | vite-plugin-pwa (standalone, auto-update) |

> ⚠️ Note: Vite was chosen over Next.js. This means no server-side rendering and no native API routes. Shopify webhooks cannot be received directly — they go through Supabase Edge Functions instead.

---

## Modules Built

| Module | Status | Notes |
|---|---|---|
| Dashboard | ✅ Done | Overview metrics + pipeline health (stale-while-revalidate RPC cache) |
| Inventory | ✅ Done | Fabric rolls & thans tracking with URL-backed filters |
| Cuttings | ✅ Done | Fabric cutting runs with per-entry fabric usage |
| Production | ✅ Done | Batch production tracking (issue/complete with Shopify sync) |
| Payments | ✅ Done | Karigar (worker) payments with piece-rate breakdown |
| Costing | ✅ Done | Per-piece cost calculation with fabric + fixed + custom lines |
| Analytics | ✅ Done | Tabs: Inventory Value, Shopify Stock Value, WIP Value, Shipments, Ledger, Bank & card and Velocity wallet (admin only), Production. The Pending COD, Returns, Stock Health, Costing, Pipeline and Fabric Usage tabs were removed from the UI on 12 Oct 2026 at the owner's request (see below); nothing behind them changed |
| Master Data | ✅ Done | Reference data (karigars, fabric types, suppliers, style codes) |
| Auth / RBAC | ✅ Done | Supabase Auth + role-based permissions (admin/production_incharge/floor_supervisor/manager) |
| Shopify Inventory | ✅ Done | Read Shopify stock (Unicommerce now pushes stock to Shopify) |
| Unicommerce stock sync | ✅ Live | Batch completion, RTO and Return Prime returns → Unicommerce (see Stock sync below) |
| Monthly Snapshots | ✅ Done | 4 snapshot types: Inventory, WIP, Shopify Stock, COD Pending — each with its own Edge Function and table. The month-end jobs still run for all four; the COD Pending snapshots (`cod_pending_snapshots`) no longer have a screen |
| User Management | ✅ Done | Admin UI to create/edit users and assign granular permissions |
| Bank & card | ✅ Built (Phase 1) | Admin-only Analytics tab: upload bank statement (xlsx), founder's card statement (PDF) and GoKwik settlement report (CSV); every line matched or filed under a bucket (see `docs/bank-reconciliation.md`) |
| Velocity wallet | ✅ Built | Admin-only Analytics tab: upload Velocity's wallet Ledger Report (CSV) and monthly tax invoice (PDF); top-ups matched to the bank, charges checked against the invoice (see `docs/velocity-wallet.md`) |
| GST view | ✅ Built | Analytics → GST: a month's sales for GSTR-1 by state and rate on the ORDER date (returns on the credit note date), Shopify and Myntra apart, Excel export; reads the stored ledger, nothing written (see `docs/gst-view.md`) |
| Accounting | 🟡 First version (admin only) | Main menu → Accounting: pick a month, see every step still to do before its Tally file (uploads, bills, clear-up, Tally ledgers; blockers gate the file), then generate a Tally JSON file of the order ledger's vouchers (sales, credit notes, receipts per UTR, clearing journals) with built-in balance and ledger-total checks, or a small test file for a copy company; the file **begins with the Tally ledgers still missing** (`tally_ledgers` status will_create, migration 046), so one import creates them and then posts into them (a separate ledgers file is the fallback; renames stay manual and block until done), then "The accountant imported this file" marks them in_tally; purchase / payment / card vouchers not yet (see `docs/accounting-page.md`) **Purchase and Payment vouchers (18 Nov 2026, migration 050, `src/lib/tallyBooks.js`, docs/accounting-page.md):** bills become Purchase vouchers (fabric in kg / metres as item invoices, the rest accounting invoices), bank payments become Payment vouchers settled against the bills or as advances, a supplier payment the ERP cannot place is asked on the page, wholesale (bills marked handled, bucket `Wholesale (accountant books)`) makes no entry. No GST step: GSTR-1 / GSTR-3B are filed from Tally after the import, so they are not a condition (18 Nov 2026). A supplier ledger Tally lacks (`vendors.ledger_new`) is added to `tally_ledgers` as to be created by migration 048 and a trigger, so it no longer blocks the file. |
| Supplier filing | ✅ Built (admin only) | Analytics → Supplier filing: bills the ERP holds that the supplier has not filed (not in any loaded GSTR-2B), tracked across months, grouped by supplier with a copyable reminder and a record of reminders (see `docs/gstr3b-view.md`, migration 044) |
| GSTR-3B | ✅ Built (admin only) | Analytics → GSTR-3B: a working sheet for the month's return: outward supplies (Tables 3.1/3.2), input credit against GSTR-2B (bills matched by supplier GSTIN + invoice number; gateway and Myntra by supplier), Myntra TCS, payment set-off (Table 6.1), Excel export; files nothing (see `docs/gstr3b-view.md`, migration 044) |

---

## Folder Structure

```
src/
  App.jsx                      # Root: auth gate → LoginPage or FabricCuttingModule
  main.jsx                     # React entry, wraps with AuthProvider + PermissionsProvider
  index.css                    # Tailwind base
  FabricCuttingModule.jsx      # Main app shell — navigation + all module views
  contexts/
    AuthContext.jsx             # Supabase session state (session, user, loading, signOut)
    PermissionsContext.jsx      # Role presets + granular can() checker
  hooks/
    useAppData.js               # Single hook: all Supabase CRUD + realtime sync
  lib/
    supabase.js                 # Supabase client (VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY)
    constants.js                # STANDARD_SIZES, localToday(), orderSizes(), isRunActive()
  pages/
    LoginPage.jsx               # Username → email RPC → Supabase signInWithPassword
    ShopifyInventoryPage.jsx    # Shopify product stock view with URL-backed filters
    UserManagementPage.jsx      # Admin: create users, assign roles & permissions

supabase/
  migrations/
    001_initial_schema.sql      # All core tables (see Database Schema below)
  functions/
    admin-user-ops/             # Create/update/delete Supabase auth users (admin only)
    _shared/unicommerce.ts      # Unicommerce REST client (OAuth token cache, stock adjust, catalog lookup); calls go out via the DB (uc_post)
    _shared/batch-sync.ts       # Batch → Unicommerce ADD/REMOVE with the exactly-once ledger
    _shared/uc-returns.ts       # RTO / customer-return pieces → receive Unicommerce's own return (or add directly)
    _shared/order-edits.ts      # Per-line Unicommerce stock correction for edited Shopify orders
    _shared/backorders.ts       # Sold at zero: follow orders Unicommerce took with no stock; take out owed pieces
    unicommerce-adjust-inventory/ # Add/remove Unicommerce stock when a batch is completed/reverted
    shopify-adjust-inventory/   # Legacy: adjusted Shopify stock directly (replaced by unicommerce-adjust-inventory)
    shopify-inventory-webhook/  # Receive Shopify inventory_level/update webhooks
    shopify-return-webhook/     # Log Return Prime refunds for the Returns screen (no stock change)
    shopify-order-webhook/      # RTO Shopify orders → Unicommerce stock, cancel on Shopify, store credit
    returnprime-webhook/        # Return Prime returns back at warehouse → Unicommerce stock
    shopify-product-webhook/    # Product goes live → create its SKUs in Unicommerce (GST 5, or 18 above ₹2,500), add waiting batches
    myntra-velocity/            # Hourly (7 past; every 30 min until 15 Dec 2026): one row per piece of every marketplace order (Myntra, Nykaa) in Unicommerce (myntra_order_lines, `channel`), so Pipeline Health velocity counts them too (sync, status)
    _shared/marketplaces.ts     # The marketplaces (Myntra, Nykaa Fashion): channel, receivable, how their orders are listed; src/lib/marketplaces.js mirrors it
    _shared/marketplace-orders.ts # listOrders: Myntra by order search, Nykaa by shipping packages (UC's order search fails on Nykaa orders)
    myntra-fulfil/, nykaa-fulfil/ # Every 5 min: invoice, label and dispatch the marketplace's open orders in Unicommerce (status, sweep, retry, labels, picklist, mark_printed, set_mode)
    nykaa-returns/              # Every 2 h: the same job as myntra-returns on Nykaa's returns
    _shared/returns-job.ts      # The returns job both run; RETURNS_MARKETS holds what differs (channel, tables, settings, courier field)
    _shared/fulfil-job.ts       # The fulfilment job both run; FULFIL_MARKETS holds what differs (channel, table, settings, how orders are found, label file)
    myntra-returns/             # Hourly (17 past; every 30 min until 15 Dec 2026): receives a Myntra RTO / customer return in Unicommerce (good stock, credit note issued by Unicommerce) once Myntra says the parcel is back; also keeps the list of returns still on their way in `myntra_open_returns` (sweep, receive, status, retry, resolve, set_mode)
    stock-audit/                # Admin: replay each SKU from a known starting stock to find pieces sold at zero
    cod-paid-on-delivery/       # Mark COD / PPCOD orders paid on Shopify when Velocity says delivered; follow each to its COD remittance (UTR)
    store-credit-guard/         # Take back the second store credit Return Prime + GoKwik put on COD returns that used store credit
    _shared/cod-paid.ts         # Rules for when an order may be marked paid (tested: node --test)
    _shared/credit-guard.ts     # Rules for spotting and sizing a double store credit (tested: node --test)
    _shared/shopify-admin.ts    # Shopify Admin GraphQL, settings and admin-auth helpers for the two functions above
    shopify-sync/               # Full sync of Shopify product inventory into Supabase
    take-cod-snapshot/          # Daily COD analytics snapshot
    finance-import/             # Admin: read bank / card / GoKwik / Myntra files, check they add up, store the lines, match them (statement, gokwik, myntra, rematch, preview, delete_statement, delete_gokwik, delete_myntra)
    _shared/myntra-settlement.ts # Myntra's settled report (xlsx) and payment details report (csv) as payout lines; tie to the bank; shares of a payout (tested: node --test)
    velocity-import/            # Admin: read Velocity's wallet ledger (CSV) and tax invoice (PDF), check them, reconcile top-ups, charges and balances (ledger, invoice, reconcile, delete_ledger, delete_invoice)

tests/                          # Playwright e2e tests (URL routing, inventory filters)
```

---

## Database Schema

### Core tables

```sql
-- Suppliers
suppliers (id, name, contact_person, phone, email, address, created_at)

-- Fabric types + per-supplier pricing
fabric_types (id, name, composition, gsm, format CHECK('roll','than'), created_at)
fabric_type_supplier_rates (id, fabric_type_id→fabric_types, supplier_id→suppliers,
  cost_per_kg, chadti, cost_per_m)   -- rolls: cost_per_kg + chadti; thans: cost_per_m

-- Style codes (garment models)
style_codes (id, code UNIQUE, discontinued BOOL, created_at)

-- Fabric inventory
inventory (id, inventory_number UNIQUE, format CHECK('roll','than'),
  fabric_type_id→fabric_types, color, supplier_id→suppliers, width_cm, rate,
  initial_weight_kg, current_weight_kg,   -- roll fields
  initial_length_m,  current_length_m,    -- than fields
  received_date, status CHECK('available','finished'), notes, created_at)

-- Cutting runs (one logical run = one style_code batch)
runs (id, style_code, first_cut_date, last_append_date, created_at)
run_pieces (id, run_id→runs, size, quantity)        -- aggregate totals per size
run_entries (id, run_id→runs, date, notes, created_at)
run_entry_usage (id, entry_id→run_entries, inventory_id→inventory,
  weight_used_kg, length_used_m)
run_entry_pieces_added (id, entry_id→run_entries, size, qty)

-- Karigars (tailors / workers)
karigars (id, name UNIQUE, payment_type CHECK('piece_rate','salary'), is_active BOOL, created_at)

-- Production batches (pieces issued to karigars from a run)
production_batches (id, run_id→runs, style_code, issued_date, notes,
  issued_sizes JSONB {size: qty},  total_issued INT,
  karigar_ids JSONB [id,...],  karigar_names JSONB [name,...],
  status CHECK('issued','completed'), completed_qty, completed_date, created_at)

-- Production entries (daily stitching output per karigar)
production_entries (id, date, karigar_id→karigars, karigar_name,
  items JSONB [{sku, qty}], created_at)   -- unique(date, karigar_id)

-- Karigar payment records
karigar_payments (id, karigar_id→karigars, date, amount,
  breakdown JSONB [{style_code, pieces, rate, subtotal}], notes, created_at)

-- Style costings
costings (id, style_code UNIQUE, cutting_cost, stitching_cost, trims_cost,
  finishing_cost, fabric_cost_override, updated_date, created_at)
costing_fabric_lines (id, costing_id→costings, fabric_type_id→fabric_types, avg_meters)
costing_custom_lines (id, costing_id→costings, label, amount)

-- Auth / RBAC (added post-initial migration)
user_profiles (id = auth.users.id, username, role CHECK('admin','production_incharge','floor_supervisor','manager'))
user_permissions (user_id→auth.users, can_view_dashboard, can_view_inventory,
  can_edit_inventory, can_delete_inventory, can_view_cuttings, can_edit_cuttings,
  can_delete_cuttings, can_view_production, can_edit_production, can_delete_production,
  can_view_payments, can_edit_payments, can_view_costing, can_edit_costing,
  can_delete_costing, can_view_analytics, can_view_masters, can_edit_masters,
  can_delete_masters, can_manage_users, can_view_alerts, can_edit_alert_settings,
  can_view_shopify)

-- App settings (key-value store for configurable thresholds)
app_settings (key TEXT PRIMARY KEY, value)
-- Keys: alert_rolls_threshold, alert_thans_threshold_m,
--       pipeline_production_lead_days, pipeline_cutting_lead_days,
--       pipeline_fabric_lead_days, pipeline_safety_buffer_days,
--       overdue_batch_days, velocity_lookback_days
```

### Key RPCs (Supabase functions)
- `get_email_by_username(p_username)` — resolves username → email for login (SECURITY DEFINER, callable by anon)
- `pipeline_health()` — returns heavy pipeline status data for the dashboard (cached 15 min in localStorage). `daily_velocity` is Shopify + Myntra (columns `shopify_velocity`, `myntra_velocity` give the split); see "Sales velocity" below. First in the repo in migration 038 (it was made in the dashboard before)

---

## Environment Variables

```bash
# Required — copy .env.local.example → .env.local
VITE_SUPABASE_URL=https://YOUR_PROJECT_ID.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR_ANON_PUBLIC_KEY
```

The Supabase Edge Functions use server-side secrets configured in the Supabase dashboard — not in .env files. Shopify credentials live in the `private_secrets` table; Unicommerce credentials are the `UNICOMMERCE_USERNAME` / `UNICOMMERCE_PASSWORD` function secrets.

---

## Business Logic Details

### Inventory Tracking
- **Rolls** are tracked by weight (kg): `current_weight_kg` decreases as fabric is used.
- **Thans** are tracked by length (m): `current_length_m` decreases as fabric is used.
- Status auto-sets to `'finished'` when current ≤ 0.05 kg (roll) or ≤ 0.1 m (than).
- Auto-numbering scheme: `ROLL-0001`, `THAN-0001` etc. (sequential within format).
- Fabric usage is recorded per cut entry; deleting an entry reverses the consumption.

### Stock sync (Unicommerce is the system of record)
Unicommerce pushes stock to Shopify and Myntra, so the ERP never writes Shopify stock. Every Shopify order is imported into Unicommerce within seconds, which holds a piece for it and takes it out of stock when Velocity fulfils the order on Shopify (Unicommerce then marks it dispatched). After an order is cancelled on Shopify (RTO) or refunded (Return Prime), Unicommerce opens a "Courier Returned" return on it (RETURN_EXPECTED) that waits to be received. When the piece is physically back, the ERP **receives that return itself** through Unicommerce's API (`/oms/returns/complete`, good stock — Unicommerce puts it away and issues its return invoice), so nobody receives returns in Unicommerce by hand. Lines wait as `waiting` until Unicommerce has opened the return (6–30 min); after 6 h without one the piece is added directly. Orders Unicommerce never had, or never shipped, get a direct stock add; lines added to an order after Unicommerce imported it are skipped (Unicommerce never took them) unless the ERP took them out for an order edit, in which case they are added back. Logic: `supabase/functions/_shared/uc-returns.ts`. Myntra returns are received the same way by `myntra-returns` (below): the rule there is Myntra's tracking, not a person checking each parcel.

| Event | Trigger | Rule | Ledger |
|---|---|---|---|
| Batch completed / moved back | ERP UI | ADD / REMOVE per size; SKU = `${style_code}-${size}` | `shopify_batch_inventory_sync` |
| Unshipped Shopify order cancelled | — | **Not the ERP's job.** Unicommerce cancels its copy and releases the piece itself; an ERP ADD would double count (#37715, 30 Sep 2026) | — |
| RTO | tag `rto_delivered` (`orders/updated`) | ADD all units if in Unicommerce or shipped before the opening load; cancel on Shopify (no restock, email). Anything paid (prepaid, part-payment, store credit) is refunded to store credit by the cancel — all of it, shipping included, no expiry — after the ERP cancels the active shipment (Shopify refuses otherwise). Don't cancel RTO shipments by hand: Unicommerce re-imports the order as new | `shopify_order_restocks`, `shopify_rto_orders` |
| Return Prime return | courier status "Returned to warehouse" / request `received` | ADD unless already restocked at refund by the old flow, rejected, or never taken by Unicommerce | `returnprime_restocks` |
| Sold at zero (products set to keep selling at 0 on Shopify) | 15-min job; batch completion | Unicommerce can't go negative: an order with no stock waits (UNFULFILLABLE), but when Velocity ships it Unicommerce marks it dispatched without taking anything out, so the next batch was added in full (Kira Blue L, Oct 2026: 6 too many). The ERP records waiting items; one dispatched while still waiting is **owed**, and owed pieces are taken out as soon as the SKU has stock again (right after a batch adds it, else by the 15-min job). Shown under Analytics → Returns → "Sold at zero" | `unicommerce_backorders` |
| Shopify order edited (size swap, item added/removed) | `orders/edited`, daily sweep, 15-min job | Unicommerce never sees edits and dispatches its stale copy (#37827). Per line: required = current qty + returned − Unicommerce's non-cancelled items; the ERP REMOVEs / ADDs the difference from what it already applied. Reversed if Unicommerce cancels its copy; left alone for orders placed before the opening load. Unicommerce's own order and invoice keep the original items | `shopify_order_edits`, `shopify_order_edit_lines` |

- Opening stock load: Shopify snapshot 2026-09-29 17:07:59 UTC. The old refund-time Shopify restock was switched off at 2026-09-29 23:41:24 UTC.
- Orders tagged `rto_delivered`, and returns back at the warehouse before go-live, are `baseline` rows and are never processed.
- `shopify-order-webhook` only acts on orders tagged `erp-test` until `app_settings.order_webhook_mode = "live"`. RTO cancel and store credit also need `app_settings.rto_shopify_actions = true`.
- **UI removed 12 Oct 2026:** the Analytics → Returns tab (its "Needs attention" board, "Sold at zero" and restock log) and the Pending COD, Stock Health, Costing, Pipeline and Fabric Usage tabs were taken out of the Analytics page at the owner's request, UI only: every function, table, webhook and scheduled job above is unchanged. Failures and anything needing a person are therefore no longer shown on any screen: they are in `shopify_rto_orders` (cancel / credit status), `shopify_order_restocks` and `returnprime_restocks` (status `failed`), `shopify_order_edits` (order edits whose Unicommerce stock was not corrected), `unicommerce_backorders` (sold at zero) and `return_restocks` (the restock log), readable in the database only. The owner will ask for a proper Returns screen later: it must be paged and filterable (the old one was one long scroll with no filters), and should bring the "Needs attention" board back. The old Dashboard link "Active Pipeline → Full view" now opens Cuttings → By style.
- **Unicommerce only accepts its API from whitelisted IPs** (since 2 Oct 2026). Edge functions have no fixed egress, so every `/services/*` call goes through the DB function `public.uc_post` (migration 009, `http` extension), which leaves from the database's whitelisted IPv6 address. That address changes if the project is paused/resumed or Postgres is upgraded; re-whitelist it in Unicommerce (`select content from extensions.http_get('https://api64.ipify.org')`). `/oauth/token` is not IP-restricted and stays in the edge functions.
- Scheduled every 15 min (pg_cron, migration 006; key `private_secrets.erp_stock_cron_key`): `returnprime-sweep` catches returns whose webhook never arrived. (`shopify-cancel-recheck` was dropped in migration 007 along with cancellation handling.)
- Every 15 min (migration 011, same key): `shopify-returns-settle` settles RTO lines waiting for Unicommerce's return and retries failed lines hourly, re-checks edit corrections that are pending or need attention, and follows sold-at-zero items (taking out owed pieces); `returnprime-sweep` does the same for Return Prime lines and sweeps the newest ~150 requests.
- Daily at 06:00 IST (migration 010, same key): `shopify-rto-sweep` processes `rto_delivered` orders from the last 3 days that the ERP has no record of, moves RTOs stuck half-processed to "Needs attention", and re-checks every order edited in those 3 days.
- **Shopify marks an order `edited` whenever a refund removes an item**, so every Return Prime return also reaches the edit logic; the "+ returned" term makes those come out as no change. Return Prime refunds of orders shipped before go-live had their Unicommerce copies cancelled (#37654), hence the pre-load and cancelled-copy rules.
- New products (`shopify-product-webhook`, subscribed 8 Oct 2026 to `products/create` + `products/update`): when a Shopify product is live (Active, or Unlisted), each size SKU missing from Unicommerce is created (fields as `~/Unicommerce/shopify_to_uc.py`; existing SKUs are never edited), then completed ERP batches of that style not yet synced are added. GST by each variant's selling price (not compare-at): ≤ ₹2,500 → code `5`, above → `18`; if Unicommerce rejects `18` the SKU is created at `5` and flagged `needs_review` in `unicommerce_sku_sync`. Linking the Shopify listings to the SKUs is left to Unicommerce: its catalog sync matches them by SKU about 2 minutes after the SKU exists and fills in each listing's product name (`<product title> - <size>`). Don't link listings through the API (`createChannelItemType`): it replaces Unicommerce's listing and blanks that name unless `productName` is sent (Colette Brown, 8 Oct 2026). A SKU can have several listings — the Unlisted lower-price copies of a product share its SKUs — and Unicommerce pushes the SKU's full stock to every copy; orders from any copy draw on the same stock. The product webhook's `dry_run` compares every live listing's Shopify stock with Unicommerce's (`stock_mismatches`).
- `stock-audit` (admin) replays every SKU from a known starting stock (the 30 Sep reset: Shopify available at 2026-09-29 21:53 UTC) through Shopify and Myntra orders, batches, RTOs and returns, and only trusts a SKU whose replay ends on Unicommerce's actual available / reserved / waiting counts. 8 Oct 2026: 267 of 274 SKUs matched; the only sold-at-zero drift was Kira Blue L (6) and S (1).
- Go-live state (2026-09-30): `order_webhook_mode = "live"`, `rto_shopify_actions = true`, Shopify `orders/updated` + `orders/cancelled` and Return Prime `request/received` subscribed. `orders/edited` subscribed 8 Oct 2026.

### Stock in the Tally file (Accounting page, 25 Dec 2026) — `docs/accounting-page.md` "Stock"
Each month's file carries two Stock Journals (production; stock difference) so Tally's five stock items end on the ERP's month-end snapshot quantities, and the page lists the Standard Cost rate per item that makes the rupees match. October (the accountant's month) gets one entry only, the pieces made and not listed: download it with "Stock entries only".

### Made, not listed yet (Analytics → Shopify Stock Value, migration 070)
The Shopify stock figure counts live products only, so finished pieces of a product not yet on sale were in no total. `unlisted_finished_stock(date)` returns them per style: completed batch sizes with no applied row in `shopify_batch_inventory_sync` by that date (plus, for today only, a product that went live since the daily Shopify refresh). The tab shows Shopify stock, Made not listed yet and Total finished stock; month-end snapshots keep `total_value` as the listed figure and add `unlisted_value` / `unlisted_breakdown` (null on earlier months: not recorded, never backfilled).

### Accounting from 1 Oct 2026 (COD payments, store credit, GST) — design in `docs/accounting-ledger.md`
- **Cutoff (hard rule):** the owner closed Tally for September and earlier by hand. Nothing here may change those months: `app_settings.accounting_start_date = 2026-10-01`. Money received, parcels delivered and refunds issued before it are never touched, even if Shopify still shows them unpaid (15 pure-COD orders from August and 11 COD + store-credit orders remitted before October are examples). Sales placed in September whose money arrives in October are October receipts and are in scope.
- **COD paid on delivery** (`cod-paid-on-delivery`, every 15 min, migration 016): the customer pays the courier at the door, so a COD / PPCOD order is marked paid on Shopify (`orderMarkAsPaid`) once Velocity's `cod-remittance` API gives a `delivery_date` on or after the start date. Velocity's `remittance_date` is only a schedule; a `utr_no` means the money was paid, and it is recorded on `cod_deliveries` when it arrives. Never RTO / cancelled / prepaid / already-paid orders; Velocity's COD amount must equal Shopify's outstanding balance or the row is `attention`. `orderMarkAsPaid` refuses a paid order, so it cannot clash with Velocity's own mark-paid at remittance (to be switched off). Why: Return Prime can only record a refund on a paid order; for 9 of 15 COD returns (Sep–Oct 2026) the return came before remittance, so Shopify never showed it.
- **Store credit on COD returns:** Return Prime credits the customer BY HAND on every COD (manual-payment) return and also writes a Shopify refund per payment method. The COD part is "refunded to Cash On Delivery", paperwork that moves no money. A part paid with "Shopify Store Credits" is a real refund: GoKwik (`Gokwik_Brune`) credits it a few seconds later, so the customer gets the refund plus the store credit they spent (36791: +₹1,259.10, 37613: +₹1,340.10, both unspent). Prepaid returns are a single native refund to store credit; plain COD returns one manual credit. `store-credit-guard` (hourly at 23 past since 15 Dec 2026, migration 060; every 2 min before, and it looks back over 48 hours, so a slower schedule only lengthens the time the extra credit sits on the account) debits the extra credit with `storeCreditAccountDebit`, only when the excess equals the store-credit refund and the balance covers it, else `flagged`. For accounting never read Shopify's COD refund lines as money: read the store credit actually issued (customer's `storeCreditAccounts` transactions) and Unicommerce's return invoice.
- **Retained amounts on a COD return:** store credit = goods paid − discount − ₹99 return fee. The ₹100 COD fee is never refunded. Shopify reverses all the tax on a returned order (current tax 0 while the ₹199 is kept); at 5% the retained ₹199 carries ₹9.48 GST.
- **COD RTO return invoices are short by the COD fee:** Unicommerce's return invoice for a Courier Returned order reverses the goods only (order 37707: sale INS0006 ₹1,499 incl. COD charges ₹95.24, return ISR0001 ₹1,399), leaving ₹100 (₹95.24 + ₹4.76 GST) of a never-collected sale. Nothing was delivered or paid, so the COD fee needs its own credit note (19 COD RTOs since 1 Oct = ₹1,900). Not an issue for customer returns after delivery, where the fee was collected and is kept.
- `app_settings.cod_paid_limit` caps how many orders one run marks paid (default 100); use 1 for the first live run, check it, then raise it.
- **Live since 12 Oct 2026** (functions deployed, migration 016 applied, `cod_paid_mode` and `credit_guard_mode` = "live"). The first run was limited to one order (37711), checked on Shopify, then 23 more were marked (24 in all, ₹37,201.90); the guard reversed 36791 (₹1,259.10) and 37613 (₹1,340.10). Set a mode back to "dry" to make a workflow only record what it would do. The admin actions `status`, `sweep`, `order`, `check`, `reverse` work with an admin JWT or with the `x-cron-key` header.
- **Ledger run (read-only, `accounting-ledger`, deployed):** per order it reads Shopify, Unicommerce (`saleorder/get`, then `invoice/details/get` for the sale and return invoice amounts, via `uc_post`), Return Prime and Velocity, builds facts (`_shared/order-facts.ts`) and the double-entry ledger (`_shared/ledger.ts`), and reports whether the order nets to zero. Actions `order` and `report` (cron key or admin JWT). Orders cancelled before dispatch are "not a sale"; a refunded return whose parcel isn't back is `awaiting_return`; double store credit shows as `store_credit_differs`. Nothing is written. First run on 25 orders: 23 balanced, 1 not a sale, 1 awaiting the parcel (37528).
- **Stored ledger (migration 017):** `ledger_orders` (one row per order: status `complete` / `open` / `attention` / `not_a_sale`, open amount, exceptions, balancing documents, facts), `ledger_entries` (double-entry lines, `exportable` from the start date) and `ledger_runs`. Written only by `accounting-ledger` (`sync`, `tick`) through `ledger_save_orders`; recomputed from scratch each sync, so a rule fix is applied by syncing again. `app_settings.ledger_sync_mode` (`off` / `live`) gates the 10-minute `accounting-ledger-sync` cron. Screen: Analytics → Ledger.
- **Sale date in the ledger = the Shopify order date (IST), for every order (13 Oct 2026):** September was filed from Shopify's sales report (order date), so the ledger books a sale on the day it was ordered, not on the Unicommerce invoice date (which can be days or a month later: orders 37712 and 37716-37729, ordered 30 Sep, invoiced 1 Oct, were being counted in both months). The Unicommerce invoice keeps its number, amounts and GST; its date is `facts.invoiceDate`. Returns still use the return invoice (credit note) date. Rule and reasoning: `docs/accounting-ledger.md`.
- **Ledger account names = Tally ledger names, and the prepaid payout (migration 028, `accounting-ledger` v15-16, 14 Oct 2026):** entries now use the owner's Tally names (`ICICI Bank`, `GST SALES` with a `part` of goods / cod_charge / return_fee, `GST SALES RETURN`, `IGST OUTPUT UP`, `STORE CREDIT BY SHOPIFY`, `Easebuzz Private Limited` as the gateway account, `Payment Gateway Expenses`, `IGST Input  UP`, `ROUND OFF`), sales and credit notes carry `qty`, and GoKwik's settlement report (`gokwik_payments`) books each payout (Dr bank net, Dr gateway fee, Dr IGST input, Cr Easebuzz, document = UTR, dated by settlement). `ledger_orders.gateway_open` is the gateway account's balance; new stages `awaiting_payout` (open), `payout_missing` and `payout_differs` (need a person). **Outages (v17):** an order whose Velocity or Unicommerce call failed (HTTP error, unreadable body; "no such order" is still an answer) is held back: not saved, its last rows kept, listed in `ledger_runs.summary.held` and on the Ledger page, queued again by every later run and retried by the tick 10 minutes later (`kind = manual`). `simulate_down` on any action tests it. Details: `docs/accounting-ledger.md`.
- **State on every order (migration 031, `accounting-ledger` v18, 14 Oct 2026):** the Tally file must put the state the goods go to on every voucher it creates, and an order without one is not exported. State = Shopify shipping-address province first, Unicommerce shipping address second (never billing), resolved to the GST code + standard name by `_shared/gst-states.ts`; stored in `ledger_orders.state` / `state_code` and `facts.state`. An order with no state gets the `no_state` exception (status `attention`). Shopify vs Unicommerce disagreeing, or an invoice charging the wrong tax type for the state, is a note. Tally's spelling of a state is mapped at export time (not built). Analytics → Ledger has a "Ships to" column. All 420 sold orders had a state on first sync. Details: `docs/accounting-ledger.md`.
- **Supabase egress and the ledger's open orders (2 Dec 2026, `_shared/ledger-queue.ts`):** the free plan allows 5 GB egress a month and the project hit 6.2 GB (cycle 8 Nov to 8 Dec; Supabase restricts from 31 Dec 2026 if it stays over), 98.8% of it API responses: every Unicommerce call goes through `uc_post`, whose full answer comes back through the Supabase API, and the hourly ledger run re-read all ~750 open orders (2+ calls each, ~45,000 calls, ~250 MB a day, growing as orders open). A scheduled incremental run now skips an open order read within `app_settings.ledger_open_reread_hours` (default 12; 0 = no limit) unless Shopify / Unicommerce says it changed; attention and waiting-invoice orders, held retries, changed Myntra payouts, Refresh now / upload refreshes (`sync`) and the nightly full run still read everything. A scheduled run that errors (a Unicommerce timeout) resumes at the same place instead of failing and restarting. The other Unicommerce callers (`myntra-returns` ~16% of the calls, `myntra-velocity` ~5%) were untouched then. **On 15 Dec 2026 the free plan was over on egress (the cycle of 8 Nov to 8 Dec ended at 7.1 GB against 5 GB; grace period to 31 Dec) and log ingestion was heading past its 1 GB allowance:** `myntra-returns` and `myntra-velocity` moved to hourly (migration 057), and `ucPost` now checks the Unicommerce token's expiry once every 5 minutes instead of before every call (`_shared/unicommerce.ts`, tested in `unicommerce.test.ts`; `public.uc_post` reads the token itself), which removes one API request per Unicommerce call (about 22,000 gateway log lines a day). **Later the same day** `myntra-returns` and `myntra-velocity` also read their orders `ORDERS_PER_CALL` (10) at a time through `public.uc_orders_get` (migration 059, `readSaleOrders` in `_shared/unicommerce.ts`, tested), which sends back only the fields the ERP uses (`public.uc_trim_sale_order`: about 0.7 KB an order instead of 6.4 KB, so a returns sweep is about 20 API requests and 0.15 MB instead of 200 requests and 1.3 MB); an order the batch call could not read (a 3 s timeout in the database, or the call failing) is read again the old way through `uc_post`. The velocity sync saves a group's pieces with one upsert, and `store-credit-guard` runs hourly (migration 060). Log ingestion is measured per job in the memory notes: the aim is about 33 MB a day (1 GB a month). **Temporary measures from 15 Dec 2026 to 8 Jan 2027 (the Free plan's 1 GB of logs for the cycle): the accounting ledger's automatic refresh is PAUSED (press Refresh now, also before a Tally or GST export), and the COD-paid, Return Prime backup, returns-settle, shipment-watch, returns and velocity jobs run less often; `docs/log-ingestion-savings-dec-2026.md` lists every old value and the SQL to put it all back (migration 061).** **16 Dec 2026: `accounting-ledger` (deployment 25) got the same token check and reads its sale orders 10 at a time** (migration 065 adds the fields the ledger reads to `uc_trim_sale_order`: order date, package and invoice codes, selling price, state of the addresses; `_shared/ledger-uc-fields.test.ts` fails if the ledger reads a field that list does not keep). `myntra-fulfil` and the other Unicommerce callers get the token change the next time each is deployed. The usage page is Supabase dashboard → Organization → Usage. **Database size (15 Dec 2026):** 217 of its 283 MB were two housekeeping tables, pg_cron's run history (`cron.job_run_details`, never cleaned) and pg_net's reply mailbox (`net._http_response`, 144 MB of unreclaimed space for 70 KB of replies). Migration 058 deletes history older than 7 days every night at 03:10 IST, and both tables were compacted or emptied once by hand (283 MB to 57 MB). Nothing in the ERP reads either table. Details: `docs/accounting-ledger.md`.
- **Refresh now / Reload / automatic refresh after an upload:** the stored ledger is recalculated by the server about hourly; **Reload** on Analytics → Ledger only re-reads the stored rows, **Refresh now** (admins) calls `accounting-ledger` `sync` incremental repeatedly with progress until finished. A new GoKwik report, a new Velocity wallet report or invoice, or taking one back starts the same refresh automatically (progress bar on Bank & card, Velocity and Ledger pages); only GoKwik changes order entries today. One refresh at a time in the tab (`src/lib/ledgerRefreshStore.js`), a request during a run queues one more, a run already going is waited for and ours follows. Details: `docs/accounting-ledger.md`.
- **An order is a sale only once Unicommerce has invoiced it (migration 032, `accounting-ledger` v20, 14 Oct 2026):** Shopify and Myntra orders with no Unicommerce sale invoice are stored as `waiting_invoice` (no entries, nothing booked or exported, listed on Analytics → Ledger); when the invoice exists they become a normal sale booked on the order date. Shopify orders placed before `app_settings.uc_orders_from` (29 Sep 2026 17:07:59 UTC) were never in Unicommerce and keep Shopify's amounts. `invoice_overdue` flags orders waiting `invoice_wait_alert_days` (3) or more, dispatched without an invoice, or cancelled only in Unicommerce. A waiting Myntra order is named by its Unicommerce code until invoiced, then its waiting row is deleted. Open question for the accountant: month-end cut-off and whether to book on the invoice date. Details: `docs/accounting-ledger.md`.
- **Cancelled orders and the refund check (`accounting-ledger` v19, 14 Oct 2026):** an order cancelled before dispatch (no tracking, no Unicommerce invoice, not RTO) is never a sale whatever was paid: nothing paid, or store credit all credited back = `not_a_sale`; money through a real gateway, or store credit not all credited back = no entries and the exception `cancelled_after_payment` (a person checks the refund and payout). Order 37937 (store credit, cancelled in 20 s) had been booked as a finished sale because store credit counted as "money moved". Every order is also checked against Shopify: refunded money (`facts.refundedOut`) that the ledger does not show going back is `refund_not_booked`. Details: `docs/accounting-ledger.md`.
- **Myntra in the ledger (migration 027, `accounting-ledger` v14):** Myntra orders (Unicommerce channel `MYNTRAPPMP`) are read from Unicommerce only: the sale invoice (named by its invoice number, Unicommerce order code kept in `ledger_orders.channel_ref`) and return invoices. Booked on Myntra's order time (IST) but never before 1 Oct 2026 (the four September orders are booked 1 Oct). Myntra is a marketplace: we invoice the end customer (B2C, no GSTIN) and Myntra only invoices its fees and deducts TCS/TDS, so `Myntra receivable (order control)` is a clearing account for money Myntra collected and has not paid; a sold order stays `awaiting_settlement` until Myntra's payout is matched. **Myntra's payouts are booked from its settlement reports** (the monthly settled `.xlsx` or the payment details `.csv`, uploaded on Analytics → Bank & card, migration 040, `finance-import` action `myntra`, `_shared/myntra-settlement.ts`): a payout is booked, per order, only when a bank credit proves it (same UTR in the narration, same total to the paisa; two transfers of one date that only add up together are proved and booked as one, `tiePayouts`), as a `settlement` voucher (bank share, fixed fee, commission, input GST, TCS, TDS against the receivable; a return gives commission, TCS, TDS back and costs a return fee) on the bank's date. The owner accepted Myntra's wrong commission and price changes, so nothing is flagged; the commission GST is claimed. Orders stay `awaiting_settlement` until booked; `awaiting_clawback` is a credit note issued before Myntra takes the money back. **Live since 17 Nov 2026** (migration 040, `finance-import` deployment 10, `accounting-ledger` deployment 22 = the Myntra-returns ledger fixes plus this; October's settled report loaded, 8 payouts tied to the bank, 16 orders became complete). Rules and the October 2026 check: `docs/myntra-settlements.md`. `ledger_orders.channel` is `shopify` | `myntra`; `order_id` is null for Myntra. Rules and numbers: `docs/accounting-ledger.md`.
- **Myntra TCS = the filed figure (23 Dec 2026, migration 067; `docs/myntra-settlements.md`):** the owner enters each month's GSTR-2A TCS total on the Accounting page (`tcs_filed`; blocks the file from November); one month-end journal (`src/lib/tcsFiled.js`) brings `Tax Collected at source <FY>` to exactly that figure over what the payouts booked. Never book TCS on the order at the sale: Myntra files sales less the returns and RTOs IT marked that month.
- **Velocity in the ledger (migration 019):** a delivered COD parcel debits "COD receivable (Velocity)"; its remittance (Velocity `utr_no` set) credits it and debits Bank, dated by `remittance_date`. `ledger_orders.cod_open` = collected by the courier, not yet in the bank. Delivered over 10 days with no UTR → `remittance_overdue`; a different amount → `remittance_differs`. Velocity is asked for every COD order without a recorded UTR (13 s between calls). `accounting-ledger` action `velocity_gap` checks COD orders the ledger doesn't hold.
- **RTO cancel retry (`rto-cancel`):** runs the cancel-and-credit step of the RTO flow on one order whose automatic cancel failed (cron key or admin JWT; `{order, dry?, force?}`), recording the result on `shopify_rto_orders`. Same code as the webhook's `cancel` action (`_shared/rto-cancel.ts`, keep them identical). Refuses if the customer already holds a credit close to what the order still holds. Used on 37560 (11 Oct 2026). Approved goodwill credits live in `ledger_adjustments` (migration 018) and are booked to `Goodwill credits` by the ledger. From 23 Dec 2026 an admin records one on Analytics → Ledger (Needs attention → Record as goodwill; `ledger_goodwill_record`, migration 067), and `accounting-ledger` action `orders` works that order out again.
- **Store credit, matched automatically (26 Dec 2026; `store-credit-sync`, daily 06:40 IST, migration 071, `_shared/store-credit-match.ts`):** Shopify's store credit report is matched to the ledger's `STORE CREDIT BY SHOPIFY` lines; what is left with a hand-given credit is decided by rule, no screen: taken back that the books never gave → ignored; equals one unreversed sale that Shopify shows as returned (up to ₹200 extra is goodwill) → **credit note**; equals one unreversed sale with no return recorded → **credit note** too (owner's ruling on 38205: the money was given back, so it is not a sale, e.g. a parcel lost on the way back); equals an order from before the books → ignored; up to ₹200 extra → **goodwill**; anything else waits in `app_settings.store_credit_review` for Claude to settle in the month-end session. Only credits older than the last full ledger read (and 3 days) are looked at. **Owner's standing rule: automate, never hand him buttons or choices.** Shopify's bill (no Indian GSTIN, no GST) is read by `invoice-reader.ts` `readShopify`.
- **GST view (Analytics → GST, 18 Nov 2026; `docs/gst-view.md`):** the month's outward supplies for GSTR-1 from `ledger_entries` / `ledger_orders`, computed in the browser (`src/lib/gstReport.js`, `gstData.js`, `gstWorkbook.js`, `xlsxWrite.js`; page `src/pages/GstSection.jsx`). Owner's rule: a sale counts in the month the ORDER was placed whether or not it is paid; a return in the month its credit note is dated; fees the ERP keeps (₹99 return fee, ₹100 COD charge) are ERP invoices and count in their own month; orders Unicommerce has not invoiced are listed apart, not counted. The four Myntra orders placed 27 and 30 Sep are booked in October (his decision, one-off). State-wise by state and rate. **Myntra is in GSTR-1 Table 7 (B2C, with Shopify's sales) AND summarised under its GSTIN 29AAECM9636P1ZJ in Table 14(a)** (GSTN advisory on Notification 26/2022: the 14(a) summary is of supplies already reported in tables 4 to 10; checked 18 Nov 2026): the view's default "All channels" is Table 7, "Myntra" (and "Nykaa Fashion", whose TCS GSTIN is not known yet) is Table 14(a). Download Excel writes the whole month (8 sheets, with a "Where it goes in GSTR-1" block) with the in-repo writer, no dependency. No HSN table, no B2CL split, one rate per order. The ERP's own credit notes and invoices carry `ERP/CN/2627/NNNN` and `ERP/IN/2627/NNNN` numbers (next bullet).
- **GSTR-3B working sheet (Analytics → GSTR-3B, admin only, 18 Nov 2026; `docs/gstr3b-view.md`):** the month's return worked out in the browser from the GST view's net sales (Tables 3.1 / 3.2, which the portal fills from GSTR-1 since July 2025: a cross-check), the books' input credit (accepted bills dated in the month by tax head, the GST on gateway payouts and Myntra settlements, confirmed gateway true-ups) against the **GSTR-2B** the owner loads (JSON or Excel, read in the browser, previewed, only the lines kept in `gstr2b_files`), Myntra TCS / TDS from the settlements, and the payment set-off (Rule 88A order). **The electronic credit ledger is kept by the ERP, not typed (migration 045):** October 2026 opens with the owner's Tally trial balance ("GST Credit Ledger UP" closing ₹13,41,161.00 at 30 Sep 2026, shown as integrated tax because Tally does not split it by head), and each later month opens with the closing credit of the previous return once the owner presses "I filed this month's return with these figures" (figures kept in `gstr3b_months.filed`, undoable, changes since filing reported); a typed opening survives only as a correction (`src/lib/gstr3bCredit.js`). **An invoice the supplier filed but never sent (migration 047, 18 Nov 2026):** each "Bills to upload" line can be uploaded, **booked from the GSTR-2B details** against an expense ledger (creates a bill with no PDF, `source = gstr2b`; a new supplier gets its own ledger added to `tally_ledgers` as to be created; listed as "no invoice copy yet", information only) or marked **"the accountant books this one"** (no ERP voucher, stops blocking; `gstr2b_handled`); the credit is unchanged either way. **GSTR-2B is the source of truth (owner's rule, 18 Nov 2026): everything it lists as available is claimed, with or without a bill in the ERP** (a supplier can be late with the invoice and still have filed). Bills match by supplier GSTIN + invoice number only to explain the credit (when they differ the 2B figure is claimed and the bill flagged), the gateway and Myntra by supplier; the 2B lines with no bill form the **Bills to upload** list (by supplier, with its own Excel download); bills dated in the month that are not in 2B are not claimed that month. Files nothing, writes nothing to the ledger. **Supplier filing** (Analytics tab, same migration): every bill from the start of the books is checked against every loaded GSTR-2B (`src/lib/gstr2bFollowup.js`): in 2B (any month), ITC not available, supplier has not filed it (the 2B for its month is loaded without it), load the 2B, or not due yet; grouped by supplier with a copyable reminder and `gstr2b_followups` records (who reminded, when, notes). Code: `src/lib/gstr3b.js`, `gstr2b.js`, `xlsxRead.js`, `gstr3bData.js`, `gstr3bWorkbook.js`, `gstr2bFollowup.js`, `src/pages/Gstr3bSection.jsx`, `SupplierFilingSection.jsx`; migration 044 (tables + admin-only functions, tested rolled back) must be applied for the 2B and the opening credit to be remembered: until then the page works for the visit only. The Excel reader was checked against the owner's real October 2026 GSTR-2B (23 invoices, total equal to the file's own summary; B2B, B2B-CDNR and B2B-DNR are read, other sheets with lines are named); the JSON layout is from the published description only.
- **Numbers for the documents the ERP issues itself (migration 042, 18 Nov 2026; `docs/document-numbers.md`):** credit notes `ERP/CN/2627/0001`, invoices `ERP/IN/2627/0001` (16 characters, one gapless series per kind per financial year, restarting each 1 April), Unicommerce's own documents keep theirs. Kept in `ledger_documents` against the identity (order, voucher, memo) and stamped on `ledger_entries.doc` by the trigger `ledger_number_entry` (a trigger, not a wrapper of `ledger_save_orders`, which migrations replace); a numbered document keeps its number and date; the view `ledger_document_check` shows any that is `gone from the ledger`, `value changed` or `date differs`. **Never reword the memos of the ERP's credit notes and invoices in `_shared/ledger.ts`** (`ledger-memos.test.ts` pins them). The first 92 credit notes and 42 invoices (October 2026) were numbered oldest first when it went live.
- **Old orders are not ledger orders (migration 043, 18 Nov 2026):** the ledger reads every Shopify order UPDATED since `accounting_start_date`, so an old order returned or paid after the start stays in scope; but on 18 Nov about 190 orders from Oct 2023 to Mar 2024 were updated on Shopify overnight (cause not found: a bulk edit or an app) and showed as `attention / unexplained_residual` (unpaid, no payments on record). A deferred constraint trigger on `ledger_orders` (`ledger_drop_baseline`) now drops an order sold more than 60 days before the start that has no ledger entry dated on or after the start and no numbered document (the 60 days keep September orders that were still open on 30 Sep: they carry the opening balance); a trigger so that it holds whichever function saves the ledger. 193 dropped when it went live; the next refresh that re-reads one saves it and the trigger drops it again.
- **Parcels dispatched from Unicommerce are tracked too (`shipment-watch` v6, 14 Oct 2026):** Unicommerce books the AWB with Velocity but names the carrier SHIPFAST on the Shopify fulfilment, which Shopify cannot follow (plain FULFILLED, no events), so the tracker used to drop them as hand-typed AWBs (order 37929). A `shipfast` / `velocity` carrier is now kept pending and Velocity's tracking decides; once Velocity closes one it stays closed (Shopify never says delivered). The first RTO of such a parcel is still to be watched (it depends on Velocity writing its note/tag on the order). See `docs/shipments.md`.
- **Shipments (migrations 020 + 021, `shipment-watch`, Analytics → Shipments; `docs/shipments.md`):** one row per AWB in `shipments` for forward parcels not delivered, RTOs coming back and customer returns on their way. **Velocity's own `order-tracking` API decides the status** (Shopify and Return Prime lag the courier: 29 of the first 133 "pending" parcels were already delivered or cancelled): a parcel is closed only on a terminal status with evidence, and anything Velocity cannot confirm, a lost parcel, or a failed delivery / pickup (NDR) is flagged, never hidden. `shipping-charges` shows per-parcel wallet credits; Velocity has no API for credit-note documents, claims or tickets (probed, 404). A person marks parcels resolved or ticket-raised through `shipment_review_set` (logged, permission-checked). Velocity does NOT reliably tag RTO orders; it writes `RTO Initiated / In Transit / Delivered on <ts>` and `EDD: <ts>` in the Shopify order note, so the note (`parseNote` in `_shared/shipments.ts`) is the source of truth and the tag only a fallback. Forward parcels past their promised date are escalated (prepaid at 1 day late, COD / part-paid at 2); any parcel pending 45 days from dispatch is credit-note eligible. Thresholds are `app_settings` (`shipment_*`), the schedule (every 30 min) runs when `shipment_watch_mode = "live"`. The ledger reads the same note: an RTO in progress is the open stage `rto_on_the_way`, not "COD in transit".
- **Bank & card (migrations 022-024, `finance-import`, Analytics → Bank & card, admin only; `docs/bank-reconciliation.md`):** the ICICI statement (xlsx), the founder's Kotak card statement (PDF) and GoKwik's `rawSettlementReport` (CSV) are read and **checked before anything is stored** (running balance, the card's own totals, amount − fee − GST = credit); only the lines are kept, never the file, and re-uploading overlapping statements adds only new lines. Each line is classified by `_shared/bank-match.ts`: returned/reversed pairs (the ICICI glitch on the ₹1,06,000 payments), then proof (GoKwik and Velocity payouts by UTR, Meta payments by invoice number in the narration), then the owner's payee rules (`finance_rules`) and note words (`finance_note_rules`, migration 033; the note says what a payment was for, the payee who was paid: they agree → matched, they disagree → `needs_review` with both reasons, never a silent move), then guesses from the card merchant; the rest is `needs_review`. **A masked UPI id (`XX6586@ptsbi`) is keyed by the whole handle** (squashed it became `xx` and one rule reached 20 people, 14 Oct 2026). *Remember payee* / *Remember note* are off by default and the page previews which other lines they would move (`preview`); every automatic move is logged (`finance_line_log` action `auto`, shown under History). A person's decision (`finance_line_assign` / `confirm` / `reset`, logged, admin only) is final: re-matching never touches a decided line. **A bucket is a Tally ledger (migration 029, 14 Oct 2026):** names are the owner's Tally ledger names (`Salary Payable`, `Easebuzz Private Limited`, `COD receivable (Velocity)`, `Suspense` …, spelling as in Tally), the same strings the order ledger posts to; the list is `BUCKETS` in `_shared/bank-match.ts`, mirrored by the migration and checked by `bank-match.test.ts`. `Purchase Accounts` (a Tally group, the bucket for fabric and supplier bills; the supplier's own ledger is linked per payee in the export), `Returned or reversed (no entry)` and `Founder card payment (no company entry)` are not ledgers. `FINANCE COST` (interest and other finance costs) and `Myntra receivable (order control)` (Myntra's payouts) are buckets too (migration 030). **GoKwik keeps its own invoices out of a payout** (`gokwik Deduction` column, `gokwik_payments.deduction`, migration 064): a payout is matched on what reached the bank, and the Tally file sets each month's shortfall against that month's GoKwik bills (shortfalls are looked for from the books' start). The founder's card purchases are company expenses owed to him; his card payments need no company entry. All finance tables are readable only through `finance_admin()` and writable only by the service role or the logged functions. The screen defaults to dates from the accounting start date (1 Oct 2026). The Tally export is not built.
- **Supplier invoices and Bills (`docs/supplier-invoices.md`, slices 1 and 2 of 4, 15 Oct 2026; slice 2 = Analytics → Bills, migration 034, function `bills-import`, `_shared/bills.ts`: upload a vendor's invoice PDF, the original kept in the private `vendor-bills` bucket, a booking profile per vendor (expense / purchase / tie-out), the first bill of a vendor confirmed once and later ones accepted when every check passes, void never delete; migration 035 `tally_ledgers` = the ledgers of his Tally from the trial balance, the vendor's own ledger and expense ledger are picked from it, never typed; migration 036 `gateway_trueups` = the monthly Easebuzz invoice is trued up to what the payouts booked, one confirmed adjustment voucher per invoice, the order ledger unchanged):** `_shared/invoice-reader.ts` reads a supplier's PDF tax invoice from its positioned text (pdf.js via `unpdf`, never pypdf) with rules and arithmetic only: no AI call, no paid service, no database yet. GSTIN by shape and check digit, number and date by label, amounts SOLVED (taxable + GST at a standard rate = total within ₹1), line items by column, supplier name from the "for <name>" signature line, copies of one invoice read once. Every invoice carries checks and a status (`ok` / `review` / `unreadable`). Tested on anonymised fixtures of thirteen real invoices (six fabric, seven service: Meta, Velocity, Easebuzz, GoKwik, Google, a telecom bill) (`_shared/fixtures/invoices`); never commit a real invoice. The plan (upload page for every vendor's invoice, stored originals, a booking profile per vendor, bank matching of advances, Tally `Purchase UP` / `GST EXPENSES` vouchers) is in the doc; nothing posts to Tally.
- **Velocity wallet (migration 025, `velocity-import`, Analytics → Velocity wallet, admin only; `docs/velocity-wallet.md`):** Velocity takes charges from a prepaid wallet **GST-inclusive as they happen** and sends ONE tax invoice after month end, so a top-up (UPI ₹10,000 to a Cashfree handle: `shipfast.cf`, `cf.shipfast`, masked `…t.cf@axisban`) is an **advance** and the invoice is the **expense** (Dr Shipping Expenses + GST, Cr Velocity; no bank entry); keep COD collected by Velocity in a separate ledger. The dashboard's Ledger Report CSV (Created At is IST) is checked before storing (balance column must follow from the amounts) and chains month to month; each top-up proves the bank payment that funded it (`finance-import` v3 `velocity_recharge`); a month's charges are compared with its invoice before GST (VAS matches to the paisa; the freight line counts shipping-charge reversals and lost-shipment credits but, apparently, not COD-charge reversals, ₹87.93 off in Sep 2026: inferred from one month). Velocity's public API (newer docs than the PDF) has `shipping-charges` (ledger events per parcel, ex-GST and with-GST, 100 AWBs, 5 requests a minute with `cod-remittance`) and `/shipments` (list by date) but NO wallet endpoint; top-ups and balances come only from the dashboard report, so the scheduled-email inbox is the automation plan. Top-ups with no bank payment were paid from another account (probably personally). Tally ledger names for this are not decided (accountant).
- **Deleting an upload (migration 026; Bank & card and Velocity wallet pages, admin only):** every statement, GoKwik report, Velocity ledger report and Velocity invoice has a Delete button that shows a dry run first (`dry_run` must be exactly `false` to delete). Lines another upload also covers move to it, the rest go, the bank matching is re-run, and the delete is logged in `upload_deletions`. See "Taking an upload back" in `docs/bank-reconciliation.md`.
- Sources: the ERP's Shopify token can write orders and store-credit transactions; Velocity's token is `private_secrets.velocity_api_token`; Return Prime's is the `RETURN_PRIME_TOKEN` function secret (also `private_secrets.returnprime_token` for read-only checks from SQL).

### Myntra fulfilment (Unicommerce channel MYNTRAPPMP)
`myntra-fulfil` (every 5 min, pg_cron migration 037) invoices, labels and dispatches Myntra orders as soon as Myntra allows, because Myntra scores sellers on dispatch speed. The invoice step is refused until Myntra's own eligibility time (holiday "upcoming" orders): the job reads the time from the refusal and retries. Dispatch is the public `shippingManifest/createclose` (one manifest per courier); the public API has no pack group or dispatch group. Dry mode until `app_settings.myntra_fulfil_mode = "live"`. Labels to print are listed on Analytics → Myntra. The code is `_shared/fulfil-job.ts`, which `nykaa-fulfil` also runs on Nykaa's orders: a change there changes both, so run `node --test supabase/functions/myntra-fulfil/sweep.test.mjs` (every scenario on both marketplaces) and deploy both functions. Details and what was verified: `docs/myntra-fulfilment.md`.

### Myntra returns (Unicommerce channel MYNTRAPPMP)
Unicommerce holds a return on every Myntra order that comes back ("Courier Returned" = RTO, status RETURN_EXPECTED, tracking RTO_*, code BRUNxxxxx; "Customer Returned" = customer return, status COURIER_ALLOCATED, tracking CIR_*, code RPxxxx) and it stays open until someone receives it: until then the piece is not back in stock and no return invoice (credit note) exists, so the ledger keeps the order `awaiting_return`. Nobody was receiving them (17 Nov 2026: 119 pieces, none received, 25 already delivered back per Myntra's tracking).
`myntra-returns` (hourly at 17 past, every 30 min until 15 Dec 2026; pg_cron migrations 039 and 057) receives a return in Unicommerce (`oms/returns/complete`, GOOD_INVENTORY, every item of the return at once) as soon as Myntra's tracking is `RTO_DELIVERED_TO_SELLER` / `CIR_DELIVERED_TO_SELLER`. Owner's rule (17 Nov 2026): the team is small and cannot check every parcel, so everything the courier brings back is received as good stock; the odd wrong or damaged piece is fixed by hand in Unicommerce afterwards (Analytics → Myntra → Myntra returns lists SKU and parcel of everything received).
- Customer returns need no separate putaway: the same `returns/complete` call receives them (proven 17 Nov 2026 on RP0003, stock +1, return invoice ISR0057). Unicommerce then sets the whole order `CANCELLED` and the return `COMPLETE`; the ledger treats a cancelled Myntra order that has a return invoice as a sale with a credit note (`returnedAfterSale`), and reads a customer return's invoice by `reversePickupCode` (an RTO's by shipping package): `accounting-ledger` v21.
- Rules: `_shared/myntra-returns.ts` (tested). Anything odd (a Unicommerce state other than RETURN_EXPECTED / COURIER_ALLOCATED, an item not DISPATCHED / DELIVERED, tracking that does not match the return kind, one item on two open returns) is `attention`, never received.
- Exactly once: a row per return in `myntra_returns`, claimed before the call; the order is read again afterwards to prove Unicommerce took it (`received`), and a call Unicommerce accepted but the order still shows open is `unverified` and never retried (a second receive could add the piece twice). Refusals are `failed` with a back-off (30 min, 2 h, 6 h, 24 h) and `attention` after five.
- The ERP never adds stock itself: Unicommerce puts the piece back and pushes stock to Shopify and Myntra. After a receive `myntra_order_lines` is refreshed, so Pipeline Health's Myntra velocity (which nets received returns) follows at once; the accounting ledger reads Unicommerce's return invoice at its next run (open Myntra orders are re-read every hour) and the credit note is dated the day Unicommerce receives the parcel.
- Dry mode until `app_settings.myntra_returns_mode = "live"`; `myntra_returns_limit` caps the returns one run receives (1 for the first live run). The admin action `receive` ({ order, return_code }) receives one named return whatever the mode. Details: `docs/myntra-returns.md`.
- **The list of returns still on their way (migration 041, `myntra-returns` v2):** every sweep keeps one row per return open in Unicommerce in `myntra_open_returns` (tracking, parcel, pieces); `oms/return/get` is asked once per return (at most 40 per run) for the day Myntra opened it (`channelReturnCreatedDate`, Indian time) and the customer's reason. The four boxes on the Analytics → Myntra → Myntra returns panel are buttons that switch the list below (Received / Needs a person / Failed / Pieces with a return open, state in the URL as `rview`, `rfilter`); the open list is oldest first with filters (customer pickups, RTOs, 14+ days), each order named by its ledger invoice number. A missing or unreadable list table never stops a run (the returns are received first). Logic: `src/lib/myntraReturnsView.js` (tested).
- Not covered: parcels Myntra still shows on their way (47 customer-return pickups 14+ days old, 16 of them over 30 days; 6 RTOs 14+ days) are now listed on the panel for chasing but are Myntra's to deliver; Myntra's fees and reverse settlements on returns come with the settlement import (`docs/myntra-settlements.md`).

### Nykaa Fashion (Unicommerce channel NYKAA_FASHION) — `docs/nykaa-fashion.md`
A marketplace like Myntra, first orders 30 Nov 2026. The commercial terms are in the owner's agreement with Nykaa (confidential: not kept in this repo). What differs per marketplace is in `_shared/marketplaces.ts` / `src/lib/marketplaces.js`.
- **Unicommerce's order search fails ("[Vault] Internal Server Error") whenever a Nykaa order is in its results** (the customer's details are stored encrypted; Uniware's own Orders screen fails too: report to Unicommerce). Nykaa orders are listed through `oms/shippingPackage/search` (`channelCode`, `updatedSinceInMinutes`) and read with `oms/saleorder/get` (code `NYK-…-1`, not the NYKF number). Never list them with `saleOrder/search`. The sold-at-zero job falls back to per-channel searches when the all-channel one fails.
- Built (PR on branch `claude/nykaa-channel`, migration 056): velocity (`nykaa_velocity`), ledger on `Nykaa receivable (order control)` (awaiting settlement until a settlement import exists), GST view Table 7 + Table 14(a) (Nykaa's TCS GSTIN not known yet: read it from GSTR-2A), Tally ledger to create, stock audit.
- **Returns (25 Dec 2026, `nykaa-returns`, migration 069):** received in Unicommerce automatically, exactly as Myntra's (same code, `_shared/returns-job.ts`; same panel on the Nykaa tab; own tables `nykaa_returns` / `nykaa_open_returns`, dry until `nykaa_returns_mode = "live"`). Nykaa's courier position is in the return's `providerStatus`, not `trackingStatus`. A change to the shared job changes both: run `node --test supabase/functions/myntra-returns/sweep.test.mjs` and deploy both functions.
- **Fulfilment (25 Dec 2026, `nykaa-fulfil`, migration 068, Analytics → Nykaa):** orders are invoiced, labelled and dispatched automatically every 5 minutes, exactly as Myntra's (owner's decision: automatic, the same as Myntra; no button to dispatch). Same code (`_shared/fulfil-job.ts`) and same page (`MyntraSection market="nykaa"`), its own table `nykaa_fulfilments` and settings `nykaa_fulfil_*` (dry until `nykaa_fulfil_mode = "live"`). Nykaa's label file is the label alone; the job puts it on a 4 x 6 inch page like Myntra's.
- Not built (needs real Nykaa data): settlement import + bank match, GSTR-3B TCS/TDS.

### Myntra Ads spend snapshots (15 Dec 2026) — `docs/myntra-ads-snapshots.md`
The Ads portal shows only cumulative spend per campaign / ad group, so a Chrome extension on the always-on Windows PC (`tools/myntra-ads-snapshot/`) reads the live totals every 10 minutes from the signed-in portal and posts them to the database function `myntra_ads_ingest` (migration 063; tables and the `myntra_ad_spend_intervals` view in 062). Spend in a window = the difference between two readings; `myntra_ad_snapshot_runs` shows each run, `ok = false` + a note when the portal was signed out, and a missing run means Chrome / the PC was off. No edge function on the path (log ingestion on the Free plan is tight). The ingest key is in `private_secrets.myntra_ads_ingest_key` and in the PC's `config.js` (git-ignored), never in the repo. The PC starts Chrome on the Ads portal at login (Startup shortcut) and signs in by itself (Windows auto sign-in, account has no password); setup, undo steps and AnyDesk lessons are in the doc.

### Sales velocity (Pipeline Health: Production → Pipeline Health)
Effective days = (stock + pieces in production) ÷ daily velocity. The stock is one pool that Unicommerce pushes to Shopify, Myntra AND Nykaa Fashion, so the velocity must be every channel's sales (Nykaa added by migration 056, Dec 2026) (until 31 Oct 2026 it was Shopify's only, which overstated the days left by about 40%: Myntra was ~36% of the pieces sold).
- **Shopify**: ShopifyQL `net_items_sold` per SKU for 7/14/30 days, stored by `shopify-sync` in `shopify_sales_velocity` (unchanged).
- **Myntra**: `myntra-velocity` (hourly at 7 past, every 30 min until 15 Dec 2026; pg_cron migrations 038 and 057) keeps `myntra_order_lines` (one row per piece: SKU, order date, cancelled, return expected/received) from Unicommerce channel `MYNTRAPPMP`, through `uc_post` only. It reads new and changed orders, and re-reads young orders that could still be returned every 6 h (Unicommerce does not necessarily touch an order's `updated` when a return arrives). Rules: `_shared/channel-velocity.ts` (tested).
- **Same basis as Shopify's net items sold**, over the same window (`velocity_lookback_days`: 7, 14, else 30; IST days, today included): pieces ordered in the window, minus cancelled, minus pieces whose return was **received** in the window (a return only expected is not taken off: the piece is not back on the shelf), never below zero per SKU. `pipeline_health()` adds the two.
- A Myntra return is subtracted once it is RECEIVED in Unicommerce, which `myntra-returns` now does when the parcel is back (until 17 Nov 2026 nobody received them, so the Myntra velocity was effectively gross sales; once the 25 parcels already back are received it drops by that much). A return still on its way is not subtracted: the piece is not back on the shelf.
- The screen shows the split (`0.53 + 0.73 + 0.10` under the velocity: Shopify + Myntra + Nykaa) and how fresh the marketplace data is (`app_settings.myntra_velocity_last_run`, per channel in `channels`, orange after 3 h or a failed run). A new marketplace: add it to `marketplaces.ts` / `marketplaces.js`, the `myntra_order_lines.channel` check and a column in `pipeline_health()`.

### Cutting Runs
- A **Run** groups all cut entries for a single style code batch.
- `run_pieces` stores the aggregate totals per size (XS/S/M/L/XL + custom sizes).
- Custom (non-standard) sizes are only stored when their qty > 0.
- `isRunActive(run, productionBatches)` — a run is active if any batch is not completed OR any cut pieces remain unissued.

### Production Batches
- Pieces are **issued** from a run to one or more karigars as a batch.
- Completing a batch adds its pieces to **Unicommerce** stock (non-blocking); Unicommerce pushes stock on to Shopify and Myntra. Never write stock to Shopify directly — Unicommerce overwrites it.
- SKU = `${style_code}-${size}`. Sizes whose SKU isn't in the Unicommerce catalog are skipped (create the product there, then Retry).
- The exactly-once ledger `shopify_batch_inventory_sync` keeps its name; rows applied before the switch were pushed to Shopify and are part of the opening stock loaded into Unicommerce (29 Sep 2026), so reverting them removes stock from Unicommerce.
- "Deleting" a completed batch reverts it to `issued` status and reverses the Shopify adjustment.
- `issued_sizes` / `karigar_ids` / `karigar_names` are denormalized JSONB for display speed.

### Costing Formula
```
total_cost_per_piece =
    cutting_cost
  + stitching_cost
  + trims_cost
  + finishing_cost
  + fabric_cost          -- calculated or overridden
  + sum(custom_lines.amount)

fabric_cost (calculated) =
  sum over fabric_lines of:
    avg_meters × supplier_rate_for_fabric_type
    (rate from fabric_type_supplier_rates.cost_per_m or derived from cost_per_kg + chadti)

fabric_cost_override: if set, replaces the calculated fabric_cost entirely.
```

### Karigar Payments
- **Piece-rate** karigars: payment = sum of (pieces × rate) per style code; stored in `breakdown` JSONB.
- **Salary** karigars: flat amount, no breakdown required.
- `production_entries` exists in the schema but is **empty and unused** — no UI ever wrote to it. Do not build on it.
- Payments are manual records — they are not auto-generated from production_entries.

### Production Reporting (Analytics → Production, Karigar Performance)
Two things here are easy to get wrong:

- **Cut / Issued / Completed key off three different dates** — `run_entries.date`, `production_batches.issued_date`, and `completed_date` respectively. Over a bounded range they are **independent flows, not a funnel**: a piece cut in July is often completed in August, so Completed can exceed Cut. Never render conversion percentages between them while a date range is active.
- **Per-karigar output is attributed, not measured.** A batch is assigned to a *group* of karigars and the system never records who stitched what, so each batch is split equally across `karigar_ids` (`attributeBatch` in `lib/constants.js`). 55–86% of monthly pieces sit in shared batches, so these are estimates — always label them "attributed", never "produced".
- To attribute cut pieces to a date you must use `run.entries[].date` + `pieces_added[].qty`; `run.pieces` is a dateless aggregate. Summing per style must **accumulate** — a style commonly has several runs.

### Permissions / RBAC
- `PermissionsContext` provides `can(permKey)` — returns true if user is admin OR has the specific permission.
- Admins bypass all permission checks.
- Permissions are live-synced via Supabase Realtime (changes propagate without page reload).
- Login is username-based: LoginPage resolves username → email via `get_email_by_username` RPC, then calls `signInWithPassword`.

---

## Key Architecture Decisions

### 1. `run_id` Scoping
Production batches are scoped by `run_id` to prevent cross-run data contamination. Always filter production queries by `run_id`.

### 2. IST Timezone Helper — `localToday()`
`localToday()` in `src/lib/constants.js` returns today's date as `YYYY-MM-DD` in local time. Never use `new Date().toISOString()` for dates — it returns UTC and will be wrong for IST users after midnight UTC.

### 3. No `alert()` Calls
All `alert()` / `confirm()` calls have been replaced with inline error/confirmation UI. The app runs in a sandboxed iframe context (PWA) where browser dialogs are blocked. Always use inline state-based error display.

### 4. Single Data Hook (`useAppData`)
All persistent app state lives in `useAppData`. It fetches everything on mount and exposes optimistic mutators (write to Supabase → update React state). A single Supabase Realtime channel syncs all tables — flat tables are patched directly from the payload; complex tables (with joins) do a targeted single-row refetch with a 600 ms delay to let child writes settle.

### 5. URL-Backed Filter State
All filter/sort/search state is stored in URL search params (`useSearchParams`), not component state. This preserves filters across navigation and enables deep-linking.

### 6. `KarigarPaymentCard` as Named Component
Extracted as a proper standalone component to avoid React hooks-inside-map bugs. Do not inline components that use hooks inside `.map()` calls.

### 7. Spinner Suppression on Token Refresh
`App.jsx` uses a `useRef(everLoaded)` flag so that background permission re-fetches (triggered by Supabase token refreshes on `visibilitychange`) never unmount `FabricCuttingModule` or close open modals.

### 8. Pipeline Health Cache
`pipeline_health` RPC result is cached in localStorage (`brune_pipeline_health_v6`) with a 15-minute TTL using a stale-while-revalidate strategy. The module-level `_pipelineInflight` promise deduplicates concurrent callers.

---

## Conventions to Follow

- **Date/time:** Always IST. Use `localToday()` helper, never raw `new Date()` for date strings.
- **Error handling:** Inline UI errors only — no `alert()` or `confirm()`.
- **Components:** Extract any component used inside `.map()` as a proper named component if it uses hooks.
- **Data fetching:** All reads/writes go through the Supabase client directly (no API layer).
- **Styling:** Tailwind CSS utility classes only. Color palette is stone-based (stone-900, stone-50, etc.).
- **No SSR:** This is a Vite SPA — no server-side code, no API routes in the frontend.
- **Sizes:** Standard sizes are `['XS', 'S', 'M', 'L', 'XL']`; use `orderSizes()` to sort any size array.
- **Permissions:** Always gate write actions with `can('can_edit_*')` checks from `usePermissions()`.

---

## Planned Next Steps

All originally planned features are now complete. No known outstanding items.

---

*This file should be kept up to date as the project evolves. Update it at the end of major feature sessions.*
