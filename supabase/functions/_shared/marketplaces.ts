// The marketplaces the ERP handles besides Shopify. Each is a Unicommerce channel whose orders live only in Unicommerce: the
// marketplace sends the order to Unicommerce, Unicommerce invoices it to the end customer (B2C), and the marketplace collects the
// money and pays us later, net of its own fees, TCS and TDS. So every one of them gets the same handling:
//   - Pipeline Health: its sales are part of the velocity (myntra-velocity keeps one row per piece in myntra_order_lines, with the
//     channel on each row; pipeline_health() adds them up per channel)
//   - the order ledger: its orders are read from Unicommerce, named by their invoice number and booked on the order date, against
//     their own receivable ("order control") account, open until the marketplace's payout is booked
//   - the GST view: its sales are in GSTR-1 Table 7 and, because the marketplace collects TCS, summarised in Table 14(a) too
//   - the stock audit: its orders take stock out like Shopify's
// What differs per marketplace sits here. Myntra also has jobs of its own that Nykaa does not have yet, because they depend on
// what a marketplace's tracking codes, courier and reports look like (returns received automatically, invoice + label + dispatch,
// the settlement import): those stay Myntra only until real orders of the other marketplace show how it behaves.
//
// The browser keeps the same list in src/lib/marketplaces.js; src/lib/marketplaces.test.js checks that the two agree.

export type MarketplaceId = 'myntra' | 'nykaa';

export type Marketplace = {
  id: MarketplaceId;          // ledger_orders.channel, myntra_order_lines.channel
  label: string;              // on screens and in notes
  ucChannel: string;          // the Unicommerce channel code
  receivable: string;         // the ledger account (a Tally ledger) for what it collected for us and has not paid yet
  ledgerFromKey: string;      // app_settings key: the first day a full ledger run looks for its orders from
  ledgerFromDefault: string;  // ...when that setting is absent
  pays: string | null;        // how it pays, said in the "awaiting payment" reason
  // How its orders are found in Unicommerce: 'orders' = oms/saleOrder/search by channel (Myntra); 'packages' = the shipping
  // packages of the channel (oms/shippingPackage/search), each naming its order. See listOrders in marketplace-orders.ts.
  listBy: 'orders' | 'packages';
  // The first day its sales are booked on, when that is later than the books' start: an order placed before it is booked on it.
  bookFrom?: string;
};

export const MARKETPLACES: readonly Marketplace[] = [
  {
    id: 'myntra', label: 'Myntra', ucChannel: 'MYNTRAPPMP', receivable: 'Myntra receivable (order control)',
    ledgerFromKey: 'myntra_ledger_from', ledgerFromDefault: '2026-09-20',
    pays: 'about 15 days after delivery, net of its fees, TCS and TDS',
    listBy: 'orders',
  },
  {
    // Live in Unicommerce since 30 Nov 2026 (first orders). Nykaa pays monthly, net of its charges, TCS and TDS (the owner's agreement
    // with Nykaa holds the terms; it is confidential and not kept in this repository).
    // Its orders are listed through their shipping packages: Unicommerce's order search fails with "[Vault] Internal Server Error"
    // whenever a Nykaa order is in its results (seen 5 Dec 2026, its own Orders screen too: the customer's name and address are stored
    // encrypted and the search cannot read them), while the package search and oms/saleorder/get work.
    id: 'nykaa', label: 'Nykaa Fashion', ucChannel: 'NYKAA_FASHION', receivable: 'Nykaa receivable (order control)',
    ledgerFromKey: 'nykaa_ledger_from', ledgerFromDefault: '2026-11-01',
    pays: 'monthly, net of its charges, TCS and TDS',
    listBy: 'packages',
    // Its first three orders (30 Nov 2026) go into December: November's books were given to the accountant without them (owner, 23 Dec 2026).
    bookFrom: '2026-12-01',
  },
];

export const MARKETPLACE_IDS: readonly MarketplaceId[] = MARKETPLACES.map(m => m.id);

/** The marketplace with this id (ledger_orders.channel), or undefined (Shopify, or anything unknown). */
export function marketplaceById(id: unknown): Marketplace | undefined {
  return MARKETPLACES.find(m => m.id === id);
}

/** The marketplace of a Unicommerce channel code (saleOrderDTO.channel), or undefined. */
export function marketplaceByChannel(ucChannel: unknown): Marketplace | undefined {
  const c = String(ucChannel ?? '').toUpperCase();
  return MARKETPLACES.find(m => m.ucChannel === c);
}
