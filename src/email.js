// File: src/email.js
'use strict';
const { escapeHtml } = require('./utils');

function textToHtml(t) {
  return escapeHtml(t)
    .replace(/https?:\/\/[^\s<]+/g, (u) => { const clean = u.replace(/[.,)!?]+$/, ''); return `<a href="${clean}">${clean}</a>${u.slice(clean.length)}`; })
    .replace(/\r?\n/g, '<br>');
}
/** Full email document. `unsubscribe` is Brevo's {{ unsubscribe }} tag for campaigns. */
function renderEmail(campaign, unsubscribe = '{{ unsubscribe }}') {
  const body = campaign.format === 'html' ? campaign.content : textToHtml(campaign.content);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:16px;font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#222">
<div style="max-width:600px;margin:0 auto">${body}
<hr style="border:none;border-top:1px solid #ddd;margin:28px 0 12px">
<p style="font-size:12px;color:#777">You received this because you agreed to get emails from ${escapeHtml(campaign.senderName)}.<br>
<a href="${unsubscribe}">Unsubscribe</a></p>
</div></body></html>`;
}
module.exports = { renderEmail, textToHtml };
