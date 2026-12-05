// File: server.js
'use strict';
const fs = require('node:fs');
const { loadConfig } = require('./src/config');
const { createApp } = require('./src/app');

if (fs.existsSync('.env') && process.loadEnvFile) process.loadEnvFile('.env');

(async () => {
  const config = loadConfig();
  const app = createApp(config);
  await app.init();
  app.server.listen(config.port, '0.0.0.0', () => console.log(`RTX EMAIL MARKETING HUB on port ${config.port} (database: ${app.db.kind})`));
  app.service.tick();
  setInterval(() => app.service.tick(), 20000);
  process.on('SIGTERM', () => app.server.close(() => process.exit(0)));
})().catch((e) => { console.error(e.message); process.exit(1); });
