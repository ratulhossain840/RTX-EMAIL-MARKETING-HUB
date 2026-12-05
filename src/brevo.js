// File: src/brevo.js
'use strict';
class BrevoError extends Error {
  constructor(message, status, code, retryAfter) {
    super(message); this.status = status; this.code = code; this.retryAfter = retryAfter;
    this.retryable = !status || status === 429 || status >= 500;
  }
}

function createBrevo(config, fetchImpl = fetch) {
  async function call(method, path, body) {
    if (!config.brevoKey) throw new BrevoError('BREVO_API_KEY is not set on the server', 400, 'not_configured');
    let res;
    try {
      res = await fetchImpl(config.brevoBase + path, {
        method,
        headers: { 'api-key': config.brevoKey, accept: 'application/json', 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) { throw new BrevoError(`Cannot reach Brevo: ${e.message}`, 0, 'network'); }
    const raw = await res.text();
    let j = {};
    try { j = raw ? JSON.parse(raw) : {}; } catch { /* non-JSON error page */ }
    if (!res.ok) {
      const reset = Number(res.headers.get('x-sib-ratelimit-reset') || res.headers.get('retry-after')) || 0;
      throw new BrevoError(`Brevo ${res.status}: ${j.message || 'request failed'}`, res.status, j.code, reset);
    }
    return j;
  }
  return {
    account: () => call('GET', '/account'),
    senders: () => call('GET', '/senders'),
    sendTest: (msg) => call('POST', '/smtp/email', msg),
    async folderId() {
      const j = await call('GET', '/contacts/folders?limit=50&offset=0');
      const found = (j.folders || []).find((f) => f.name === 'RTX Hub') || (j.folders || [])[0];
      return found ? found.id : (await call('POST', '/contacts/folders', { name: 'RTX Hub' })).id;
    },
    createList: async (name, folderId) => (await call('POST', '/contacts/lists', { name, folderId })).id,
    importContacts: async (listId, contacts) => (await call('POST', '/contacts/import', {
      listIds: [listId], updateExistingContacts: true, emptyContactsAttributes: false, disableNotification: true,
      jsonBody: contacts.map((c) => ({ email: c.email, attributes: { FIRSTNAME: c.name || '' } })),
    })).processId,
    process: (id) => call('GET', `/processes/${id}`),
    createCampaign: async (body) => (await call('POST', '/emailCampaigns', body)).id,
    campaign: (id) => call('GET', `/emailCampaigns/${id}`),
    sendNow: (id) => call('POST', `/emailCampaigns/${id}/sendNow`),
    contactStats: (email) => call('GET', `/contacts/${encodeURIComponent(email)}/campaignStats`),
    // Creates the contact if Brevo does not have it yet, so the block always applies
    blacklist: (email) => call('POST', '/contacts', { email, emailBlacklisted: true, updateEnabled: true }),
  };
}
module.exports = { createBrevo, BrevoError };
