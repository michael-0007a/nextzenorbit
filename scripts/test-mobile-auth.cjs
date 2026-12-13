// node --test --test-isolation=none scripts/test-mobile-auth.cjs
// Native (Android) auth: bearer tokens instead of cookies, and POST /api/auth/bootstrap.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./test-admin-resume-exports.cjs');

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln';

test('bearerToken accepts only JWT-shaped Bearer values', () => {
  const { bearerToken } = loadSource('src/lib/supabase/bearer.ts', {});
  const h = value => new Headers(value === undefined ? {} : { authorization: value });
  assert.equal(bearerToken(h(`Bearer ${JWT}`)), JWT);
  assert.equal(bearerToken(h(`bearer ${JWT}`)), null);
  assert.equal(bearerToken(h('Bearer cron-secret-value')), null);
  assert.equal(bearerToken(h(`Bearer ${JWT} extra`)), null);
  assert.equal(bearerToken(h(undefined)), null);
});

function serverClient(requestHeaders) {
  let options;
  const { createClient } = loadSource('src/lib/supabase/server.ts', {
    '@supabase/ssr': { createServerClient: (_url, _key, o) => { options = o; return {}; } },
    'next/headers': { cookies: async () => ({ getAll: () => [{ name: 'sb-x-auth-token', value: 'cookie' }], set() {} }), headers: async () => new Headers(requestHeaders) },
    react: { cache: fn => fn },
  });
  return createClient().then(() => options);
}

test('server client uses the bearer token and ignores cookies when one is sent', async () => {
  const withToken = await serverClient({ host: 'app.example.com', authorization: `Bearer ${JWT}` });
  assert.deepEqual(withToken.global, { headers: { Authorization: `Bearer ${JWT}` } });
  assert.deepEqual(withToken.cookies.getAll(), []);
  const browser = await serverClient({ host: 'app.example.com' });
  assert.equal(browser.global, undefined);
  assert.equal(browser.cookies.getAll().length, 1);
});

test('session middleware verifies the bearer token and skips cookies', async () => {
  let claimedWith, options;
  const { updateSession } = loadSource('src/lib/supabase/middleware.ts', {
    '@supabase/ssr': { createServerClient: (_u, _k, o) => { options = o; return { auth: { getClaims: async jwt => { claimedWith = jwt; return { data: { claims: { sub: 'u1', email: 'a@b.co' } } }; } } }; } },
  });
  const request = new (require('next/server').NextRequest)('https://app.example.com/api/profile', { headers: { authorization: `Bearer ${JWT}`, cookie: 'sb-x-auth-token=cookie' } });
  const { user } = await updateSession(request);
  assert.equal(claimedWith, JWT);
  assert.deepEqual(options.cookies.getAll(), []);
  assert.deepEqual(user, { id: 'u1', email: 'a@b.co' });
});

test('session middleware treats an expired bearer token (getClaims throws) as signed out', async () => {
  const { updateSession } = loadSource('src/lib/supabase/middleware.ts', {
    '@supabase/ssr': { createServerClient: () => ({ auth: { getClaims: async () => { throw new Error('JWT has expired'); } } }) },
  });
  const request = new (require('next/server').NextRequest)('https://app.example.com/api/profile', { headers: { authorization: `Bearer ${JWT}` } });
  assert.equal((await updateSession(request)).user, null);
});

test('proxy: an unverified bearer token is 401 on every API route (even ungated catalog routes); web pages are unaffected', async () => {
  const { NextRequest, NextResponse } = require('next/server');
  const proxy = loadSource('src/middleware.ts', {
    '@/lib/supabase/middleware': { updateSession: async () => ({ user: null, supabaseResponse: NextResponse.next() }) },
  }).default;
  const bearer = { headers: { authorization: `Bearer ${JWT}` } };
  for (const path of ['/api/careers', '/api/profile', '/api/auth/bootstrap']) {
    const response = await proxy(new NextRequest('https://example.com' + path, bearer));
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, 'UNAUTHORIZED');
  }
  assert.equal((await proxy(new NextRequest('https://example.com/api/careers'))).status, 200);
  assert.equal((await proxy(new NextRequest('https://example.com/login', bearer))).status, 200);
});

function fakeAdmin({ existing = false, userInsertError = null } = {}) {
  const inserts = [];
  const from = table => {
    const q = {
      select() { return q; }, eq() { return q; }, update() { return q; },
      maybeSingle: async () => ({ data: table === 'users' ? (existing ? { id: 'u1' } : null) : { full_name: 'Asha Rao', avatar_url: 'x' }, error: null }),
      insert: async row => { inserts.push([table, row]); return { error: table === 'users' ? userInsertError : null }; },
      then: resolve => resolve({ error: null }),
    };
    return q;
  };
  return { inserts, client: { from } };
}

const googleUser = { id: 'u1', email: 'asha@example.com', user_metadata: { full_name: 'Asha Rao' }, app_metadata: { provider: 'google', providers: ['google'] } };

test('provisionUser creates users + profile for a first sign-in and honours create:false', async () => {
  for (const [opts, create, expected, tables] of [
    [{}, true, 'ok', ['users', 'profiles']],
    [{}, false, 'missing', []],
    [{ existing: true }, true, 'ok', []],
    [{ userInsertError: { code: '23505' } }, true, 'ok', ['users']],
    [{ userInsertError: { code: 'P0001' } }, true, 'failed', ['users']],
  ]) {
    const admin = fakeAdmin(opts);
    const { provisionUser } = loadSource('src/lib/auth/provision.ts', { '@/lib/supabase/admin': { createAdminClient: () => admin.client } });
    assert.equal(await provisionUser(googleUser, { create }), expected);
    assert.deepEqual(admin.inserts.map(([t]) => t), tables);
  }
});

function bootstrap(user, provisionResult) {
  const calls = [];
  const { POST } = loadSource('src/app/api/auth/bootstrap/route.ts', {
    '@/lib/supabase/server': { getCachedUser: async () => ({ user }) },
    '@/lib/auth/provision': { provisionUser: async (_u, o) => { calls.push(o); return provisionResult; } },
    '@/lib/account-access': { accountAccessFor: async () => ({ application: 'draft', service: false, role: 'user', subscription: null }) },
    '@/lib/rate-limit': { rateLimit: async () => null },
  });
  return POST().then(async r => ({ status: r.status, body: await r.json(), calls }));
}

test('bootstrap: 401 signed out, Google may create, email/password may not, returns account state', async () => {
  assert.equal((await bootstrap(null, 'ok')).status, 401);
  const google = await bootstrap(googleUser, 'ok');
  assert.equal(google.status, 200);
  assert.deepEqual(google.calls, [{ create: true }]);
  assert.deepEqual(google.body.data, { application: 'draft', service: false, role: 'user', subscription: null });
  const email = await bootstrap({ ...googleUser, app_metadata: { provider: 'email', providers: ['email'] } }, 'missing');
  assert.deepEqual(email.calls, [{ create: false }]);
  assert.equal(email.status, 403);
  assert.equal((await bootstrap(googleUser, 'failed')).status, 503);
});
