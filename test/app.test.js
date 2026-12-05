// File: test/app.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { fileDriver, firestoreDriver } = require('../src/db');
const { csvContacts, validEmail } = require('../src/utils');
const { fakeBrevo } = require('./fake-brevo');

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rtx-')), 'db.json');
const env = { ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'a-long-test-password', SESSION_SECRET: 'x'.repeat(40), WEBHOOK_TOKEN: 'hook-token', DATA_FILE: file };
let app, base, cookie = '', csrf = '';
const brevo = fakeBrevo();

async function boot() {
  app = createApp(loadConfig(env), { driver: fileDriver(file), brevo: brevo.api });
  await app.init();
  await new Promise((r) => app.server.listen(0, r));
  base = `http://127.0.0.1:${app.server.address().port}`;
}
async function call(url, method = 'GET', body, headers = {}) {
  const res = await fetch(base + url, { method, headers: { cookie, 'x-csrf-token': csrf, ...(method !== 'GET' && { 'content-type': 'application/json' }), ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
}
const makeCampaign = async (extra = {}) => (await call('/api/campaigns', 'POST', {
  name: 'Launch', subject: 'Hello', senderName: 'Team', senderEmail: 'sender@example.com', format: 'text',
  content: 'Visit https://mangabooka.onrender.com/', audience: { mode: 'all' }, ...extra })).data;
const get = async (id) => (await call('/api/campaigns/' + id)).data;
async function settle(id) {
  for (let i = 0; i < 20; i++) {
    await app.service.tick();
    const d = await get(id);
    if (!['queued', 'sending'].includes(d.campaign.status) || d.campaign.nextAttemptAt) return d;
  }
  return get(id);
}

test.before(boot);
test.after(() => app.server.close());

test('login, auth guard and CSRF', async () => {
  assert.equal((await call('/api/contacts')).status, 401);
  assert.equal((await call('/api/login', 'POST', { email: env.ADMIN_EMAIL, password: 'wrong-password' })).status, 401);
  const r = await call('/api/login', 'POST', { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  cookie = r.headers.get('set-cookie').split(';')[0];
  csrf = (await call('/api/me')).data.csrf;
  assert.equal((await call('/api/groups', 'POST', { name: 'x' }, { 'x-csrf-token': 'bad' })).status, 403);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(env.ADMIN_PASSWORD));
});

test('contacts: consent, add, duplicates, invalid, CSV', async () => {
  assert.equal((await call('/api/contacts', 'POST', { emails: 'a@example.com' })).status, 400);
  const r = (await call('/api/contacts', 'POST', { emails: 'a@example.com\nA@Example.com, bad@, Rahim <r@example.com>', consent: true })).data;
  assert.deepEqual([r.added, r.duplicates, r.invalid], [2, 1, 1]);
  const csv = 'name,email\n' + Array.from({ length: 100 }, (_, i) => `"User, ${i}",u${i}@example.com`).join('\n') + '\nDup,a@example.com';
  const c = (await call('/api/contacts/import', 'POST', { filename: 'list.csv', csv, consent: true })).data;
  assert.deepEqual([c.added, c.duplicates], [100, 1]);
  assert.equal((await call('/api/contacts/import', 'POST', { filename: 'x.exe', csv, consent: true })).status, 400);
  assert.deepEqual(csvContacts('x@y.com;Name')[0], { email: 'x@y.com', name: 'Name' });
  assert.equal(validEmail('a..b@x.com'), false);
});

test('preview escapes text and test email goes to one address', async () => {
  const p = (await call('/api/preview', 'POST', { format: 'text', content: '<script>x</script> https://a.example/.' })).data.html;
  assert.ok(!p.includes('<script>') && p.includes('href="https://a.example/"'));
  const r = await call('/api/test-email', 'POST', { to: 'me@example.com', subject: 's', content: 'c', senderName: 'T', senderEmail: 'sender@example.com' });
  assert.equal(r.status, 200);
  assert.equal(brevo.state.tests.length, 1);
});

let sentId;
test('unsubscribe excluded; 102 contacts, one click, retry, no double send', async () => {
  const list = (await call('/api/contacts')).data;
  const target = list.find((c) => c.email === 'r@example.com');
  assert.equal((await call(`/api/contacts/${target.id}/unsubscribe`, 'POST')).status, 200);
  const c = await makeCampaign();
  const p = (await call(`/api/campaigns/${c.id}/preflight`, 'POST')).data;
  assert.deepEqual([p.eligible, p.excluded.unsubscribed], [101, 1]);
  assert.equal((await call(`/api/campaigns/${c.id}/send`, 'POST', {})).status, 400);
  brevo.state.failSendTimes = 1;
  assert.equal((await call(`/api/campaigns/${c.id}/send`, 'POST', { confirm: true })).status, 200);
  assert.equal((await call(`/api/campaigns/${c.id}/send`, 'POST', { confirm: true })).status, 409);
  let d = await settle(c.id);
  assert.match(d.campaign.lastError, /temporary/);
  // make the retry due now
  await app.db.set('campaigns', { ...(await app.db.get('campaigns', c.id)), nextAttemptAt: null });
  d = await settle(c.id);
  // one failed attempt, then one batch with everyone
  assert.equal(d.campaign.status, 'completed');
  assert.equal(d.campaign.counts.sent, 101);
  assert.equal(brevo.state.sendCalls, 2);
  assert.ok(Object.values(brevo.state.campaigns).every((x) => x.htmlContent.includes('{{ unsubscribe }}')));
  assert.ok(!Object.values(brevo.state.lists).flat().includes('r@example.com'));
  sentId = c.id;
});

test('report uses provider data; hard bounce is suppressed', async () => {
  await app.service.refreshReport(sentId, 0);
  const d = await get(sentId);
  assert.ok(d.campaign.report.bounced >= 1 && d.campaign.report.delivered > 0);
  assert.ok((await call('/api/unsubscribes')).data.some((u) => u.email === 'u0@example.com'));
});

test('webhook needs token and suppresses', async () => {
  assert.equal((await call('/webhooks/brevo?token=no', 'POST', { event: 'unsubscribe', email: 'a@example.com' })).status, 401);
  assert.equal((await call('/webhooks/brevo?token=hook-token', 'POST', { event: 'unsubscribe', email: 'a@example.com' })).status, 200);
  assert.equal((await call('/api/contacts')).data.find((c) => c.email === 'a@example.com').status, 'unsubscribed');
});

test('daily limit holds remaining recipients as pending', async () => {
  brevo.state.credits = 5;
  const c = await makeCampaign();
  await call(`/api/campaigns/${c.id}/send`, 'POST', { confirm: true });
  const d = await settle(c.id);
  assert.equal(d.campaign.counts.sent, 5);
  assert.ok(d.campaign.counts.pending > 0);
  assert.match(d.campaign.lastError, /limit/);
  assert.equal((await call(`/api/campaigns/${c.id}/pause`, 'POST')).data.status, 'paused');
  assert.equal((await call(`/api/campaigns/${c.id}/resume`, 'POST')).data.status, 'queued');
  await app.service.tick();
  assert.equal((await call(`/api/campaigns/${c.id}/cancel`, 'POST')).data.status, 'cancelled');
  brevo.state.credits = 300;
});

test('permanent provider error is saved as failed', async () => {
  brevo.state.failImport = true;
  const c = await makeCampaign();
  await call(`/api/campaigns/${c.id}/send`, 'POST', { confirm: true });
  const d = await settle(c.id);
  assert.equal(d.campaign.status, 'failed');
  assert.ok(d.recipients.every((r) => r.status === 'failed' && /bad import/.test(r.error)));
  brevo.state.failImport = false;
});

test('schedule survives a restart, then runs; cancel works', async () => {
  const c = await makeCampaign();
  const when = new Date(Date.now() + 3600000).toISOString();
  assert.equal((await call(`/api/campaigns/${c.id}/send`, 'POST', { confirm: true, scheduledAt: when })).data.status, 'scheduled');
  const other = await makeCampaign();
  await call(`/api/campaigns/${other.id}/send`, 'POST', { confirm: true, scheduledAt: when });
  assert.equal((await call(`/api/campaigns/${other.id}/cancel`, 'POST')).data.status, 'cancelled');
  app.server.close();
  await boot();
  assert.equal((await get(c.id)).campaign.status, 'scheduled');
  await app.db.set('campaigns', { ...(await app.db.get('campaigns', c.id)), scheduledAt: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await settle(c.id)).campaign.status, 'completed');
});

test('quick send: 300 pasted addresses go out in one request', async () => {
  brevo.state.credits = 300;
  await app.db.set('app_settings', { ...(await app.service.settings()), usage: {} });
  const emails = Array.from({ length: 300 }, (_, i) => `q${i}@example.com`).join('\n') + '\nQ0@example.com, bad@x';
  const body = { emails, subject: 'Hi', content: 'Hello', senderName: 'Team', senderEmail: 'sender@example.com' };
  assert.equal((await call('/api/quick-send', 'POST', body)).status, 400); // consent required
  const r = (await call('/api/quick-send', 'POST', { ...body, consent: true })).data;
  assert.deepEqual([r.sending, r.duplicates, r.invalid], [300, 1, 1]);
  const d = await settle(r.campaignId);
  assert.equal(d.campaign.status, 'completed');
  assert.equal(d.campaign.counts.sent, 300);
  const before = (await call('/api/campaigns')).data.length;
  assert.equal((await call('/api/quick-send', 'POST', { ...body, consent: true, senderEmail: 'no@example.com' })).status, 400);
  assert.equal((await call('/api/campaigns')).data.length, before);
});

test('security headers, health, logout, login rate limit, production config', async () => {
  const h = await call('/health');
  assert.equal(h.status, 200);
  assert.match(h.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(base + '/..%2f..%2fserver.js')).status, 401);
  assert.equal((await call('/api/logout', 'POST')).status, 200);
  assert.equal((await call('/api/me')).status, 401);
  let last;
  for (let i = 0; i < 10; i++) last = await call('/api/login', 'POST', { email: 'x@y.com', password: 'nope-nope-nope' });
  assert.equal(last.status, 429);
  assert.throws(() => loadConfig({ ...env, NODE_ENV: 'production' }), /FIREBASE_SERVICE_ACCOUNT/);
});

test('Firestore driver: signs JWT and builds REST calls', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const seen = [];
  const ok = (j) => ({ ok: true, status: 200, json: async () => j });
  const d = firestoreDriver(Buffer.from(JSON.stringify({ project_id: 'p', client_email: 'sa@p', private_key: privateKey })).toString('base64'), async (url, o) => {
    if (url.includes('oauth2')) {
      const [h, c, s] = o.body.get('assertion').split('.');
      assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, 'base64url')));
      return ok({ access_token: 't', expires_in: 3600 });
    }
    seen.push({ url, body: o.body && JSON.parse(o.body) });
    if (url.endsWith(':runQuery')) return ok([{ document: { name: 'x/contacts/1', fields: { n: { integerValue: '2' }, a: { arrayValue: {} } } } }]);
    return ok({});
  });
  assert.deepEqual(await d.all('contacts'), [{ n: 2, a: [], id: '1' }]);
  await d.setMany('contacts', Array.from({ length: 450 }, (_, i) => ({ id: 'c' + i, m: { k: null } })));
  assert.equal(seen.filter((s) => s.url.endsWith(':commit')).length, 2);
  assert.equal(seen[1].url, 'https://firestore.googleapis.com/v1/projects/p/databases/(default)/documents:commit');
});
