/**
 * Consistent online backup of the SQLite database (safe while Spectre is running).
 *   npm run backup                 → backups/spectre-YYYY-MM-DDTHH-MM-SS.db
 *   npm run backup -- /path/to.db  → that file
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

try {
  process.loadEnvFile('.env');
} catch {}

const source = process.env.DB_PATH || 'data/spectre.db';
const target = resolve(process.argv[2] ?? `backups/spectre-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.db`);
mkdirSync(dirname(target), { recursive: true });
const db = new DatabaseSync(source, { readOnly: true });
db.prepare('VACUUM INTO ?').run(target);
db.close();
console.log(`Backed up ${source} → ${target}`);
