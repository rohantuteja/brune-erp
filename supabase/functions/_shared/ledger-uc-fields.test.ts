// The ledger reads sale orders through public.uc_orders_get, which keeps only the fields public.uc_trim_sale_order names. A field the
// ledger reads but the database drops would silently change the figures, so this records every field read from a sale order and checks
// it is kept. A new field: add it to the trim function (a new migration) and to KEPT below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildFacts, buildMarketplaceFacts, returnedAfterSale, returnInvoiceRequest } from './order-facts.ts';

const MIGRATION = readFileSync(new URL('../../migrations/065_uc_trim_sale_order_ledger_fields.sql', import.meta.url), 'utf8');

const KEPT = new Set([
  'code', 'channel', 'status', 'created', 'updated', 'displayOrderDateTime',
  'billingAddress', 'billingAddress.id', 'billingAddress.state', 'billingAddress.stateName',
  'addresses', 'addresses[].id', 'addresses[].state', 'addresses[].stateName',
  'shippingPackages', 'shippingPackages[].code', 'shippingPackages[].invoiceDisplayCode',
  'saleOrderItems', 'saleOrderItems[].code', 'saleOrderItems[].itemSku', 'saleOrderItems[].sellerSkuCode',
  'saleOrderItems[].statusCode', 'saleOrderItems[].sellingPrice',
  'returns', 'returns[].code', 'returns[].type', 'returns[].statusCode', 'returns[].trackingStatus', 'returns[].trackingNumber',
  'returns[].shippingProvider', 'returns[].inventoryReceivedDate', 'returns[].returnCompletedDate',
  'returns[].returnInvoiceDisplayCode', 'returns[].returnItems', 'returns[].returnItems[].saleOrderItemCode',
  'returns[].returnItems[].itemSku',
]);

function recorder(seen: Set<string>) {
  const wrap = (value: any, path: string): any => {
    if (value === null || typeof value !== 'object') return value;
    return new Proxy(value, {
      get(target, prop) {
        if (typeof prop !== 'string') return Reflect.get(target, prop);
        if (Array.isArray(target)) return /^\d+$/.test(prop) ? wrap(target[Number(prop)], `${path}[]`) : Reflect.get(target, prop);
        const next = path ? `${path}.${prop}` : prop;
        seen.add(next);
        return wrap((target as any)[prop], next);
      },
    });
  };
  return (order: unknown) => wrap(order, '');
}

const order = (over: Record<string, unknown> = {}) => ({
  code: 'M-1', channel: 'MYNTRAPPMP', status: 'COMPLETE', created: 1791000000000, displayOrderDateTime: 1791000000000,
  billingAddress: { id: 1, state: 'DL', stateName: 'Delhi' },
  addresses: [{ id: 1, state: 'DL', stateName: 'Delhi' }, { id: 2, state: 'MH', stateName: 'Maharashtra' }],
  shippingPackages: [{ code: 'PKG1', invoiceDisplayCode: 'INV1' }],
  saleOrderItems: [{ code: 'i1', itemSku: 'SKU-S', sellingPrice: 1000 }],
  returns: [
    { code: 'R1', type: 'Courier Returned', statusCode: 'COMPLETE', returnInvoiceDisplayCode: 'CN1', returnItems: [{ saleOrderItemCode: 'i1' }] },
    { code: 'RP1', type: 'Customer Returned', statusCode: 'CREATED', returnItems: [] },
  ],
  ...over,
});
const invoice = (displayCode: string) => ({ displayCode, created: 1791100000000, invoiceItems: [], total: 1000 });
const shopify = (over: Record<string, unknown> = {}) => ({
  legacyResourceId: '1', name: '#1', createdAt: '2026-10-05T10:00:00Z', cancelledAt: null, tags: [], note: '', paymentGatewayNames: ['cash_on_delivery'],
  subtotalPriceSet: { shopMoney: { amount: '1000' } }, totalShippingPriceSet: { shopMoney: { amount: '0' } }, shippingAddress: null,
  transactions: [], lineItems: { nodes: [{ quantity: 1 }] }, refunds: [], fulfillments: [{ trackingInfo: [{ number: 'T1' }] }], customer: null,
  ...over,
});

test('every sale-order field the ledger reads is kept by the batched read', () => {
  const seen = new Set<string>();
  const wrap = recorder(seen);
  const market = (o: any, saleInvoice: any = invoice('INV1')) => buildMarketplaceFacts({
    channel: 'myntra', sellerState: 'UP', today: '2026-12-16', bookFrom: '2026-10-01', uc: { order: wrap(o), saleInvoice, returnInvoices: { R1: invoice('CN1') } },
  });
  market(order());
  market(order({ shippingPackages: [] }), undefined);                       // waiting for its invoice
  market(order({ status: 'CANCELLED' }));                                   // cancelled after the return: a sale with a credit note
  market(order({ billingAddress: null, addresses: [] }));
  market(order({ addresses: [] }));                                         // only a billing address: its state is used
  market(order(), null);                                                    // the invoice name comes from the shipping package
  market(order({ displayOrderDateTime: undefined }));                       // falls back to the created time
  buildMarketplaceFacts({ sellerState: 'UP', today: '2026-12-16', bookFrom: '2026-10-01', uc: { order: wrap(order()), saleInvoice: invoice('INV1'), returnInvoices: {} } }); // channel from the order
  for (const sh of [shopify(), shopify({ tags: ['rto_delivered'] }), shopify({ shippingAddress: { province: 'Delhi', provinceCode: 'DL' } })]) {
    buildFacts({ sellerState: 'UP', ucFrom: '2026-09-29', today: '2026-12-16', shopify: sh, uc: { order: wrap(order({ channel: 'SHOPIFY' })), saleInvoice: invoice('INV1'), returnInvoices: { R1: invoice('CN1') } }, rpRequests: [], reversalIds: [], adjustments: [] });
  }
  returnedAfterSale(wrap(order({ status: 'CANCELLED' })));
  returnInvoiceRequest(wrap(order()).returns[0], 'PKG1');

  assert.ok(seen.has('addresses[].stateName') && seen.has('saleOrderItems[].sellingPrice') && seen.has('shippingPackages[].invoiceDisplayCode'), 'the recorder saw the deep reads');
  assert.deepEqual([...seen].filter(p => !KEPT.has(p)), []);
});

test('the trim function in the database names every kept field', () => {
  for (const path of KEPT) {
    const key = path.split('.').at(-1)!.replace(/\[\]$/, '');
    assert.ok(MIGRATION.includes(`'${key}',`), `${path} is missing from the trim function`);
  }
});
