// The marketplaces the ERP handles besides Shopify, for the screens. The functions keep the same list in
// supabase/functions/_shared/marketplaces.ts (marketplaces.test.js checks that the two agree). Each is a Unicommerce channel whose orders
// are invoiced to the end customer while the marketplace collects the money and pays us later, so in the ledger its orders sit on their
// own receivable ("order control") until its payout is booked, and in GSTR-1 its sales are in Table 7 and again in Table 14(a).
//
//   id           ledger_orders.channel, myntra_order_lines.channel
//   ecoGstin     the GSTIN its supplies are reported under in GSTR-1 Table 14(a): its TAX COLLECTOR (TCS) registration, read from the
//                owner's GST portal (GSTR-2A, TCS credits). null while not read: the GST view then says so instead of guessing.
//   feeGstin     its ordinary registration, the supplier its fee invoices come from (GSTR-2B, GSTR-3B)

export const MARKETPLACES = [
  {
    id: 'myntra', label: 'Myntra', ucChannel: 'MYNTRAPPMP', receivable: 'Myntra receivable (order control)',
    // Myntra Designs' tax collector registration for Uttar Pradesh, from the owner's GST portal on 19 Nov 2026 (GSTR-2A, September 2026,
    // "TCS Credit Received"). NOT 29AAECM9636P1ZJ (an ordinary registration) and NOT 29AAECM9636P2CT (cancelled).
    ecoGstin: '09AAECM9636P1CW', feeGstin: '29AAECM9636P1ZJ',
  },
  {
    // Orders since 30 Nov 2026. Its TCS GSTIN appears in GSTR-2A once Nykaa has filed its first
    // return with our sales (for November / December 2026): read it there and put it here.
    id: 'nykaa', label: 'Nykaa Fashion', ucChannel: 'NYKAA_FASHION', receivable: 'Nykaa receivable (order control)',
    ecoGstin: null, feeGstin: '27AAGCN3932M1Z3',
  },
];

export const MARKETPLACE_IDS = MARKETPLACES.map(m => m.id);
export const marketplaceById = (id) => MARKETPLACES.find(m => m.id === id);
export const isMarketplace = (channel) => MARKETPLACE_IDS.includes(channel);
/** Every channel the ledger knows, Shopify first, and how each is named on screen. */
export const LEDGER_CHANNELS = ['shopify', ...MARKETPLACE_IDS];
export const CHANNEL_LABEL = Object.fromEntries([['shopify', 'Shopify'], ...MARKETPLACES.map(m => [m.id, m.label])]);
