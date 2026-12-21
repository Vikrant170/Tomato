import { config } from './config.js';
import { buildApp } from './app.js';

async function start() {
  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
