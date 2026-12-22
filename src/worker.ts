import { config } from './config.js';
import { runMigrations } from './db/migrate.js';
import {
  startDispatchWorker,
  stopDispatchWorker,
} from './modules/dispatch/worker.js';

async function start() {
  if (config.autoMigrate) {
    await runMigrations();
  }
  startDispatchWorker();
  console.log('Dispatch worker started.');

  const shutdown = async () => {
    await stopDispatchWorker();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  console.error('Worker failed to start:', err);
  process.exit(1);
});
