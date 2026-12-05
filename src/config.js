// File: src/config.js
'use strict';
function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const c = {
    production,
    port: Number(env.PORT) || 3000,
    adminEmail: (env.ADMIN_EMAIL || '').trim().toLowerCase(),
    adminPassword: env.ADMIN_PASSWORD || '',
    sessionSecret: env.SESSION_SECRET || '',
    serviceAccount: env.FIREBASE_SERVICE_ACCOUNT || '',
    brevoKey: (env.BREVO_API_KEY || '').trim(),
    senderEmail: (env.SENDER_EMAIL || '').trim(),
    senderName: (env.SENDER_NAME || '').trim(),
    webhookToken: env.WEBHOOK_TOKEN || '',
    appUrl: (env.APP_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/$/, ''),
    // Test-only overrides; ignored in production
    brevoBase: (!production && env.BREVO_BASE_URL) || 'https://api.brevo.com/v3',
    dataFile: env.DATA_FILE || 'data/local-db.json',
  };
  const problems = [];
  if (!c.adminEmail) problems.push('ADMIN_EMAIL is missing');
  if (c.adminPassword.length < 10) problems.push('ADMIN_PASSWORD must be at least 10 characters');
  if (c.sessionSecret.length < 32) problems.push('SESSION_SECRET must be at least 32 characters');
  if (production && !c.serviceAccount) problems.push('FIREBASE_SERVICE_ACCOUNT is missing');
  if (problems.length) throw new Error('Configuration error:\n- ' + problems.join('\n- '));
  return c;
}
module.exports = { loadConfig };
