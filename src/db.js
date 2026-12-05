// File: src/db.js
'use strict';
// Storage: Firestore (REST API) in production, a JSON file for local testing.
// One Render instance => small collections are safely cached in memory to save free-tier reads.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CACHED = new Set(['admins', 'contacts', 'contact_groups', 'campaigns', 'scheduled_campaigns', 'unsubscribes', 'app_settings']);

function encode(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encode) } };
  return { mapValue: { fields: encodeFields(v) } };
}
const encodeFields = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encode(v)]));
function decode(v) {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decode);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return null;
}
const decodeFields = (f) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, decode(v)]));

function parseServiceAccount(raw) {
  let s = String(raw).trim();
  if (!s.startsWith('{')) s = Buffer.from(s, 'base64').toString('utf8');
  let j;
  try { j = JSON.parse(s); } catch { throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON (paste the whole downloaded file)'); }
  if (!j.project_id || !j.client_email || !j.private_key) throw new Error('FIREBASE_SERVICE_ACCOUNT lacks project_id, client_email or private_key');
  return j;
}

function firestoreDriver(raw, fetchImpl = fetch) {
  const sa = parseServiceAccount(raw);
  const database = `projects/${sa.project_id}/databases/(default)`;
  const root = `${database}/documents`;
  const base = 'https://firestore.googleapis.com/v1/';
  let token = null, expires = 0;

  async function auth() {
    if (token && Date.now() < expires) return token;
    const iat = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 })}`;
    const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key).toString('base64url');
    const res = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(`Firebase auth failed: ${j.error_description || j.error || res.status}`);
    token = j.access_token; expires = Date.now() + (j.expires_in - 120) * 1000;
    return token;
  }
  async function call(url, body) {
    const res = await fetchImpl(base + url, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${await auth()}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const j = await res.json().catch(() => ({}));
    if (res.status === 404 && !body) return null;
    if (!res.ok) throw new Error(`Firestore error ${res.status}: ${(j.error || j[0]?.error)?.message || 'request failed'}`);
    return j;
  }
  const fromDoc = (d) => ({ ...decodeFields(d.fields || {}), id: d.name.split('/').pop() });
  const query = async (col, where) => {
    const j = await call(`${root}:runQuery`, { structuredQuery: { from: [{ collectionId: col }], ...(where && { where }) } });
    return j.filter((r) => r.document).map((r) => fromDoc(r.document));
  };
  async function commit(writes) {
    for (let i = 0; i < writes.length; i += 400) await call(`${database}/documents:commit`, { writes: writes.slice(i, i + 400) });
  }
  return {
    kind: 'firestore',
    all: (col) => query(col),
    where: (col, field, value) => query(col, { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: encode(value) } }),
    get: async (col, id) => { const d = await call(`${root}/${col}/${encodeURIComponent(id)}`); return d ? fromDoc(d) : null; },
    setMany: (col, docs) => commit(docs.map((d) => ({ update: { name: `${root}/${col}/${d.id}`, fields: encodeFields(d) } }))),
    removeMany: (col, ids) => commit(ids.map((id) => ({ delete: `${root}/${col}/${id}` }))),
  };
}

function fileDriver(file) {
  let data = {};
  if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(data));
    fs.renameSync(file + '.tmp', file);
  };
  const list = (c) => Object.values(data[c] || {}).map((d) => structuredClone(d));
  return {
    kind: 'local-file',
    all: async (c) => list(c),
    where: async (c, f, v) => list(c).filter((d) => d[f] === v),
    get: async (c, id) => structuredClone(data[c]?.[id] || null),
    setMany: async (c, docs) => { data[c] ||= {}; for (const d of docs) data[c][d.id] = structuredClone(d); save(); },
    removeMany: async (c, ids) => { for (const id of ids) delete data[c]?.[id]; save(); },
  };
}

function createDb(driver) {
  const cache = new Map();
  const load = (c) => {
    if (!cache.has(c)) {
      const p = driver.all(c).then((docs) => new Map(docs.map((d) => [d.id, d])));
      p.catch(() => cache.delete(c));
      cache.set(c, p);
    }
    return cache.get(c);
  };
  const db = {
    kind: driver.kind,
    async all(c) { return CACHED.has(c) ? [...(await load(c)).values()].map((d) => structuredClone(d)) : driver.all(c); },
    async get(c, id) { return CACHED.has(c) ? structuredClone((await load(c)).get(id) || null) : driver.get(c, id); },
    async where(c, f, v) { return CACHED.has(c) ? (await db.all(c)).filter((d) => d[f] === v) : driver.where(c, f, v); },
    async setMany(c, docs) {
      if (!docs.length) return;
      await driver.setMany(c, docs);
      if (CACHED.has(c)) { const m = await load(c); for (const d of docs) m.set(d.id, structuredClone(d)); }
    },
    async set(c, doc) { await db.setMany(c, [doc]); return doc; },
    async removeMany(c, ids) {
      if (!ids.length) return;
      await driver.removeMany(c, ids);
      if (CACHED.has(c)) { const m = await load(c); for (const id of ids) m.delete(id); }
    },
    remove: (c, id) => db.removeMany(c, [id]),
    ping: () => driver.get('app_settings', 'main'),
  };
  return db;
}

module.exports = { createDb, firestoreDriver, fileDriver, encodeFields, decodeFields };
