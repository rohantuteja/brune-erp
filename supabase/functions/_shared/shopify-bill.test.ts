import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readInvoicePdf } from './invoice-reader.ts';

// The layout of a Shopify bill, with made-up numbers: each entry is one printed row.
const page = (n: number, rows: string[][]) => rows.flatMap((cells, i) => cells.map((s, j) => ({ page: n, x: 60 + j * 300, y: 800 - i * 20, w: 100, s })));
const bill = (total: string) => [
  ...page(1, [['Bill #100000001', 'Billing cycle'], ['Paid on Oct 18, 2026', 'Oct 17, 2026'], ['Shopify Commerce Singapore Pte. Ltd.'], ['GSTIN 9921SGP29003OS0'],
    ['TOTAL DUE'], [`₹${total} INR`],
    ['Apps (2 items) 998315 - Hosting', '₹1,000.00 INR'], ['Transaction fees (1 item) 998315', '₹50.00 INR'], ['Subscription (1 item) 998315', '₹500.00 INR'],
    ['Credit', '₹0.00 INR'], ['Subtotal', `₹${total} INR`], ['Total', `₹${total} INR`], ['09AAAAA0000A1Z5']]),
  ...page(2, [['DETAILED VIEW'], ['Some App', '₹1,000.00 INR']]),
];
const opts = { companyGstin: '09AAAAA0000A1Z5', today: '2026-12-26' };

test('a Shopify bill is read without a GSTIN or GST', () => {
  const r = readInvoicePdf(bill('1,550.00'), opts);
  assert.equal(r.invoices.length, 1);
  const i = r.invoices[0];
  assert.deepEqual([i.status, i.invoice_no, i.invoice_date, i.taxable, i.tax, i.total], ['ok', '100000001', '2026-10-17', 1550, 0, 1550]);
});

test('sections that do not add up to the total need a person', () => {
  assert.equal(readInvoicePdf(bill('1,600.00'), opts).invoices[0].status, 'review');
});
