import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStock, fileMovements } from './tallyStock.js';
import { fabricCount, finishedCount, previousMonth, wipCount } from './stockData.js';
import { tallyBookVoucher, buildTallyFile } from './tallyJson.js';

const at = (qty, value) => ({ qty, value });
const opening = { knit: at(100, 24000), shirt: at(200, 16000), cutting: at(0, 0), inprod: at(30, 3000), dress: at(1000, 100000) };
const closing = { knit: at(90, 22500), shirt: at(150, 12000), cutting: at(10, 900), inprod: at(20, 2000), dress: at(1080, 110000) };
const made = { usedKg: 40, usedM: 50, cut: 100, issued: 90, completed: 100 };
const goods = (debit, credit, qty) => ({ account: 'GST SALES', part: 'goods', qty, debit, credit });
const vouchers = [{ type: 'sales', lines: [goods(0, 900, 9)] }, { type: 'credit_note', lines: [goods(100, 0, 1)] }, { type: 'receipt', lines: [goods(0, 5, 5)] }];
const books = [{ type: 'purchase', items: [{ name: 'KNITTED FABRIC', qty: 30 }], inTally: true }, { type: 'wholesale', invoice: { item: 'Cotton Fabric for Ladies Dress', qty: 500 } }];

test('the file already moves bought fabric, pieces sold and pieces returned', () => {
  assert.deepEqual(fileMovements(vouchers, books), { knit: 30, shirt: 0, cutting: 0, inprod: 0, dress: -8 });
});

test('opening + the file + the journals = the ERP count, for every item', () => {
  const s = buildStock({ month: '2026-10', next: '2026-11-01', opening, closing, made, vouchers, books });
  for (const r of s.rows) assert.equal(Math.round((r.opening + r.inFile + r.madeIn - r.usedOut + r.difference) * 1000) / 1000, r.closing, r.name);
  assert.equal(s.rows.find(r => r.key === 'knit').difference, 0);        // 100 + 30 − 40 = 90
  assert.equal(s.rows.find(r => r.key === 'dress').difference, -12);     // 1000 − 8 + 100 = 1092, counted 1080
  assert.equal(s.rows.find(r => r.key === 'dress').rate, 101.85);
  assert.deepEqual(s.journals.map(j => [j.source, j.date, j.number]), [['production', '2026-10-31', 'ERP/SJ/202610/1'], ['difference', '2026-10-31', 'ERP/SJ/202610/2']]);
});

test('a missing snapshot gives no journals and says what is missing', () => {
  const s = buildStock({ month: '2026-12', next: '2027-01-01', missing: ['no fabric snapshot for 2026-12'] });
  assert.deepEqual([s.journals.length, s.missing], [0, ['no fabric snapshot for 2026-12']]);
});

test('the stock journal is written in the shape of the accountant\'s: produced goods negative, consumed positive', () => {
  const [j] = buildStock({ month: '2026-10', next: '2026-11-01', opening, closing, made, vouchers, books }).journals;
  const t = tallyBookVoucher(j);
  assert.equal(t.vouchertypename, 'Stock Journal');
  assert.equal(t.persistedview, 'Consumption Voucher View');
  const dress = t.inventoryentriesin.find(e => e.stockitemname === 'BRUNE LADIES DRESSES');
  assert.equal(dress.actualqty, ' 100 Pcs');
  assert.ok(dress.isdeemedpositive && Number(dress.amount) < 0);
  const knit = t.inventoryentriesout.find(e => e.stockitemname === 'KNITTED FABRIC');
  assert.equal(knit.actualqty, ' 40 KGS');
  assert.ok(!knit.isdeemedpositive && Number(knit.amount) > 0);
  const file = buildTallyFile({ vouchers: [], orders: new Map(), books: [j] });
  assert.deepEqual([file.counts.stock_journal, file.errors.length], [1, 0]);
});

test('month-end counts from the snapshots', () => {
  assert.deepEqual(fabricCount([{ format: 'roll', current_weight_kg: 2, rate: 210 }, { format: 'than', current_length_m: 3, rate: 80 }]), { knit: at(2, 420), shirt: at(3, 240) });
  assert.deepEqual(wipCount({ cuttings_wip: 5, production_wip: 7, style_breakdown: { a: { cuttings_qty: 1, production_qty: 2 } } }), { cutting: at(1, 5), inprod: at(2, 7) });
  assert.deepEqual(finishedCount({ total_value: 100, style_breakdown: [{ total_pcs: 4 }] }, [{ total_pcs: 1, total_value: 25 }]), { listed: 4, ...at(5, 125) });
  assert.equal(previousMonth('2027-01'), '2026-12');
});

test('the books\' first month only adds the pieces made and not listed: the accountant\'s books already hold the rest', () => {
  const s = buildStock({ month: '2026-10', next: '2026-11-01', opening, closing: { ...closing, dress: { ...at(1080, 108000), listed: 1000 } }, made, vouchers, books, firstMonth: true });
  assert.equal(s.journals.length, 1);
  assert.deepEqual(s.journals[0].produced, [{ name: 'BRUNE LADIES DRESSES', unit: 'Pcs', qty: 80, rate: 100 }]);
  assert.deepEqual(s.journals[0].consumed, []);
});
