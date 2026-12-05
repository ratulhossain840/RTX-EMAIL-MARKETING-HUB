// File: public/main.js
'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const date = (v) => (v ? new Date(v).toLocaleString() : '—');
const view = $('#view'), modal = $('#modal');
let csrf = '', busy = 0, timer = null;

function toast(msg, bad) {
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' err' : '');
  t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), bad ? 7000 : 3500);
}
async function api(path, method = 'GET', body, quiet) {
  if (!quiet) { busy++; $('#loading').hidden = false; }
  try {
    const res = await fetch(path, {
      method,
      headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/api/login') showLogin();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  } catch (e) {
    throw e instanceof TypeError ? new Error('No connection to server. It may be waking up; try again in a minute.') : e;
  } finally {
    if (!quiet && !--busy) $('#loading').hidden = true;
  }
}
/** Runs an action, shows errors, and blocks double taps */
async function run(btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; }
}
const on = (sel, event, fn, el = view) => $$(sel, el).forEach((n) => n.addEventListener(event, (e) => {
  if (event === 'submit' || event === 'click') e.preventDefault();
  run(event === 'submit' ? e.submitter : n.tagName === 'BUTTON' ? n : null, () => fn(n, e));
}));
const values = (form) => Object.fromEntries(new FormData(form));
function openModal(html) {
  modal.innerHTML = html + '<p><button class="btn" data-close>Close</button></p>';
  $('[data-close]', modal).onclick = () => modal.close();
  if (!modal.open) modal.showModal();
}
const tag = (s) => `<span class="tag ${esc(s)}">${esc(s)}</span>`;
const stat = (label, value) => `<div class="card stat"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;

const pct = (c) => (c.counts?.total ? Math.round((100 * c.counts.sent) / c.counts.total) : 0);
const campaignRow = (c) => `<div class="item"><div><b>${esc(c.name)}</b> ${tag(c.status)}<div class="muted">${esc(c.subject)}</div>
${c.counts ? `<div class="muted">${c.counts.total} recipients · ${c.counts.sent} sent · ${c.counts.failed} failed · ${c.counts.pending} pending</div><div class="bar"><i style="width:${pct(c)}%"></i></div>` : ''}
${c.lastError ? `<div class="failed">${esc(c.lastError)}</div>` : ''}</div>
<div class="row">${c.status === 'draft' ? `<a class="btn primary" href="#compose/${esc(c.id)}">Edit / Send</a>` : `<a class="btn" href="#campaign/${esc(c.id)}">Details</a>`}</div></div>`;

const pages = {
  async quick() {
    const s = await api('/api/settings');
    const sender = s.brevo.senders.length
      ? `<select name="senderEmail">${s.brevo.senders.map((x) => `<option ${x.email === s.senderEmail ? 'selected' : ''}>${esc(x.email)}</option>`).join('')}</select>`
      : `<input name="senderEmail" type="email" value="${esc(s.senderEmail)}" required>`;
    view.innerHTML = `<h1>⚡ Quick Send</h1>${s.brevo.connected ? '' : `<div class="card failed">Brevo is not connected: ${esc(s.brevo.error)}</div>`}
      <form id="quickForm" class="card">
      <label>Email addresses (paste 100, 200, 300...)<textarea name="emails" rows="8" required placeholder="a@example.com&#10;b@example.com"></textarea></label>
      <p class="muted" id="count">0 valid-looking addresses</p>
      <label>Subject<input name="subject" maxlength="200" required></label>
      <label>Message<textarea name="content" rows="10" required></textarea></label>
      <label>Sender name<input name="senderName" value="${esc(s.senderName)}" maxlength="70" required></label>
      <label>Verified sender email${sender}</label>
      <label class="check"><input type="checkbox" name="consent" required>These people agreed to receive my emails</label>
      <button class="btn primary">🚀 Send to all</button></form>`;
    const form = $('#quickForm');
    form.emails.oninput = () => {
      const found = form.emails.value.toLowerCase().match(/[^\s,;<>"']+@[^\s,;<>"']+\.[a-z]{2,}/g) || [];
      $('#count').textContent = `${new Set(found).size} valid-looking addresses`;
    };
    on('#quickForm', 'submit', async (f) => {
      const v = values(f);
      const r = await api('/api/quick-send', 'POST', { ...v, consent: v.consent === 'on' });
      toast(`Sending to ${r.sending}. Invalid ${r.invalid}, duplicates ${r.duplicates}, unsubscribed ${r.unsubscribed}`);
      if (r.sending > r.availableToday) toast(`Only ${r.availableToday} can go today. The rest will wait.`, true);
      location.hash = 'campaign/' + r.campaignId;
    });
  },

  async dashboard() {
    const d = await api('/api/dashboard');
    const q = d.quota;
    view.innerHTML = `<h1>Dashboard</h1><div class="grid">
      ${stat('Total contacts', d.contacts)}${stat('Total campaigns', d.campaigns)}${stat('Accepted by Brevo (sent)', d.sent)}
      ${stat('Delivered (from reports)', d.delivered)}${stat('Failed', d.failed)}${stat('Pending', d.pending)}
      ${stat('Unsubscribed', d.unsubscribed)}${stat('Can send today', q.available)}</div>
      <div class="card"><h2>Daily quota</h2><div>Used by this app today: ${q.usedToday} of ${q.dailyLimit}</div>
      <div class="muted">Brevo remaining credits: ${q.providerRemaining ?? 'not available'}</div>${q.providerError ? `<div class="failed">${esc(q.providerError)}</div>` : ''}</div>
      <div class="card"><h2>Recent campaigns and performance</h2>${d.recent.map(campaignRow).join('') || '<p class="muted">No campaigns yet. <a href="#compose">Create one</a>.</p>'}</div>`;
  },

  async contacts() {
    const [contacts, groups] = await Promise.all([api('/api/contacts'), api('/api/groups')]);
    const gName = Object.fromEntries(groups.map((g) => [g.id, g.name]));
    const groupSelect = `<label>Add to group (optional)<select name="group"><option value="">None</option>${groups.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select></label>
      <label class="check"><input type="checkbox" name="consent" required>These people agreed to receive my marketing emails</label>`;
    view.innerHTML = `<h1>Contacts</h1>
      <details class="card"><summary><b>＋ Add one or many emails</b></summary><form id="add">
        <label>Name (when adding one)<input name="name" maxlength="100"></label>
        <label>Email addresses (one per line, or comma separated)<textarea name="emails" required placeholder="a@example.com&#10;Rahim <rahim@example.com>"></textarea></label>
        ${groupSelect}<button class="btn primary">Add contacts</button></form></details>
      <details class="card"><summary><b>📄 Import CSV file</b></summary><form id="csv">
        <p class="muted">Columns: name, email. Maximum 5000 rows.</p>
        <label>CSV file<input type="file" name="file" accept=".csv,.txt,text/csv" required></label>
        ${groupSelect}<button class="btn primary">Import</button></form></details>
      <details class="card"><summary><b>🏷️ Groups (${groups.length})</b></summary><form id="group" class="row"><input name="name" placeholder="New group name" maxlength="60" required><button class="btn">Create</button></form>
        ${groups.map((g) => `<div class="item"><div>${esc(g.name)}</div><button class="btn danger" data-delgroup="${esc(g.id)}">Delete</button></div>`).join('')}</details>
      <div class="card"><div class="row"><input id="search" placeholder="Search name or email" aria-label="Search"><select id="filter" aria-label="Filter"><option value="">All</option><option value="subscribed">Subscribed</option><option value="unsubscribed">Unsubscribed (suppressed)</option></select></div><div id="list"></div></div>`;

    let shown = 50;
    const draw = () => {
      const q = $('#search').value.toLowerCase(), f = $('#filter').value;
      const rows = contacts.filter((c) => (!f || c.status === f) && (c.email + ' ' + c.name).toLowerCase().includes(q));
      $('#list').innerHTML = `<p class="muted">${rows.length} contacts</p>` + rows.slice(0, shown).map((c) => `<div class="item"><div><b>${esc(c.name || '(no name)')}</b> ${tag(c.status)}<div>${esc(c.email)}</div><div class="muted">${(c.groupIds || []).map((g) => esc(gName[g])).join(', ')}</div></div>
        <div class="row"><button class="btn" data-edit="${esc(c.id)}">Edit</button>${c.status === 'subscribed' ? `<button class="btn" data-unsub="${esc(c.id)}">Unsubscribe</button>` : ''}<button class="btn danger" data-del="${esc(c.id)}">Delete</button></div></div>`).join('')
        + (rows.length > shown ? '<button class="btn" id="more">Show more</button>' : '');
      on('#more', 'click', () => { shown += 50; draw(); });
      on('[data-del]', 'click', async (b) => {
        if (!confirm('Delete this contact?')) return;
        await api('/api/contacts/' + b.dataset.del, 'DELETE'); toast('Contact deleted'); await render();
      });
      on('[data-unsub]', 'click', async (b) => {
        if (!confirm('Unsubscribe permanently? They will not receive campaigns again.')) return;
        const r = await api(`/api/contacts/${b.dataset.unsub}/unsubscribe`, 'POST'); toast(r.warning || 'Unsubscribed', Boolean(r.warning)); await render();
      });
      on('[data-edit]', 'click', (b) => {
        const c = contacts.find((x) => x.id === b.dataset.edit);
        openModal(`<h2>${esc(c.email)}</h2><form id="edit"><label>Name<input name="name" value="${esc(c.name)}" maxlength="100"></label>
          ${groups.map((g) => `<label class="check"><input type="checkbox" name="g" value="${esc(g.id)}" ${c.groupIds?.includes(g.id) ? 'checked' : ''}>${esc(g.name)}</label>`).join('')}
          <button class="btn primary">Save</button></form>`);
        on('#edit', 'submit', async (form) => {
          const data = new FormData(form);
          await api('/api/contacts/' + c.id, 'PUT', { name: data.get('name'), groupIds: data.getAll('g') });
          modal.close(); toast('Saved'); await render();
        }, modal);
      });
    };
    draw();
    $('#search').oninput = draw; $('#filter').onchange = draw;
    const report = (r) => {
      toast(`Added ${r.added}. Duplicates ${r.duplicates}, invalid ${r.invalid}, already unsubscribed ${r.suppressed}`);
      return render();
    };
    on('#add', 'submit', async (f) => { const v = values(f); await report(await api('/api/contacts', 'POST', { ...v, consent: v.consent === 'on' })); });
    on('#csv', 'submit', async (f) => {
      const file = f.file.files[0];
      if (file.size > 1024 * 1024) throw new Error('CSV must be under 1 MB');
      await report(await api('/api/contacts/import', 'POST', { filename: file.name, csv: await file.text(), group: f.group.value, consent: f.consent.checked }));
    });
    on('#group', 'submit', async (f) => { await api('/api/groups', 'POST', values(f)); toast('Group created'); await render(); });
    on('[data-delgroup]', 'click', async (b) => { if (confirm('Delete group? Contacts stay.')) { await api('/api/groups/' + b.dataset.delgroup, 'DELETE'); await render(); } });
  },

  async compose(id) {
    const [groups, contacts, s, list] = await Promise.all([api('/api/groups'), api('/api/contacts'), api('/api/settings'), api('/api/campaigns')]);
    const c = list.find((x) => x.id === id && x.status === 'draft') || { senderName: s.senderName, senderEmail: s.senderEmail, format: 'text', audience: { mode: 'all' } };
    const a = c.audience;
    const sender = s.brevo.senders.length
      ? `<select name="senderEmail">${s.brevo.senders.map((x) => `<option ${x.email === c.senderEmail ? 'selected' : ''}>${esc(x.email)}</option>`).join('')}</select>`
      : `<input name="senderEmail" type="email" value="${esc(c.senderEmail)}" required>`;
    view.innerHTML = `<h1>${c.id ? 'Edit campaign' : 'New campaign'}</h1><form id="form">
      <div class="card"><label>Campaign name<input name="name" value="${esc(c.name)}" maxlength="100" required></label>
        <label>Subject<input name="subject" value="${esc(c.subject)}" maxlength="200" required></label>
        <label>Sender name<input name="senderName" value="${esc(c.senderName)}" maxlength="70" required></label>
        <label>Verified sender email${sender}</label></div>
      <div class="card"><h2>Recipients</h2>
        <label>Send to<select name="mode"><option value="all">All subscribed contacts</option><option value="groups">Selected groups</option><option value="contacts">Selected contacts</option></select></label>
        <div data-pick="groups">${groups.map((g) => `<label class="check"><input type="checkbox" name="g" value="${esc(g.id)}" ${a.groupIds?.includes(g.id) ? 'checked' : ''}>${esc(g.name)}</label>`).join('') || '<p class="muted">No groups yet.</p>'}</div>
        <div data-pick="contacts" style="max-height:260px;overflow:auto">${contacts.filter((x) => x.status === 'subscribed').map((x) => `<label class="check"><input type="checkbox" name="c" value="${esc(x.id)}" ${a.contactIds?.includes(x.id) ? 'checked' : ''}>${esc(x.email)}</label>`).join('')}</div></div>
      <div class="card"><h2>Message</h2>
        <label>Format<select name="format"><option value="text">Plain text (links become clickable)</option><option value="html">HTML</option></select></label>
        <div class="row" id="tools"><button class="btn" data-add="bold">Bold</button><button class="btn" data-add="link">Link</button><button class="btn" data-add="button">Button</button><button class="btn" data-add="image">Image</button></div>
        <label>Content<textarea name="content" rows="12" required>${esc(c.content)}</textarea></label>
        <p class="muted">An unsubscribe link is added automatically to every campaign.</p>
        <button class="btn" id="preview">👁 Preview</button></div>
      <div class="card"><h2>Test email</h2><label>Send a test to<input type="email" name="testTo" placeholder="your own email"></label><button class="btn" id="test">Send test</button></div>
      <div class="card"><label>Schedule for (optional, your local time)<input type="datetime-local" name="when"></label>
        <div class="row"><button class="btn" id="save">Save draft</button><button class="btn primary" id="send">🚀 Send Campaign</button></div></div></form>`;
    const f = $('#form');
    f.mode.value = a.mode; f.format.value = c.format;
    const sync = () => {
      $$('[data-pick]').forEach((el) => { el.hidden = el.dataset.pick !== f.mode.value; });
      $('#tools').hidden = f.format.value !== 'html';
    };
    f.mode.onchange = f.format.onchange = sync; sync();
    const collect = () => ({
      name: f.name.value, subject: f.subject.value, senderName: f.senderName.value, senderEmail: f.senderEmail.value, format: f.format.value, content: f.content.value,
      audience: { mode: f.mode.value, groupIds: $$('[name=g]:checked', f).map((x) => x.value), contactIds: $$('[name=c]:checked', f).map((x) => x.value) },
    });
    let savedId = c.id;
    const save = async () => {
      if (!f.reportValidity()) throw new Error('Fill in the required fields');
      const r = await api(savedId ? '/api/campaigns/' + savedId : '/api/campaigns', savedId ? 'PUT' : 'POST', collect());
      savedId = r.id;
      return r;
    };
    on('[data-add]', 'click', (b) => {
      const t = f.content, sel = t.value.slice(t.selectionStart, t.selectionEnd);
      let html;
      if (b.dataset.add === 'bold') html = `<b>${sel || 'bold text'}</b>`;
      else {
        const url = prompt(b.dataset.add === 'image' ? 'Image address (https://...)' : 'Link address (https://...)', 'https://');
        if (!url) return;
        if (!/^https?:\/\/[^\s"<>]+$/.test(url)) throw new Error('Enter a full https:// address without spaces');
        if (b.dataset.add === 'link') html = `<a href="${url}">${sel || url}</a>`;
        if (b.dataset.add === 'button') html = `<p><a href="${url}" style="display:inline-block;padding:12px 22px;background:#5b5bf7;color:#fff;border-radius:8px;text-decoration:none">${sel || 'Join now'}</a></p>`;
        if (b.dataset.add === 'image') html = `<img src="${url}" alt="" style="max-width:100%;height:auto">`;
      }
      t.setRangeText(html, t.selectionStart, t.selectionEnd, 'end');
    });
    on('#preview', 'click', async () => {
      const r = await api('/api/preview', 'POST', collect());
      openModal(`<h2>${esc(f.subject.value)}</h2><iframe sandbox title="Email preview"></iframe>`);
      $('iframe', modal).srcdoc = r.html;
    });
    on('#test', 'click', async () => {
      await api('/api/test-email', 'POST', { ...collect(), to: f.testTo.value });
      toast('Test email accepted by Brevo. Check the inbox and spam folder.');
    });
    on('#save', 'click', async () => { await save(); toast('Draft saved'); history.replaceState(null, '', '#compose/' + savedId); });
    on('#send', 'click', async () => {
      const when = f.when.value ? new Date(f.when.value).toISOString() : null;
      const saved = await save();
      const p = await api(`/api/campaigns/${saved.id}/preflight`, 'POST');
      const x = p.excluded;
      openModal(`<h2>Confirm campaign</h2><p><b>${esc(saved.subject)}</b></p>
        <p>Selected: ${p.selected}<br><b>Will receive: ${p.eligible}</b><br>Excluded: ${x.unsubscribed} unsubscribed, ${x.invalid} invalid, ${x.duplicate} duplicate, ${x.noConsent} without consent</p>
        <p>Can send today: ${p.quota.available}${p.eligible > p.quota.available ? '. The rest will go automatically when quota is available.' : ''}</p>
        <p class="muted">${when ? 'Scheduled: ' + esc(date(when)) : 'Sending starts now.'}</p>
        <button class="btn primary" id="confirm" ${p.eligible ? '' : 'disabled'}>${when ? 'Schedule' : 'Yes, send now'}</button>`);
      on('#confirm', 'click', async () => {
        await api(`/api/campaigns/${saved.id}/send`, 'POST', { confirm: true, scheduledAt: when });
        modal.close(); toast(when ? 'Campaign scheduled' : 'Campaign queued'); location.hash = 'campaign/' + saved.id;
      }, modal);
    });
  },

  async campaigns() {
    const list = await api('/api/campaigns');
    view.innerHTML = `<h1>Campaigns</h1><div class="card">${list.map(campaignRow).join('') || '<p class="muted">No campaigns yet.</p>'}</div>`;
  },

  async campaign(id, quiet) {
    const { campaign: c, recipients, logs } = await api('/api/campaigns/' + id, 'GET', null, quiet);
    if (location.hash !== '#campaign/' + id) return;
    const n = c.counts || { total: 0, sent: 0, failed: 0, skipped: 0, pending: 0 };
    const live = ['queued', 'sending', 'scheduled'].includes(c.status);
    const act = (a, label, show) => (show ? `<button class="btn" data-act="${a}">${label}</button>` : '');
    view.innerHTML = `<h1>${esc(c.name)} ${tag(c.status)}</h1><div class="card"><div><b>${esc(c.subject)}</b></div>
      <div class="muted">Scheduled: ${esc(date(c.scheduledAt))}<br>Started: ${esc(date(c.startedAt))}<br>Completed: ${esc(date(c.completedAt))}</div>
      ${c.lastError ? `<p class="failed">${esc(c.lastError)}</p>` : ''}
      <div class="row">${act('pause', '⏸ Pause', live)}${act('resume', '▶ Resume', c.status === 'paused')}${act('cancel', '✖ Cancel', live || c.status === 'paused')}
      ${act('refresh', '🔄 Get delivery report', c.brevoIds?.length)}${act('delete', '🗑 Delete', ['completed', 'failed', 'cancelled'].includes(c.status))}</div></div>
      <div class="grid">${stat('Recipients', n.total)}${stat('Accepted by Brevo', n.sent)}${stat('Failed', n.failed)}${stat('Pending', n.pending)}${stat('Skipped', n.skipped)}
      ${c.report ? stat('Delivered', c.report.delivered) + stat('Opened', c.report.opened) + stat('Clicked', c.report.clicked) + stat('Bounced', c.report.bounced) + stat('Unsubscribed', c.report.unsubscribed) : ''}</div>
      <p class="muted">${c.report ? `Report checked for ${c.report.checked} recipients at ${esc(date(c.report.at))}. Data can arrive late.` : 'Delivery, bounce and click data appear only after Brevo provides them.'}</p>
      <div class="card"><h2>Recipients</h2>${recipients.slice(0, 500).map((r) => `<div class="item"><div>${esc(r.email)}${r.error ? `<div class="failed">${esc(r.error)}</div>` : ''}<div class="muted">${esc((r.events || []).join(', '))}</div></div><div>${tag(r.status)}</div></div>`).join('')}
      ${recipients.length > 500 ? '<p class="muted">Showing first 500.</p>' : ''}</div>
      <div class="card"><h2>Log</h2>${logs.map((l) => `<div class="item"><div class="${l.level === 'error' ? 'failed' : ''}">${esc(l.message)}</div><div class="muted">${esc(date(l.at))}</div></div>`).join('')}</div>`;
    on('[data-act]', 'click', async (b) => {
      const a = b.dataset.act;
      if (['cancel', 'delete'].includes(a) && !confirm(`Really ${a} this campaign?`)) return;
      if (a === 'delete') { await api('/api/campaigns/' + id, 'DELETE'); location.hash = 'campaigns'; return; }
      await api(`/api/campaigns/${id}/${a}`, 'POST'); toast('Done'); await render();
    });
    clearTimeout(timer);
    if (live) timer = setTimeout(() => pages.campaign(id, true).catch((e) => toast(e.message, true)), 8000);
  },

  async settings() {
    const s = await api('/api/settings');
    const ok = (v, yes, no) => `<span class="${v ? 'completed' : 'failed'}">${v ? '✅ ' + yes : '❌ ' + no}</span>`;
    view.innerHTML = `<h1>Settings</h1><div class="card"><h2>Status</h2>
      <p>Brevo API: ${ok(s.brevo.connected, 'Connected', s.brevo.keySet ? 'Error' : 'API key not set')} <span class="muted">${esc(s.brevo.error)}</span></p>
      <p>Database (${esc(s.database.kind)}): ${ok(s.database.connected, 'Connected', 'Error')} <span class="muted">${esc(s.database.error)}</span></p>
      <p>Environment: ${esc(s.environment.mode)} · Node ${esc(s.environment.node)}</p>
      <p>Unsubscribe webhook: ${ok(s.environment.webhookReady, 'Token set', 'WEBHOOK_TOKEN not set')}<br><span class="muted">${esc((s.environment.appUrl || location.origin) + '/webhooks/brevo?token=YOUR_WEBHOOK_TOKEN')}</span></p>
      <p>Verified senders: ${s.brevo.senders.map((x) => esc(x.email)).join(', ') || '—'}</p>
      <p class="muted">The API key is set only in Render → Environment. It is never shown here.</p></div>
      <form class="card" id="prefs"><h2>Campaign preferences</h2>
      <label>Default sender name<input name="senderName" value="${esc(s.senderName)}" maxlength="70"></label>
      <label>Default verified sender email<input name="senderEmail" type="email" value="${esc(s.senderEmail)}"></label>
      <label>Daily sending limit (Brevo free: 300)<input name="dailyLimit" type="number" min="1" value="${s.dailyLimit}" required></label>
      <label>Emails per batch<input name="batchSize" type="number" min="1" max="300" value="${s.batchSize}" required></label>
      <button class="btn primary">Save settings</button></form>
      <form class="card" id="testForm"><h2>Send test email</h2><label>To<input type="email" name="to" required></label><button class="btn">Send test</button></form>`;
    on('#prefs', 'submit', async (f) => { await api('/api/settings', 'PUT', values(f)); toast('Settings saved'); });
    on('#testForm', 'submit', async (f) => {
      await api('/api/test-email', 'POST', { to: f.to.value, subject: 'RTX Hub test', content: 'Your RTX EMAIL MARKETING HUB works.', format: 'text', senderName: s.senderName || 'RTX Hub', senderEmail: s.senderEmail });
      toast('Accepted by Brevo. Check your inbox and spam folder.');
    });
  },
};

async function render() {
  clearTimeout(timer);
  const [page, arg] = (location.hash.slice(1) || 'quick').split('/');
  $$('nav a').forEach((a) => a.classList.toggle('on', a.hash === '#' + page));
  $('#nav').classList.remove('open');
  if (modal.open) modal.close();
  try { await (pages[page] || pages.quick)(arg); }
  catch (e) { view.innerHTML = `<div class="card failed">${esc(e.message)}</div>`; }
}
function showLogin() { clearTimeout(timer); $('#shell').hidden = true; $('#login').hidden = false; }
async function boot() {
  try { csrf = (await api('/api/me')).csrf; } catch { return showLogin(); }
  $('#login').hidden = true; $('#shell').hidden = false;
  await render();
}
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('theme', t); } catch { /* private mode */ }
}
let saved = null;
try { saved = localStorage.getItem('theme'); } catch { /* private mode */ }
setTheme(saved || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
$('#theme').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
$('#menu').onclick = (e) => { e.stopPropagation(); $('#nav').classList.toggle('open'); };
document.addEventListener('click', (e) => { if (!e.target.closest('#nav')) $('#nav').classList.remove('open'); });
$('#logout').onclick = (e) => run(e.target, async () => { await api('/api/logout', 'POST'); showLogin(); });
on('#loginForm', 'submit', async (f) => { await api('/api/login', 'POST', values(f)); f.reset(); await boot(); }, document);
window.addEventListener('hashchange', render);
boot();
