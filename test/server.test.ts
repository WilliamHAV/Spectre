import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { hashPassword, LoginThrottle, verifyPassword } from '../src/auth.ts';
import { testConfig } from '../src/config.ts';
import { createServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { DryRunClient } from '../src/whatsapp/client.ts';

const PASSWORD = 'correct horse battery';
let base = '';
let store: Store;
let close: () => void;

before(async () => {
  store = new Store(':memory:');
  store.createUser('admin@example.com', await hashPassword(PASSWORD));
  const app = createServer(store, new DryRunClient(), testConfig({ dryRun: false, appSecret: 'app-secret' }), null);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
after(() => close());

async function login(password = PASSWORD, email = 'admin@example.com') {
  return fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
}
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0];

test('password hashing round-trips and rejects wrong passwords', async () => {
  const h = await hashPassword('a long enough password');
  assert.match(h, /^scrypt\$/);
  assert.ok(await verifyPassword('a long enough password', h));
  assert.ok(!(await verifyPassword('a long enough passworD', h)));
});

test('login throttle locks after repeated failures and expires', () => {
  let now = 0;
  const t = new LoginThrottle(3, 1000, () => now);
  for (let i = 0; i < 3; i++) t.fail('k');
  assert.ok(t.isLocked('k'));
  now = 1001;
  assert.ok(!t.isLocked('k'));
});

test('API and dashboard require a session; login page and health check do not', async () => {
  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  const page = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login');
  assert.equal((await fetch(`${base}/app.js`, { redirect: 'manual' })).status, 302);
  assert.equal((await fetch(`${base}/login`)).status, 200);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('wrong password is rejected without setting a cookie', async () => {
  const res = await login('nope nope nope');
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal((await login(PASSWORD, 'nobody@example.com')).status, 401);
});

test('login sets an HttpOnly SameSite=Strict cookie that unlocks the API; logout revokes it', async () => {
  const res = await login();
  assert.equal(res.status, 200);
  const raw = res.headers.get('set-cookie')!;
  assert.match(raw, /HttpOnly/i);
  assert.match(raw, /SameSite=Strict/i);
  const cookie = cookieOf(res);

  const me = await fetch(`${base}/api/me`, { headers: { cookie } });
  assert.deepEqual(await me.json(), { id: 1, email: 'admin@example.com' });
  assert.equal((await fetch(`${base}/`, { headers: { cookie } })).status, 200);

  await fetch(`${base}/auth/logout`, { method: 'POST', headers: { cookie } });
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie } })).status, 401);
});

test('state-changing API calls must be JSON (CSRF guard)', async () => {
  const cookie = cookieOf(await login());
  const form = await fetch(`${base}/api/hold/clear`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=1' });
  assert.equal(form.status, 415);
  const json = await fetch(`${base}/api/hold/clear`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(json.status, 200);
});

test('security headers are set', async () => {
  const res = await fetch(`${base}/login`);
  assert.match(res.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('webhook is public but requires a valid signature in live mode', async () => {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
  const unsigned = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  assert.equal(unsigned.status, 401);
  const sig = 'sha256=' + createHmac('sha256', 'app-secret').update(body).digest('hex');
  const signed = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig }, body });
  assert.equal(signed.status, 200);
  const verify = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42`);
  assert.equal(await verify.text(), '42');
});

test('imports are audited with who vouched for consent', async () => {
  const cookie = cookieOf(await login());
  const res = await fetch(`${base}/api/contacts/import`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ csv: 'phone\n0821111111\n', defaultCountry: 'ZA', fileName: 'list.csv', attestation: { source: 'Shop sign-up form', confirmed: true } }),
  });
  assert.equal(res.status, 200);
  const entry = store.listAudit().find((a) => a.action === 'contacts.import')!;
  assert.equal(entry.user_email, 'admin@example.com');
  assert.equal(entry.detail.attestation, 'Shop sign-up form');
  assert.equal(entry.detail.fileName, 'list.csv');
  assert.equal(entry.detail.inserted, 1);
});
