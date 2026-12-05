// File: src/auth.js
'use strict';
const crypto = require('node:crypto');
const { HttpError, now } = require('./utils');

const HOURS = 12;
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, (e, k) => (e ? rej(e) : res(k))));
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function createAuth({ db, config }) {
  const sign = (s) => crypto.createHmac('sha256', config.sessionSecret).update(s).digest('base64url');

  /** The admin comes from env vars; only a salted scrypt hash is stored. Changing the env password logs everyone out. */
  async function ensureAdmin() {
    const a = await db.get('admins', 'admin');
    if (a && a.email === config.adminEmail && safeEqual((await scrypt(config.adminPassword, a.salt)).toString('hex'), a.hash)) return;
    const salt = crypto.randomBytes(16).toString('hex');
    await db.set('admins', { id: 'admin', email: config.adminEmail, salt, hash: (await scrypt(config.adminPassword, salt)).toString('hex'), version: (a?.version || 0) + 1, createdAt: now() });
  }
  async function login(email, password) {
    const a = await db.get('admins', 'admin');
    const hash = (await scrypt(String(password || '').slice(0, 200), a.salt)).toString('hex');
    if (!safeEqual(hash, a.hash) || String(email || '').trim().toLowerCase() !== a.email) throw new HttpError(401, 'Wrong email or password');
    const payload = Buffer.from(JSON.stringify({ v: a.version, exp: Date.now() + HOURS * 3600000, n: crypto.randomBytes(9).toString('hex') })).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }
  async function session(req) {
    const token = /(?:^|;\s*)rtx_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    if (!token) return null;
    const [payload, sig] = token.split('.');
    if (!sig || !safeEqual(sig, sign(payload))) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const a = await db.get('admins', 'admin');
    if (data.exp < Date.now() || data.v !== a.version) return null;
    return { email: a.email, csrf: sign('csrf:' + payload) };
  }
  const logoutAll = async () => { const a = await db.get('admins', 'admin'); await db.set('admins', { ...a, version: a.version + 1 }); };
  const cookie = (value, maxAge = HOURS * 3600) => `rtx_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${config.production ? '; Secure' : ''}`;
  return { ensureAdmin, login, session, logoutAll, cookie, safeEqual };
}
module.exports = { createAuth };
