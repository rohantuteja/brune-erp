// Run: node --test supabase/functions/_shared/unicommerce.test.ts
// ucPost checks the Unicommerce token's expiry once every TOKEN_RECHECK_MS, not before every call (Supabase free-plan egress and
// log ingestion, 15 Dec 2026: the check was one API request per Unicommerce call, about 22,000 a day).
import test from 'node:test';
import assert from 'node:assert/strict';

// unicommerce.ts reads Deno.env when it loads; Node has no Deno.
(globalThis as any).Deno = { env: { get: () => undefined } };
const { ucPost, readSaleOrders, ORDERS_PER_CALL, TOKEN_RECHECK_MS } = await import('./unicommerce.ts');

const realNow = Date.now;
const realFetch = globalThis.fetch;
const HOUR = 3_600_000;
// Each test starts on its own hour, so its first call always finds the last check (from an earlier test) more than five minutes old.
const clockAt = (hourIndex: number, extraMs = 0) => { Date.now = () => Date.parse('2026-12-15T00:00:00Z') + hourIndex * HOUR + extraMs; };

const ok = { status: 200, content: JSON.stringify({ successful: true, saleOrderDTO: { code: 'X' } }) };
const unauthorized = { status: 401, content: JSON.stringify({ error: 'invalid_token' }) };

// A stand-in for the Supabase client: counts reads of public.unicommerce_token and answers the uc_post calls from a script.
function fakeAdmin(answers: Array<{ status: number; content: string }>, hasToken = true) {
  const counts = { tokenReads: 0, calls: 0 };
  const admin = {
    from: (table: string) => ({
      select: () => ({
        maybeSingle: async () => {
          if (table === 'unicommerce_token') counts.tokenReads++;
          return { data: hasToken ? { access_token: 't', refresh_token: 'r', expires_at: new Date(Date.now() + HOUR).toISOString() } : null };
        },
      }),
      upsert: async () => ({}),
    }),
    rpc: async () => ({ data: answers[Math.min(counts.calls++, answers.length - 1)], error: null }),
  };
  return { admin: admin as any, counts };
}

test.afterEach(() => { Date.now = realNow; globalThis.fetch = realFetch; });

test('calls inside the recheck window read the token once', async () => {
  clockAt(1);
  const { admin, counts } = fakeAdmin([ok]);
  for (let i = 0; i < 5; i++) {
    clockAt(1, i * 60_000); // five calls over four minutes
    assert.equal((await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' })).successful, true);
  }
  assert.equal(counts.calls, 5);
  assert.equal(counts.tokenReads, 1);
});

test('the token is checked again once the window has passed', async () => {
  clockAt(2);
  const { admin, counts } = fakeAdmin([ok]);
  await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' });
  clockAt(2, TOKEN_RECHECK_MS - 1_000);
  await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' });
  assert.equal(counts.tokenReads, 1, 'just inside the window: no new read');
  clockAt(2, TOKEN_RECHECK_MS + 1_000);
  await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' });
  assert.equal(counts.tokenReads, 2, 'just outside the window: read again');
});

test('a 401 renews the token at once, retries, and restarts the window', async () => {
  clockAt(3);
  globalThis.fetch = (async () => ({ ok: true, json: async () => ({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 }) })) as any;
  const { admin, counts } = fakeAdmin([ok, unauthorized, ok]);
  await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' }); // checks the token (1 read)
  clockAt(3, 60_000);
  const r = await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' }); // 401, forced renewal (1 read), retry
  assert.equal(r.successful, true);
  assert.equal(counts.calls, 3);
  assert.equal(counts.tokenReads, 2);
  clockAt(3, 120_000);
  await ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' }); // inside the restarted window: no read
  assert.equal(counts.tokenReads, 2);
});

test('a token check that fails is not remembered: the next call checks again', async () => {
  clockAt(4);
  const { admin, counts } = fakeAdmin([ok], false); // no token cached and no login secrets: getAccessToken throws
  await assert.rejects(ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' }), /login not configured/);
  clockAt(4, 1_000);
  await assert.rejects(ucPost(admin, '/services/rest/v1/oms/saleorder/get', { code: 'X' }), /login not configured/);
  assert.equal(counts.tokenReads, 2);
  assert.equal(counts.calls, 0, 'no Unicommerce call is made without a token');
});

// ── readSaleOrders: many orders in one database call ─────────────────────────────────────────────────────────────────

type Script = (codes: string[], call: number) => { data: any; error: any };
// A stand-in client: public.uc_orders_get answers from a script; public.uc_post (the one-by-one fallback) answers every order.
function batchAdmin(script: Script) {
  const counts = { tokenReads: 0, batchCalls: 0, singleCalls: 0 };
  const admin = {
    from: (table: string) => ({
      select: () => ({
        maybeSingle: async () => {
          if (table === 'unicommerce_token') counts.tokenReads++;
          return { data: { access_token: 't', refresh_token: 'r', expires_at: new Date(Date.now() + HOUR).toISOString() } };
        },
      }),
      upsert: async () => ({}),
    }),
    rpc: async (name: string, args: any) => {
      if (name === 'uc_orders_get') { counts.batchCalls++; return script(args.p_codes, counts.batchCalls); }
      counts.singleCalls++;
      return { data: { status: 200, content: JSON.stringify({ successful: true, saleOrderDTO: { code: args.p_body.code, viaFallback: true } }) }, error: null };
    },
  };
  return { admin: admin as any, counts };
}
const allOk: Script = (codes) => ({ data: { orders: codes.map(c => ({ code: c, ok: true, order: { code: c } })), pending: [] }, error: null });
const codesOf = (n: number) => Array.from({ length: n }, (_, i) => `ORD${i + 1}`);

test('readSaleOrders: 25 orders take three calls and one token check', async () => {
  clockAt(10);
  const { admin, counts } = batchAdmin(allOk);
  const got = await readSaleOrders(admin, codesOf(25));
  assert.equal(ORDERS_PER_CALL, 10);
  assert.equal(counts.batchCalls, 3);
  assert.equal(counts.tokenReads, 1);
  assert.equal(got.size, 25);
  assert.ok([...got.values()].every(r => 'so' in r));
  assert.deepEqual((got.get('ORD7') as any).so, { code: 'ORD7' });
});

test('readSaleOrders: orders the call did not reach in time are asked for again', async () => {
  clockAt(11);
  const script: Script = (codes, call) => call === 1
    ? { data: { orders: codes.slice(0, 4).map(c => ({ code: c, ok: true, order: { code: c } })), pending: codes.slice(4) }, error: null }
    : allOk(codes, call);
  const { admin, counts } = batchAdmin(script);
  const got = await readSaleOrders(admin, codesOf(10));
  assert.equal(counts.batchCalls, 2);
  assert.equal(got.size, 10);
  assert.ok([...got.values()].every(r => 'so' in r));
});

test('readSaleOrders: one order Unicommerce refuses gets its error, the others are read', async () => {
  clockAt(12);
  const script: Script = (codes) => ({
    data: { orders: codes.map(c => c === 'ORD3'
      ? { code: c, ok: false, status: 200, errors: [{ message: 'INVALID_SALE_ORDER_CODE', description: 'No such order' }] }
      : { code: c, ok: true, order: { code: c } }), pending: [] }, error: null });
  const { admin } = batchAdmin(script);
  const got = await readSaleOrders(admin, codesOf(5));
  assert.deepEqual(got.get('ORD3'), { error: 'No such order' });
  assert.equal([...got.values()].filter(r => 'so' in r).length, 4);
});

test('readSaleOrders: a 401 renews the token once and asks again', async () => {
  clockAt(13);
  globalThis.fetch = (async () => ({ ok: true, json: async () => ({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 }) })) as any;
  const script: Script = (codes, call) => call === 1
    ? { data: { orders: codes.map(c => ({ code: c, ok: false, status: 401, errors: [{ description: 'HTTP 401' }] })), pending: [] }, error: null }
    : allOk(codes, call);
  const { admin, counts } = batchAdmin(script);
  const got = await readSaleOrders(admin, codesOf(3));
  assert.equal(counts.batchCalls, 2);
  assert.equal(counts.tokenReads, 2, 'one check at the start, one forced renewal');
  assert.ok([...got.values()].every(r => 'so' in r));
});

test('readSaleOrders: a second 401 is an error, not a loop', async () => {
  clockAt(14);
  globalThis.fetch = (async () => ({ ok: true, json: async () => ({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 }) })) as any;
  const always401: Script = (codes) => ({ data: { orders: codes.map(c => ({ code: c, ok: false, status: 401, errors: [{ description: 'HTTP 401' }] })), pending: [] }, error: null });
  const { admin, counts } = batchAdmin(always401);
  const got = await readSaleOrders(admin, codesOf(2));
  assert.equal(counts.batchCalls, 2);
  assert.deepEqual(got.get('ORD1'), { error: 'HTTP 401' });
});

test('readSaleOrders: if the batch call itself fails the orders are read one by one', async () => {
  clockAt(15);
  const { admin, counts } = batchAdmin(() => ({ data: null, error: { message: 'function not found' } }));
  const got = await readSaleOrders(admin, codesOf(4));
  assert.equal(counts.singleCalls, 4);
  assert.deepEqual((got.get('ORD2') as any).so, { code: 'ORD2', viaFallback: true });
});

test('readSaleOrders: an order the call forgot is reported, never left out', async () => {
  clockAt(16);
  const forgetful: Script = (codes) => ({ data: { orders: [{ code: codes[0], ok: true, order: { code: codes[0] } }], pending: [] }, error: null });
  const { admin } = batchAdmin(forgetful);
  const got = await readSaleOrders(admin, codesOf(3));
  assert.equal(got.size, 3);
  assert.deepEqual(got.get('ORD2'), { error: 'no answer from Unicommerce' });
});

test('readSaleOrders: a failing token check gives every order the error and never throws', async () => {
  clockAt(17);
  const { admin } = batchAdmin(allOk);
  (admin as any).from = () => ({ select: () => ({ maybeSingle: async () => ({ data: null }) }), upsert: async () => ({}) });
  const got = await readSaleOrders(admin, codesOf(2));
  assert.match((got.get('ORD1') as any).error, /login not configured/);
  assert.equal(got.size, 2);
});

test('readSaleOrders: an order whose call timed out in the database is read again one by one', async () => {
  clockAt(18);
  const script: Script = (codes) => ({
    data: { orders: codes.map(c => c === 'ORD2'
      ? { code: c, ok: false, status: 0, errors: [{ description: 'Unicommerce call failed: Operation timed out after 3002 milliseconds' }] }
      : { code: c, ok: true, order: { code: c } }), pending: [] }, error: null });
  const { admin, counts } = batchAdmin(script);
  const got = await readSaleOrders(admin, codesOf(3));
  assert.equal(counts.singleCalls, 1, 'only the slow one is asked again, through uc_post');
  assert.deepEqual((got.get('ORD2') as any).so, { code: 'ORD2', viaFallback: true });
  assert.deepEqual((got.get('ORD1') as any).so, { code: 'ORD1' });
});
