// File: test/fake-brevo.js
'use strict';
// In-memory stand-in for Brevo. No real email is ever sent by the tests.
const { BrevoError } = require('../src/brevo');
function fakeBrevo() {
  const state = { lists: {}, campaigns: {}, tests: [], blacklisted: [], sendCalls: 0, failSendTimes: 0, failImport: false, credits: 300, n: 0 };
  const api = {
    account: async () => ({ plan: [{ type: 'free', creditsType: 'sendLimit', credits: state.credits }] }),
    senders: async () => ({ senders: [{ name: 'Team', email: 'sender@example.com', active: true }] }),
    sendTest: async (m) => { state.tests.push(m); return { messageId: 'm1' }; },
    folderId: async () => 1,
    createList: async () => { const id = ++state.n; state.lists[id] = []; return id; },
    importContacts: async (id, c) => { if (state.failImport) throw new BrevoError('Brevo 400: bad import', 400); state.lists[id] = c.map((x) => x.email); return 7; },
    process: async () => ({ status: 'completed' }),
    createCampaign: async (b) => { const id = ++state.n; state.campaigns[id] = { ...b, status: 'draft' }; return id; },
    campaign: async (id) => state.campaigns[id],
    sendNow: async (id) => {
      state.sendCalls++;
      if (state.failSendTimes > 0) { state.failSendTimes--; throw new BrevoError('Brevo 500: temporary', 500); }
      state.campaigns[id].status = 'sent';
      state.credits -= state.lists[state.campaigns[id].recipients.listIds[0]].length;
    },
    contactStats: async (email) => {
      const id = Number(Object.keys(state.campaigns)[0]);
      return { messagesSent: [{ campaignId: id }], delivered: email.startsWith('u0@') ? [] : [{ campaignId: id }], hardBounces: email.startsWith('u0@') ? [{ campaignId: id }] : [] };
    },
    blacklist: async (e) => { state.blacklisted.push(e); },
  };
  return { api, state };
}
module.exports = { fakeBrevo };
