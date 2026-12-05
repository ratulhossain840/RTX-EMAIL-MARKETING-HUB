// File: src/utils.js
'use strict';
const crypto = require('node:crypto');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const now = () => new Date().toISOString();
const newId = () => crypto.randomBytes(12).toString('hex');
const normEmail = (e) => String(e || '').trim().toLowerCase();
const contactId = (email) => crypto.createHash('sha256').update(normEmail(email)).digest('hex').slice(0, 32);
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,}$/;
const validEmail = (e) => { const v = normEmail(e); return v.length <= 254 && !v.includes('..') && EMAIL_RE.test(v); };
const text = (v, max, name, required = true) => {
  const s = String(v ?? '').trim();
  if (required && !s) throw new HttpError(400, `${name} is required`);
  if (s.length > max) throw new HttpError(400, `${name} is too long (max ${max})`);
  return s;
};
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function parseCsv(src) {
  const s = String(src).replace(/^﻿/, '');
  const first = s.split(/\r?\n/, 1)[0];
  const delim = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** CSV text -> [{email,name}] ; works with or without a header row */
function csvContacts(src) {
  const rows = parseCsv(src);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  let emailCol = head.findIndex((h) => ['email', 'e-mail', 'email address', 'mail'].includes(h));
  let nameCol = head.findIndex((h) => ['name', 'full name', 'first name', 'firstname'].includes(h));
  const hasHeader = emailCol >= 0;
  if (!hasHeader) {
    emailCol = Math.max(0, rows[0].findIndex((c) => c.includes('@')));
    nameCol = rows[0].length > 1 ? (emailCol === 0 ? 1 : 0) : -1;
  }
  return rows.slice(hasHeader ? 1 : 0).map((r) => ({ email: (r[emailCol] || '').trim(), name: nameCol >= 0 ? (r[nameCol] || '').trim() : '' }));
}

module.exports = { HttpError, now, newId, normEmail, contactId, validEmail, text, escapeHtml, parseCsv, csvContacts };
