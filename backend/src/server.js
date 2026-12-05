const fs = require('fs');
const mongoose = require('mongoose');
const config = require('./config');
const logger = require('./utils/logger');
const { createApp } = require('./app');
const { backfillMissingUserIds } = require('./services/authService');

async function ensureStorage() {
  await fs.promises.mkdir(config.storage.encryptedPath, { recursive: true });
  await fs.promises.mkdir(config.storage.tempPath, { recursive: true });
}

async function start() {
  await ensureStorage();
  await mongoose.connect(config.mongoUri);
  logger.info('Connected to MongoDB');

  // Accounts predating the User ID feature must carry one before MFA setup or
  // receiver authorization can work for them.
  await backfillMissingUserIds().catch((err) => {
    logger.error('User ID backfill failed', { message: err.message });
  });

  const app = createApp();
  const server = app.listen(config.port, config.host, () => {
    logger.info(`Cipher Vault API listening on ${config.host}:${config.port}`);
  });

  // A port clash is the most common startup failure (a previous `npm start` whose
  // child node process was never stopped still holds the port). Without a listener
  // this surfaces as an unhandled 'error' event and a raw stack trace, so report it
  // as an actionable message and exit cleanly instead.
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.error(`Port ${config.port} is already in use — another Cipher Vault backend is still running.`, {
        port: config.port,
        host: config.host,
        hint: 'Stop the other process (or change BACKEND_PORT) and start again.',
      });
    } else if (err.code === 'EACCES') {
      logger.error(`Permission denied binding ${config.host}:${config.port}.`, {
        port: config.port,
        hint: 'Choose a port above 1024 via BACKEND_PORT.',
      });
    } else {
      logger.error('HTTP server error', { message: err.message, code: err.code });
    }
    process.exit(1);
  });

  // Shut down cleanly so nodemon restarts do not leave the port held.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      logger.info(`Received ${signal}, closing the HTTP server`);
      server.close(() => process.exit(0));
    });
  }
}

if (require.main === module) {
  start().catch((err) => {
    logger.error('Failed to start server', { message: err.message });
    process.exit(1);
  });
}

module.exports = { start };
