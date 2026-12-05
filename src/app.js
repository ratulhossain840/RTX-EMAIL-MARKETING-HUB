// File: src/app.js
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { HttpError } = require('./utils');
const { createDb, firestoreDriver, fileDriver } = require('./db');
const { createBrevo } = require('./brevo');
const { createService } = require('./service');
const { createAuth } = require('./auth');
const { buildRoutes } = require('./routes');

const PUBLIC = path.join(__dirname, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html'], '/style.css': ['style.css', 'text/css'],
  '/main.js': ['main.js', 'text/javascript'], '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=31536000', 'cache-control': 'no-store',
};

function readJson(req, max = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= max) chunks.push(c); });
    req.on('error', reject);
    req.on('end', () => {
      if (size > max) return reject(new HttpError(413, 'File or request is too large (max 2 MB)'));
      if (!size) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
  });
}

function createApp(config, { driver, brevo } = {}) {
  const db = createDb(driver || (config.serviceAccount ? firestoreDriver(config.serviceAccount) : fileDriver(config.dataFile)));
  brevo ||= createBrevo(config);
  const service = createService({ db, brevo });
  const auth = createAuth({ db, config });
  const routes = buildRoutes({ db, brevo, service, config });
  const hits = new Map();
  const limiter = (ip) => (name, max, windowMs) => {
    const key = `${name}:${ip}`, t = Date.now();
    if (hits.size > 5000) hits.clear();
    const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (list.length >= max) throw new HttpError(429, 'Too many requests. Please wait and try again.');
    list.push(t); hits.set(key, list);
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const send = (status, data, extra = {}) => {
      res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra });
      res.end(JSON.stringify(data));
    };
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
    const limit = limiter(ip);
    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/health') {
        service.tick(); // an uptime pinger also wakes the queue
        return send(200, { status: 'ok' });
      }
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        res.writeHead(200, { ...HEADERS, 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache' });
        return res.end(fs.readFileSync(path.join(PUBLIC, file)));
      }
      limit('all', 300, 60000);

      if (req.method === 'POST' && url.pathname === '/webhooks/brevo') {
        const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token') || '';
        if (!config.webhookToken || !auth.safeEqual(given, config.webhookToken)) throw new HttpError(401, 'Unauthorized');
        const body = await readJson(req);
        for (const ev of Array.isArray(body) ? body : [body]) {
          const type = String(ev.event || '').toLowerCase().replace(/_/g, '');
          if (['unsubscribe', 'unsubscribed', 'spam', 'hardbounce'].includes(type)) await service.suppress(ev.email, `webhook:${type}`);
        }
        return send(200, { ok: true });
      }

      const mutating = !['GET', 'HEAD'].includes(req.method);
      // Requiring JSON blocks cross-site HTML form posts
      if (mutating && !String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'JSON required');

      if (url.pathname === '/api/login' && req.method === 'POST') {
        limit('login', 8, 15 * 60000);
        const body = await readJson(req, 10000);
        const token = await auth.login(body.email, body.password);
        return send(200, { ok: true }, { 'set-cookie': auth.cookie(token) });
      }
      const session = await auth.session(req);
      if (!session) throw new HttpError(401, 'Please log in');
      if (mutating && !auth.safeEqual(req.headers['x-csrf-token'] || '', session.csrf)) throw new HttpError(403, 'Security token expired. Reload the page.');
      if (url.pathname === '/api/me') return send(200, session);
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        await auth.logoutAll();
        return send(200, { ok: true }, { 'set-cookie': auth.cookie('', 0) });
      }
      for (const route of routes) {
        const m = route.method === req.method && route.re.exec(url.pathname);
        if (!m) continue;
        const body = mutating ? await readJson(req) : {};
        return send(200, await route.handler({ body, params: m.slice(1), limit }));
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      const status = e.status && e.name !== 'BrevoError' ? e.status : e.name === 'BrevoError' ? 502 : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) send(status, { error: status === 500 ? 'Server or database error. Check the Render logs.' : e.message });
    }
  }

  return { server: http.createServer(handle), db, service, init: () => auth.ensureAdmin() };
}
module.exports = { createApp };
