import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveSchemaPath(): string {
  const cwdPath = path.join(process.cwd(), 'src', 'db', 'schema.sql');
  if (fs.existsSync(cwdPath)) {
    return cwdPath;
  }
  return path.join(__dirname, 'schema.sql');
}

export async function runMigrations(): Promise<void> {
  const sql = fs.readFileSync(resolveSchemaPath(), 'utf8');
  await pool.query(sql);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runMigrations()
    .then(() => {
      console.log('Database migrations completed successfully.');
      return pool.end();
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
