// Run: node --test supabase/functions/myntra-returns/sweep.test.mjs
//
// The real myntra-returns and nykaa-returns jobs (their index.ts) run against the fake database (../myntra-fulfil/sim.mjs) and a small
// fake Unicommerce whose orders are shaped as the live ones are (Nykaa: 25 Dec 2026, courier position in providerStatus and
// *_STATUS_NOT_DEFINED in trackingStatus). Every scenario runs on both marketplaces.

import nodeTest, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeDb, loadJob } from '../myntra-fulfil/sim.mjs';

const MARKETS = [
  { id: 'myntra', channel: 'MYNTRAPPMP', job: await loadJob('myntra-returns'), back: { rto: 'RTO_DELIVERED_TO_SELLER', customer: 'CIR_DELIVERED_TO_SELLER' }, away: 'RTO_INITIATED',
    fields: (where) => ({ trackingStatus: where }) },
  { id: 'nykaa', channel: 'NYKAA_FASHION', job: await loadJob('nykaa-returns'), back: { rto: 'COURIER_RETURN-RTO-DELIVERED', customer: 'CUSTOMER_RETURN-DELIVERED' }, away: 'COURIER_RETURN-RTO-INTRANSIT',
    fields: (where) => ({ trackingStatus: 'CIR_STATUS_NOT_DEFINED', providerStatus: where }) },
];
let M;
const test = (title, scenario) => { for (const m of MARKETS) nodeTest(`${m.id} ${title}`, async () => { M = m; await scenario(); }); };
afterEach(() => mock.timers.reset());

const ok = (body) => ({ status: 200, content: JSON.stringify({ successful: true, ...body }) });
const no = (description) => ({ status: 200, content: JSON.stringify({ successful: false, errors: [{ description }] }) });

class Uc {
  constructor() { this.orders = new Map(); this.completed = []; this.mode = 'ok'; }
  add(code, where, { kind = 'rto', status, channel = M.channel } = {}) {
    const ret = `${kind === 'rto' ? 'BRUN' : 'RP'}${code}`;
    this.orders.set(code, { code, channel, status: 'COMPLETE', created: Date.parse('2026-12-01T05:00:00Z'),
      saleOrderItems: [{ code: `${code}-1`, itemSku: 'A-M', statusCode: kind === 'rto' ? 'DISPATCHED' : 'DELIVERED' }],
      returns: [{ code: ret, type: kind === 'rto' ? 'Courier Returned' : 'Customer Returned', statusCode: status ?? (kind === 'rto' ? 'RETURN_EXPECTED' : 'COURIER_ALLOCATED'),
        ...M.fields(where), trackingNumber: `AWB${code}`, returnItems: [{ saleOrderItemCode: `${code}-1`, itemSku: 'A-M' }] }] });
    return ret;
  }
  async handle(path, body) {
    if (path.endsWith('/saleorder/get')) { const o = this.orders.get(body.code); return o ? ok({ saleOrderDTO: structuredClone(o) }) : no('no such order'); }
    if (path.endsWith('/return/get')) return ok({ returnSaleOrderValue: { channelReturnCreatedDate: '2026-12-05 12:00:00' }, returnSaleOrderItems: [] });
    if (path.endsWith('/returns/complete')) {
      const o = this.orders.get(body.saleOrderCode);
      this.completed.push({ order: o.code, ...body });
      if (this.mode === 'refuse') return no('refused');
      if (this.mode !== 'silent') { o.returns[0].statusCode = 'RETURNED'; o.returns[0].returnInvoiceDisplayCode = 'ISR1'; o.saleOrderItems[0].statusCode = 'RETURNED'; }
      if (this.mode === 'timeout') throw new Error('canceling statement due to statement timeout');
      return ok({});
    }
    throw new Error(`fake uc: ${path}`);
  }
}

function world({ mode = 'live', limit = 50 } = {}) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T09:00:00Z') });
  const db = new FakeDb({ [`${M.id}_returns_mode`]: mode, [`${M.id}_returns_limit`]: limit });
  const uc = new Uc();
  db.uc = uc;
  const add = (code, where, opts = {}) => {
    const ret = uc.add(code, where, opts);
    db.tables.myntra_order_lines.push({ item_code: `${code}-1`, order_code: code, channel: opts.lineChannel ?? M.id, return_state: 'expected', cancelled: false });
    return ret;
  };
  const sweep = (opts = { act: true, record: true }) => M.job.sweep(db, opts);
  const log = () => db.tables[`${M.id}_returns`];
  const open = () => db.tables[`${M.id}_open_returns`];
  return { db, uc, add, sweep, log, open };
}

test('receives what is back (RTO and customer return), waits for the rest, lists what is still open', async () => {
  const w = world();
  w.add('1', M.back.rto); w.add('2', M.back.customer, { kind: 'customer' }); w.add('3', M.away);
  const out = await w.sweep();
  assert.deepEqual(out.received.toSorted(), ['BRUN1', 'RP2']);
  assert.equal(w.uc.completed.length, 2);
  assert.ok(w.uc.completed.every(c => c.saleOrderItems.every(i => i.status === 'GOOD_INVENTORY')));
  assert.deepEqual(w.log().map(r => r.status), ['received', 'received']);
  assert.deepEqual(w.open().map(r => r.return_code), ['BRUN3']);
  assert.equal(w.open()[0].tracking_status, M.away);
  await w.sweep();
  assert.equal(w.uc.completed.length, 2, 'never twice');
});

test('dry mode, and a dry check in live mode, receive and write nothing', async () => {
  for (const [mode, opts] of [['dry', { act: true, record: true }], ['live', { act: false, record: false }]]) {
    const w = world({ mode });
    w.add('1', M.back.rto);
    const out = await w.sweep(opts);
    assert.equal(out.would_receive.length, 1);
    assert.equal(w.uc.completed.length, 0);
    assert.equal(w.log().length, 0);
    mock.timers.reset();
  }
});

test("a delivered customer return still CREATED in Unicommerce: Nykaa's is received, Myntra's is left to a person", async () => {
  const w = world();
  w.add('1', M.back.customer, { kind: 'customer', status: 'CREATED' });
  const out = await w.sweep();
  const nykaa = M.id === 'nykaa';
  assert.equal(w.uc.completed.length, nykaa ? 1 : 0);
  assert.equal(out.attention.length, nykaa ? 0 : 1);
  assert.equal(w.log()[0].status, nykaa ? 'received' : 'attention');
});

test('a CREATED return that is not delivered yet, or a CREATED courier return, is never received', async () => {
  const w = world();
  w.add('1', M.away, { kind: 'customer', status: 'CREATED' });
  w.add('2', M.back.rto, { status: 'CREATED' });
  await w.sweep();
  assert.equal(w.uc.completed.length, 0);
});

test('the per-run limit holds and the rest follow', async () => {
  const w = world({ limit: 1 });
  w.add('1', M.back.rto); w.add('2', M.back.rto);
  assert.equal((await w.sweep()).deferred, 1);
  assert.equal(w.uc.completed.length, 1);
  await w.sweep();
  assert.equal(w.uc.completed.length, 2);
});

test('refused, silently ignored and timed-out receives', async () => {
  for (const [mode, status] of [['refuse', 'failed'], ['silent', 'unverified'], ['timeout', 'failed']]) {
    const w = world();
    w.add('1', M.back.rto);
    w.uc.mode = mode;
    await w.sweep();
    assert.equal(w.log()[0].status, status, mode);
    if (mode === 'timeout') {
      await w.sweep();
      assert.equal(w.log()[0].status, 'received', 'closed by reading the order, not by calling again');
      assert.equal(w.uc.completed.length, 1);
    }
    mock.timers.reset();
  }
});

test("another marketplace's pieces are not looked at", async () => {
  const w = world();
  w.add('1', M.back.rto, { lineChannel: M.id === 'myntra' ? 'nykaa' : 'myntra' });
  const out = await w.sweep();
  assert.equal(out.open_orders, 0);
  assert.equal(w.uc.completed.length, 0);
});

nodeTest("Nykaa's delivered status means nothing to Myntra's job, and Myntra's nothing to Nykaa's", async () => {
  const [myntra, nykaa] = MARKETS;
  for (const [m, other] of [[myntra, nykaa], [nykaa, myntra]]) {
    M = m;
    const w = world();
    w.add('1', other.back.rto);
    await w.sweep();
    assert.equal(w.uc.completed.length, 0, m.id);
    mock.timers.reset();
  }
});
