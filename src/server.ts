import { pino } from 'pino';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { startWebhookWorker } from './webhooks.js';

const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL });
const db = createPool(config.DATABASE_URL);
db.on('error', (err) => logger.error({ err }, 'idle database connection failed'));

await migrate(db);

const server = createApp({ db, apiKey: config.API_KEY, logger }).listen(config.PORT, (err?: Error) => {
  if (err) throw err;
  logger.info({ port: config.PORT }, 'listening');
});
const stopWorker =
  config.WEBHOOK_URL && config.WEBHOOK_SECRET
    ? startWebhookWorker(db, { url: config.WEBHOOK_URL, secret: config.WEBHOOK_SECRET }, logger)
    : async () => {};

// Containers get SIGTERM on every deploy: finish open requests, then close the database.
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  await Promise.all([new Promise((resolve) => server.close(resolve)), stopWorker()]);
  await db.end();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
