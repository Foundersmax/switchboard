// A consistent copy of the live database, safe to run while the server is up.
// Usage: npm run backup [-- path/to/copy.db]   (default: backups/switchboard-<UTC time>.db)
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function backup(source: string, target: string) {
  if (existsSync(target)) throw new Error(`${target} already exists; pick a new name.`);
  mkdirSync(dirname(target), { recursive: true });
  const db = new DatabaseSync(source, { readOnly: true });
  try { db.prepare('VACUUM INTO ?').run(target); } finally { db.close(); }
  return target;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const source = process.env.DATABASE_PATH ?? 'switchboard.db';
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  const target = process.argv[2] ?? `backups/switchboard-${stamp}.db`;
  try { console.log(`Backed up ${source} to ${backup(source, target)}`); }
  catch (e) { console.error(`Backup failed: ${(e as Error).message}`); process.exit(1); }
}
