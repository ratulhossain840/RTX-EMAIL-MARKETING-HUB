// File: src/service.js
'use strict';
// Campaign logic + persistent queue. Every step is saved before the next one,
// so a Render restart resumes safely and never sends the same batch twice.
const { HttpError, now, newId, validEmail } = require('./utils');
const { renderEmail } = require('./email');

const ACTIVE = ['queued', 'sending'];
const MAX_ATTEMPTS = 5;

function createService({ db, brevo }) {
  let running = null;
  const locks = new Map();
  /** Serialises changes to one campaign so user actions and the worker cannot overwrite each other */
  function withLock(id, fn) {
    const next = (locks.get(id) || Promise.resolve()).then(fn, fn);
    locks.set(id, next.catch(() => {}));
    return next;
  }

  const log = (campaignId, level, message) =>
    db.set('campaign_logs', { id: newId(), campaignId, level, message: String(message).slice(0, 500), at: now() });

  const settings = async () => ({ id: 'main', dailyLimit: 300, batchSize: 300, usage: {}, ...(await db.get('app_settings', 'main')) });
  const today = () => now().slice(0, 10);
  async function addUsage(n) {
    const s = await settings();
    s.usage = { [today()]: (s.usage[today()] || 0) + n };
    await db.set('app_settings', s);
  }
  async function quota() {
    const s = await settings();
    const used = s.usage[today()] || 0;
    let provider = null, providerError = null;
    try {
      const a = await brevo.account();
      const plan = (a.plan || []).find((p) => p.creditsType === 'sendLimit' && p.type !== 'sms');
      if (plan) provider = Number(plan.credits);
    } catch (e) { providerError = e.message; }
    const local = Math.max(0, s.dailyLimit - used);
    return { dailyLimit: s.dailyLimit, usedToday: used, providerRemaining: provider, providerError, available: provider === null ? local : Math.min(local, Math.max(0, provider)) };
  }

  /** Splits selected contacts into sendable and excluded, with reasons */
  async function audience(campaign) {
    const contacts = await db.all('contacts');
    const suppressed = new Set((await db.all('unsubscribes')).map((u) => u.email));
    const { mode, groupIds = [], contactIds = [] } = campaign.audience || {};
    const selected = contacts.filter((c) =>
      mode === 'all' || (mode === 'groups' && (c.groupIds || []).some((g) => groupIds.includes(g))) || (mode === 'contacts' && contactIds.includes(c.id)));
    const excluded = { invalid: 0, unsubscribed: 0, noConsent: 0, duplicate: 0 };
    const seen = new Set(), ok = [];
    for (const c of selected) {
      if (!validEmail(c.email)) excluded.invalid++;
      else if (c.status !== 'subscribed' || suppressed.has(c.email)) excluded.unsubscribed++;
      else if (!c.consent) excluded.noConsent++;
      else if (seen.has(c.email)) excluded.duplicate++;
      else { seen.add(c.email); ok.push(c); }
    }
    return { selected: selected.length, recipients: ok, excluded };
  }

  async function mustGet(id) {
    const c = await db.get('campaigns', id);
    if (!c) throw new HttpError(404, 'Campaign not found');
    return c;
  }

  async function preflight(id) {
    const c = await mustGet(id);
    const a = await audience(c);
    const q = await quota();
    return { selected: a.selected, eligible: a.recipients.length, excluded: a.excluded, quota: q };
  }

  async function checkProvider(c) {
    let senders;
    try { senders = (await brevo.senders()).senders || []; }
    catch (e) { throw new HttpError(400, `Provider check failed. ${e.message}`); }
    if (!senders.some((s) => s.active && s.email.toLowerCase() === c.senderEmail.toLowerCase()))
      throw new HttpError(400, `${c.senderEmail} is not a verified sender in your Brevo account`);
  }

  /** Send now (scheduledAt empty) or schedule */
  const start = (id, scheduledAt) => withLock(id, async () => {
    const c = await mustGet(id);
    if (c.status !== 'draft') throw new HttpError(409, 'Only a draft campaign can be sent or scheduled');
    let when = null;
    if (scheduledAt) {
      when = new Date(scheduledAt);
      if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() + 30000) throw new HttpError(400, 'Choose a time in the future');
    }
    await checkProvider(c);
    const { recipients } = await audience(c);
    if (!recipients.length) throw new HttpError(400, 'No eligible (consented, subscribed) recipients selected');
    await db.setMany('campaign_recipients', recipients.map((r) => ({
      id: `${c.id}_${r.id}`, campaignId: c.id, email: r.email, name: r.name || '', status: 'pending', events: [], error: '', updatedAt: now(),
    })));
    Object.assign(c, {
      status: when ? 'scheduled' : 'queued', scheduledAt: when ? when.toISOString() : null,
      counts: { total: recipients.length, sent: 0, failed: 0, skipped: 0, pending: recipients.length },
      batch: null, brevoIds: [], attempts: 0, nextAttemptAt: null, lastError: '', report: null,
    });
    await db.set('campaigns', c);
    if (when) await db.set('scheduled_campaigns', { id: c.id, campaignId: c.id, scheduledAt: c.scheduledAt });
    await log(c.id, 'info', when ? `Scheduled for ${c.scheduledAt}` : `Queued ${recipients.length} recipients`);
    return c;
  });

  const control = (id, action) => withLock(id, async () => {
    const c = await mustGet(id);
    const allowed = { pause: ['scheduled', ...ACTIVE], resume: ['paused'], cancel: ['scheduled', 'paused', ...ACTIVE] }[action];
    if (!allowed || !allowed.includes(c.status)) throw new HttpError(409, `Cannot ${action} a ${c.status} campaign`);
    if (action !== 'resume' && c.status !== 'paused' && c.batch?.phase === 'send') throw new HttpError(409, 'This batch is already being handed to Brevo; try again in a minute');
    if (action === 'pause') c.status = 'paused';
    if (action === 'resume') {
      c.status = c.scheduledAt && new Date(c.scheduledAt) > new Date() ? 'scheduled' : 'queued';
      c.attempts = 0; c.nextAttemptAt = null; c.lastError = '';
    }
    if (action === 'cancel') {
      c.status = 'cancelled'; c.completedAt = now(); c.batch = null;
      await db.remove('scheduled_campaigns', c.id);
    }
    await db.set('campaigns', c);
    await log(c.id, 'info', `Campaign ${action}d`.replace('canceld', 'cancelled'));
    return c;
  });

  async function recount(c) {
    const rows = await db.where('campaign_recipients', 'campaignId', c.id);
    const n = (s) => rows.filter((r) => r.status === s).length;
    c.counts = { total: rows.length, sent: n('sent'), failed: n('failed'), skipped: n('skipped'), pending: n('pending') };
    return rows;
  }

  async function finishBatch(c, status, error = '') {
    const rows = await db.where('campaign_recipients', 'campaignId', c.id);
    const ids = new Set(c.batch.ids);
    const batchRows = rows.filter((r) => ids.has(r.id));
    await db.setMany('campaign_recipients', batchRows.map((r) => ({ ...r, status, error, brevoId: c.batch.brevoId || null, updatedAt: now() })));
    if (status === 'sent') {
      c.brevoIds.push(c.batch.brevoId);
      await addUsage(batchRows.length);
    }
    c.batch = null; c.attempts = 0; c.nextAttemptAt = null;
    await recount(c);
  }

  /** Performs one queue step for a campaign. Returns true if it should continue immediately. */
  async function step(c) {
    const b = c.batch;
    if (!b) {
      const rows = await recount(c);
      const pending = rows.filter((r) => r.status === 'pending');
      if (!pending.length) {
        c.status = c.counts.sent ? 'completed' : 'failed';
        c.completedAt = now();
        await db.remove('scheduled_campaigns', c.id);
        await log(c.id, 'info', `Finished: ${c.counts.sent} accepted by Brevo, ${c.counts.failed} failed, ${c.counts.skipped} skipped`);
        return false;
      }
      // Re-check suppression right before sending
      const blocked = new Set((await db.all('unsubscribes')).map((u) => u.email));
      const contacts = new Map((await db.all('contacts')).map((x) => [x.email, x]));
      const gone = pending.filter((r) => blocked.has(r.email) || !contacts.get(r.email)?.consent || contacts.get(r.email)?.status !== 'subscribed');
      if (gone.length) {
        await db.setMany('campaign_recipients', gone.map((r) => ({ ...r, status: 'skipped', error: 'Unsubscribed, removed or no consent', updatedAt: now() })));
        return true;
      }
      const q = await quota();
      if (q.providerError) throw Object.assign(new Error(q.providerError), { retryable: true });
      const s = await settings();
      const size = Math.min(s.batchSize, q.available, pending.length);
      if (size <= 0) {
        c.nextAttemptAt = new Date(Date.now() + 3600000).toISOString();
        c.lastError = 'Daily sending limit reached; will continue automatically when quota is available';
        return false;
      }
      c.status = 'sending'; c.startedAt ||= now(); c.lastError = '';
      c.batch = { phase: 'list', no: c.brevoIds.length + 1, ids: pending.slice(0, size).map((r) => r.id) };
      return true;
    }
    if (b.phase === 'list') {
      b.listId = await brevo.createList(`RTX ${c.id} #${b.no}`, await brevo.folderId());
      b.phase = 'import';
      return true;
    }
    if (b.phase === 'import') {
      const rows = await db.where('campaign_recipients', 'campaignId', c.id);
      const ids = new Set(b.ids);
      b.processId = await brevo.importContacts(b.listId, rows.filter((r) => ids.has(r.id)));
      b.phase = 'wait'; b.polls = 0;
      return true;
    }
    if (b.phase === 'wait') {
      const p = await brevo.process(b.processId);
      if (p.status === 'completed') { b.phase = 'create'; return true; }
      if (++b.polls > 40) throw Object.assign(new Error('Brevo contact import did not finish'), { retryable: false });
      c.nextAttemptAt = new Date(Date.now() + 10000).toISOString();
      return false;
    }
    if (b.phase === 'create') {
      b.brevoId = await brevo.createCampaign({
        name: `${c.name} #${b.no} [${c.id}]`, subject: c.subject,
        sender: { name: c.senderName, email: c.senderEmail },
        htmlContent: renderEmail(c), recipients: { listIds: [b.listId] },
      });
      b.phase = 'send';
      return true;
    }
    // phase "send": ask Brevo first, so an uncertain earlier attempt is not repeated
    const remote = await brevo.campaign(b.brevoId);
    if (remote.status === 'draft') await brevo.sendNow(b.brevoId);
    else if (!['sent', 'queued', 'in_process', 'archive'].includes(remote.status))
      throw Object.assign(new Error(`Brevo campaign is "${remote.status}"; check it in Brevo`), { retryable: false });
    await log(c.id, 'info', `Batch ${b.no}: ${b.ids.length} recipients accepted by Brevo`);
    await finishBatch(c, 'sent');
    return true;
  }

  async function advance(id) {
    for (let i = 0; i < 40; i++) {
      const more = await withLock(id, async () => {
        const c = await db.get('campaigns', id);
        if (!c) return false;
        if (c.status === 'scheduled') {
          if (new Date(c.scheduledAt) > new Date()) return false;
          c.status = 'queued';
        }
        if (!ACTIVE.includes(c.status) || (c.nextAttemptAt && new Date(c.nextAttemptAt) > new Date())) return false;
        c.nextAttemptAt = null;
        let again = false;
        try { again = await step(c); }
        catch (e) {
          c.attempts = (c.attempts || 0) + 1;
          c.lastError = e.message;
          await log(c.id, 'error', e.message);
          if (e.status === 402) c.nextAttemptAt = new Date(Date.now() + 3600000).toISOString();
          else if (e.retryable !== false && c.attempts < MAX_ATTEMPTS)
            c.nextAttemptAt = new Date(Date.now() + Math.max((e.retryAfter || 0) * 1000, 15000 * 2 ** c.attempts)).toISOString();
          else if (c.batch?.phase === 'send') {
            // Outcome may be unknown: never mark as failed or resend automatically
            c.status = 'paused';
            await log(c.id, 'error', 'Paused. Check this campaign in Brevo before pressing Resume.');
          } else if (c.batch) await finishBatch(c, 'failed', e.message.slice(0, 300));
          else c.status = 'paused';
        }
        await db.set('campaigns', c);
        return again;
      });
      if (!more) break;
    }
  }

  function tick() {
    if (!running) running = (async () => {
      const due = (await db.all('campaigns')).filter((c) => [...ACTIVE, 'scheduled'].includes(c.status));
      for (const c of due) await advance(c.id);
    })().catch((e) => console.error('Queue error:', e.message)).finally(() => { running = null; });
    return running;
  }

  async function suppress(email, source) {
    const { contactId, normEmail } = require('./utils');
    const e = normEmail(email);
    if (!validEmail(e)) return;
    const id = contactId(e);
    if (!(await db.get('unsubscribes', id))) await db.set('unsubscribes', { id, email: e, source, at: now() });
    const c = await db.get('contacts', id);
    if (c && c.status !== 'unsubscribed') await db.set('contacts', { ...c, status: 'unsubscribed' });
  }

  /** Pulls real per-recipient events from Brevo. Only what Brevo returns is recorded. */
  const refreshReport = (id, pause = 150) => withLock(id, async () => {
    const c = await mustGet(id);
    if (!c.brevoIds?.length) throw new HttpError(400, 'Nothing has been sent yet');
    const rows = (await db.where('campaign_recipients', 'campaignId', id)).filter((r) => r.status === 'sent');
    // Oldest first, so repeated presses cover large campaigns without hitting limits
    rows.sort((a, b) => String(a.checkedAt || '').localeCompare(String(b.checkedAt || '')));
    const changed = [];
    let error = '';
    for (const r of rows.slice(0, 100)) {
      try {
        const s = await brevo.contactStats(r.email);
        const mine = (list) => (list || []).some((x) => Number(x.campaignId) === Number(r.brevoId));
        const events = [['sent', s.messagesSent], ['delivered', s.delivered], ['opened', s.opened], ['clicked', s.clicked],
          ['hard bounce', s.hardBounces], ['soft bounce', s.softBounces], ['complaint', s.complaints], ['unsubscribed', s.unsubscriptions?.userUnsubscription]]
          .filter(([, list]) => mine(list)).map(([n]) => n);
        if (events.some((x) => ['hard bounce', 'complaint', 'unsubscribed'].includes(x))) await suppress(r.email, `brevo:${events.at(-1)}`);
        changed.push({ ...r, events, checkedAt: now() });
      } catch (e) {
        if (e.status === 404) { changed.push({ ...r, checkedAt: now() }); continue; }
        error = e.message;
        break;
      }
      if (pause) await new Promise((res) => setTimeout(res, pause));
    }
    await db.setMany('campaign_recipients', changed);
    const all = await db.where('campaign_recipients', 'campaignId', id);
    const count = (n) => all.filter((r) => r.events?.includes(n)).length;
    c.report = {
      checked: all.filter((r) => r.checkedAt).length, delivered: count('delivered'), opened: count('opened'), clicked: count('clicked'),
      bounced: all.filter((r) => r.events?.some((e) => e.endsWith('bounce'))).length, unsubscribed: count('unsubscribed'), at: now(),
    };
    await db.set('campaigns', c);
    if (error && !changed.length) throw new HttpError(502, error);
    return c;
  });

  return { settings, quota, audience, preflight, start, control, tick, suppress, refreshReport, addUsage, log, mustGet, withLock };
}
module.exports = { createService };
