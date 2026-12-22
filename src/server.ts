import { config } from './config.js';
import { buildApp } from './app.js';
import { runMigrations } from './db/migrate.js';
import { closeDispatchQueue } from './modules/dispatch/queue.js';
import {
  startDispatchWorker,
  stopDispatchWorker,
} from './modules/dispatch/worker.js';
import {
  startOfflineSweepInterval,
  stopOfflineSweepInterval,
} from './modules/riders/locationService.js';

async function start() {
  if (config.autoMigrate) {
    await runMigrations();
  }
  const app = await buildApp();
  startOfflineSweepInterval();

  if (config.runWorkerInApi) {
    startDispatchWorker();
  }

  const shutdown = async () => {
    stopOfflineSweepInterval();
    await stopDispatchWorker();
    await closeDispatchQueue();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: config.port, host: config.host });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
