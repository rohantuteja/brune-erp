import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readGstr2aTcs, summariseTcs, periodMonth } from './gstr2a.js';
import { buildXlsx } from './xlsxWrite.js';

const HEAD = ['GSTIN of Collector', "Collector's Name", 'Tax period of GSTR 8', 'Gross Value of supplies', 'Value of supplies returned', 'Net amount liable for TCS', 'Integrated Tax', 'Central Tax', 'State/UT Tax'];
// As the portal writes it: CRLF, everything quoted, and a last quote that is never closed. Made-up figures.
const csv = (rows) => new TextEncoder().encode(['Goods and Services Tax - GSTR-2A', 'TCS Credit received', HEAD.join(','), ...rows.map(r => `${r.map(c => `"${c}"`).join(',')},"`), ''].join('\r\n'));
const myntra = (net, igst, cgst = '0', sgst = '0', period = '112026') => ['09AAECM9636P1CW', 'Myntra Designs Private limited', period, net, '0', net, igst, cgst, sgst];

test('the portal CSV: every line is read although each ends in a quote that is never closed', async () => {
  const rows = await readGstr2aTcs('MyReport_TCS_Credit_received.csv', csv([myntra('1000', '5'), myntra('2000', '0', '5', '5'), myntra('400', '2')]));
  assert.equal(rows.length, 3);
  const s = summariseTcs(rows, '2026-11');
  assert.equal(s.amount, 17);
  assert.equal(s.net, 3400);
  assert.equal(s.count, 3);
  assert.deepEqual(s.others, []);
});

test('the same file saved again by a spreadsheet, without the quotes, reads the same', async () => {
  const text = ['Goods and Services Tax - GSTR-2A', 'TCS Credit received', HEAD.join(','), myntra(1000, 5).join(',')].join('\n');
  assert.equal(summariseTcs(await readGstr2aTcs('a.csv', new TextEncoder().encode(text)), '2026-11').amount, 5);
});

test('another collector is named and not counted; another month is told apart', async () => {
  const rows = await readGstr2aTcs('a.csv', csv([myntra('1000', '5'), ['27AAGCN3932M1C1', 'Nykaa', '112026', '500', '0', '500', '2.5', '0', '0'], myntra('800', '4', '0', '0', '102026')]));
  const s = summariseTcs(rows, '2026-11');
  assert.equal(s.amount, 5);
  assert.deepEqual(s.others, [{ gstin: '27AAGCN3932M1C1', name: 'Nykaa', amount: 2.5 }]);
  assert.deepEqual(s.months, ['2026-10', '2026-11']);
  assert.equal(summariseTcs(rows, '2026-12').count, 0);
});

test('the GSTR-2A Excel file is read from its TCS sheet', async () => {
  const bytes = buildXlsx([{ name: 'B2B', rows: [['x']] }, { name: 'TCS', rows: [['Goods and Services Tax - GSTR2A'], ['TCS Credit received'], HEAD, myntra(1000, 5), myntra(600, 0, 1.5, 1.5)] }]);
  const s = summariseTcs(await readGstr2aTcs('09AAACX0000A1Z5_112026_R2A.xlsx', bytes), '2026-11');
  assert.equal(s.amount, 8);
  assert.equal(s.count, 2);
});

test('a file that is something else is refused in plain words', async () => {
  await assert.rejects(readGstr2aTcs('b.csv', new TextEncoder().encode('Date,Amount\n1,2')), /not the TCS part of GSTR-2A/);
  await assert.rejects(readGstr2aTcs('b.xlsx', buildXlsx([{ name: 'B2B', rows: [['x']] }])), /not the TCS part of GSTR-2A/);
});

test('the tax period is read in the forms the portal uses', () => {
  assert.equal(periodMonth('112026'), '2026-11');
  assert.equal(periodMonth('Nov-26'), '2026-11');
  assert.equal(periodMonth('November 2026'), '2026-11');
  assert.equal(periodMonth('132026'), null);
  assert.equal(periodMonth(''), null);
});
