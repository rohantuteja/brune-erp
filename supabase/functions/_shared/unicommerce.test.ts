// Run: node --test supabase/functions/_shared/unicommerce.test.ts
// ucPost checks the Unicommerce token's expiry once every TOKEN_RECHECK_MS, not before every call (Supabase free-plan egress and
// log ingestion, 15 Dec 2026: the check was one API request per Unicommerce call, about 22,000 a day).
import test from 'node:test';
import assert from 'node:assert/strict';

// unicommerce.ts reads Deno.env when it loads; Node has no Deno.
(globalThis as any).Deno = { env: { get: () => undefined } };
const { ucPost, TOKEN_RECHECK_MS } = await import('./unicommerce.ts');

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
