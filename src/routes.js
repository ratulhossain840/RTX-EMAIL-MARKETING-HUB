// File: src/routes.js
'use strict';
const u = require('./utils');
const { renderEmail } = require('./email');
const { HttpError, now, newId, text } = u;

function buildRoutes({ db, brevo, service, config }) {
  const routes = [];
  const on = (method, pattern, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:\w+/g, '([A-Za-z0-9_-]+)') + '$'), handler });

  async function groupIds(v) {
    const valid = new Set((await db.all('contact_groups')).map((g) => g.id));
    return [...new Set(Array.isArray(v) ? v : [])].filter((g) => valid.has(g));
  }
  async function addContacts(list, { consent, group }) {
    if (consent !== true) throw new HttpError(400, 'Confirm that these people agreed to receive your emails');
    if (list.length > 5000) throw new HttpError(400, 'Maximum 5000 rows per import');
    const groups = await groupIds(group ? [group] : []);
    const result = { added: 0, duplicates: 0, invalid: 0, suppressed: 0, invalidSamples: [] };
    const docs = new Map();
    for (const row of list) {
      const email = u.normEmail(row.email);
      if (!u.validEmail(email)) { result.invalid++; if (result.invalidSamples.length < 5) result.invalidSamples.push(String(row.email).slice(0, 80)); continue; }
      const id = u.contactId(email);
      if (docs.has(id) || (await db.get('contacts', id))) { result.duplicates++; continue; }
      const blocked = Boolean(await db.get('unsubscribes', id));
      if (blocked) result.suppressed++;
      docs.set(id, { id, email, name: String(row.name || '').trim().slice(0, 100), groupIds: groups, consent: true, consentAt: now(), status: blocked ? 'unsubscribed' : 'subscribed', createdAt: now() });
      result.added++;
    }
    await db.setMany('contacts', [...docs.values()]);
    return result;
  }

  on('GET', '/api/dashboard', async () => {
    const [contacts, campaigns] = [await db.all('contacts'), await db.all('campaigns')];
    const sum = (k) => campaigns.reduce((n, c) => n + (c.counts?.[k] || 0), 0);
    return {
      contacts: contacts.length, unsubscribed: contacts.filter((c) => c.status === 'unsubscribed').length,
      campaigns: campaigns.length, sent: sum('sent'), failed: sum('failed'), pending: sum('pending'),
      delivered: campaigns.reduce((n, c) => n + (c.report?.delivered || 0), 0),
      quota: await service.quota(),
      recent: campaigns.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5),
    };
  });

  on('GET', '/api/contacts', async () => (await db.all('contacts')).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  on('POST', '/api/contacts', async ({ body }) => {
    const lines = String(body.emails || '').split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
    const list = lines.map((line) => {
      const m = /^(.*?)<([^>]+)>$/.exec(line);
      return m ? { name: m[1].trim(), email: m[2] } : { name: lines.length === 1 ? body.name : '', email: line };
    });
    if (!list.length) throw new HttpError(400, 'Enter at least one email address');
    return addContacts(list, body);
  });
  on('POST', '/api/contacts/import', async ({ body }) => {
    if (!/\.(csv|txt)$/i.test(body.filename || '')) throw new HttpError(400, 'Only .csv or .txt files are allowed');
    const csv = String(body.csv || '');
    if (csv.includes('\u0000')) throw new HttpError(400, 'This is not a text CSV file (export your sheet as CSV)');
    const rows = u.csvContacts(csv);
    if (!rows.length) throw new HttpError(400, 'No rows found in the file');
    return addContacts(rows, body);
  });
  on('PUT', '/api/contacts/:id', async ({ body, params: [id] }) => {
    const c = await db.get('contacts', id);
    if (!c) throw new HttpError(404, 'Contact not found');
    // Email is the identity; to change it, delete and add again
    return db.set('contacts', { ...c, name: text(body.name, 100, 'Name', false), groupIds: await groupIds(body.groupIds) });
  });
  on('DELETE', '/api/contacts/:id', async ({ params: [id] }) => { await db.remove('contacts', id); return { ok: true }; });
  on('POST', '/api/contacts/:id/unsubscribe', async ({ params: [id] }) => {
    const c = await db.get('contacts', id);
    if (!c) throw new HttpError(404, 'Contact not found');
    await service.suppress(c.email, 'admin');
    let warning = '';
    try { await brevo.blacklist(c.email); } catch (e) { warning = `Blocked here, but Brevo was not updated: ${e.message}`; }
    return { ok: true, warning };
  });
  on('GET', '/api/unsubscribes', async () => (await db.all('unsubscribes')).sort((a, b) => b.at.localeCompare(a.at)));

  on('GET', '/api/groups', async () => db.all('contact_groups'));
  on('POST', '/api/groups', async ({ body }) => {
    const name = text(body.name, 60, 'Group name');
    if ((await db.all('contact_groups')).some((g) => g.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'Group already exists');
    return db.set('contact_groups', { id: newId(), name, createdAt: now() });
  });
  on('DELETE', '/api/groups/:id', async ({ params: [id] }) => {
    const members = (await db.all('contacts')).filter((c) => c.groupIds?.includes(id));
    await db.setMany('contacts', members.map((c) => ({ ...c, groupIds: c.groupIds.filter((g) => g !== id) })));
    await db.remove('contact_groups', id);
    return { ok: true };
  });

  async function campaignFields(body) {
    const senderEmail = u.normEmail(body.senderEmail);
    if (!u.validEmail(senderEmail)) throw new HttpError(400, 'Sender email is not valid');
    const a = body.audience || {};
    if (!['all', 'groups', 'contacts'].includes(a.mode)) throw new HttpError(400, 'Choose recipients');
    return {
      name: text(body.name, 100, 'Campaign name'), subject: text(body.subject, 200, 'Subject'),
      senderName: text(body.senderName, 70, 'Sender name'), senderEmail,
      format: body.format === 'html' ? 'html' : 'text', content: text(body.content, 100000, 'Message'),
      audience: { mode: a.mode, groupIds: await groupIds(a.groupIds), contactIds: (Array.isArray(a.contactIds) ? a.contactIds : []).map(String).slice(0, 5000) },
    };
  }
  // One click: pasted addresses -> contacts -> campaign -> queue
  on('POST', '/api/quick-send', async ({ body }) => {
    const items = String(body.emails || '').split(/[\s,;<>"']+/).filter((s) => s.includes('@'));
    const all = items.map((s) => u.normEmail(s.replace(/^mailto:/i, '').replace(/\.+$/, '')));
    const emails = [...new Set(all.filter(u.validEmail))];
    if (!emails.length) throw new HttpError(400, 'No valid email address found');
    if (emails.length > 5000) throw new HttpError(400, 'Maximum 5000 addresses at a time');
    // Validate every field before anything is saved
    const input = { ...body, name: `Quick: ${String(body.subject || '').slice(0, 60)}`, format: 'text', audience: { mode: 'contacts', contactIds: emails.map(u.contactId) } };
    const fields = await campaignFields(input);
    await addContacts(emails.map((email) => ({ email })), { consent: body.consent });
    const c = await db.set('campaigns', { id: newId(), ...fields, status: 'draft', createdAt: now(), counts: null, brevoIds: [] });
    const { recipients, excluded } = await service.audience(c);
    try { await service.start(c.id); }
    catch (e) { await db.remove('campaigns', c.id); throw e; }
    const quota = await service.quota();
    service.tick();
    return {
      campaignId: c.id, sending: recipients.length, invalid: all.filter((e) => !u.validEmail(e)).length,
      duplicates: all.filter(u.validEmail).length - emails.length, unsubscribed: excluded.unsubscribed, availableToday: quota.available,
    };
  });

  on('GET', '/api/campaigns', async () => (await db.all('campaigns')).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  on('POST', '/api/campaigns', async ({ body }) =>
    db.set('campaigns', { id: newId(), ...(await campaignFields(body)), status: 'draft', createdAt: now(), counts: null, brevoIds: [] }));
  on('PUT', '/api/campaigns/:id', async ({ body, params: [id] }) => service.withLock(id, async () => {
    const c = await service.mustGet(id);
    if (c.status !== 'draft') throw new HttpError(409, 'Only drafts can be edited');
    return db.set('campaigns', { ...c, ...(await campaignFields(body)) });
  }));
  on('DELETE', '/api/campaigns/:id', async ({ params: [id] }) => service.withLock(id, async () => {
    const c = await service.mustGet(id);
    if (!['draft', 'completed', 'failed', 'cancelled'].includes(c.status)) throw new HttpError(409, 'Cancel the campaign before deleting it');
    for (const col of ['campaign_recipients', 'campaign_logs']) await db.removeMany(col, (await db.where(col, 'campaignId', id)).map((r) => r.id));
    await db.remove('campaigns', id);
    return { ok: true };
  }));
  on('GET', '/api/campaigns/:id', async ({ params: [id] }) => ({
    campaign: await service.mustGet(id),
    recipients: await db.where('campaign_recipients', 'campaignId', id),
    logs: (await db.where('campaign_logs', 'campaignId', id)).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50),
  }));
  on('POST', '/api/campaigns/:id/preflight', async ({ params: [id] }) => service.preflight(id));
  on('POST', '/api/campaigns/:id/send', async ({ body, params: [id] }) => {
    if (body.confirm !== true) throw new HttpError(400, 'Confirmation required');
    const c = await service.start(id, body.scheduledAt);
    service.tick();
    return c;
  });
  on('POST', '/api/campaigns/:id/:action', async ({ params: [id, action] }) => {
    if (action === 'refresh') return service.refreshReport(id);
    const c = await service.control(id, action);
    if (action === 'resume') service.tick();
    return c;
  });

  on('POST', '/api/preview', async ({ body }) => ({
    html: renderEmail({ format: body.format, content: String(body.content || '').slice(0, 100000), senderName: String(body.senderName || '') }, '#'),
  }));
  on('POST', '/api/test-email', async ({ body, limit }) => {
    limit('test', 10, 3600000);
    const to = u.normEmail(body.to);
    if (!u.validEmail(to)) throw new HttpError(400, 'Enter a valid test email address');
    if (await db.get('unsubscribes', u.contactId(to))) throw new HttpError(400, 'This address has unsubscribed');
    const f = await campaignFields({ ...body, name: body.name || 'Test', audience: { mode: 'all' } });
    if ((await service.quota()).available < 1) throw new HttpError(429, 'Daily sending limit reached');
    try {
      const r = await brevo.sendTest({
        sender: { name: f.senderName, email: f.senderEmail }, to: [{ email: to }],
        subject: `[TEST] ${f.subject}`, htmlContent: renderEmail(f, '#'),
      });
      await service.addUsage(1);
      return { ok: true, messageId: r.messageId };
    } catch (e) { throw new HttpError(502, e.message); }
  });

  on('GET', '/api/settings', async () => {
    const s = await service.settings();
    const brevoStatus = { keySet: Boolean(config.brevoKey), connected: false, error: '', senders: [] };
    try {
      await brevo.account();
      brevoStatus.connected = true;
      brevoStatus.senders = ((await brevo.senders()).senders || []).filter((x) => x.active).map((x) => ({ name: x.name, email: x.email }));
    } catch (e) { brevoStatus.error = e.message; }
    let dbError = '';
    try { await db.ping(); } catch (e) { dbError = e.message; }
    return {
      brevo: brevoStatus, database: { kind: db.kind, connected: !dbError, error: dbError },
      environment: { mode: config.production ? 'production' : 'development', node: process.version, appUrl: config.appUrl, webhookReady: Boolean(config.webhookToken) },
      senderName: s.senderName || config.senderName, senderEmail: s.senderEmail || config.senderEmail,
      dailyLimit: s.dailyLimit, batchSize: s.batchSize,
    };
  });
  on('PUT', '/api/settings', async ({ body }) => {
    const int = (v, min, max, name) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be ${min}-${max}`); return n; };
    const senderEmail = u.normEmail(body.senderEmail);
    if (senderEmail && !u.validEmail(senderEmail)) throw new HttpError(400, 'Sender email is not valid');
    await db.set('app_settings', {
      ...(await service.settings()), senderName: text(body.senderName, 70, 'Sender name', false), senderEmail,
      dailyLimit: int(body.dailyLimit, 1, 100000, 'Daily limit'), batchSize: int(body.batchSize, 1, 300, 'Batch size'),
    });
    return { ok: true };
  });

  return routes;
}
module.exports = { buildRoutes };
