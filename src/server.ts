import { config } from './config.js';
import { buildApp } from './app.js';
import { runMigrations } from './db/migrate.js';

async function start() {
  if (config.autoMigrate) {
    await runMigrations();
  }
  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
