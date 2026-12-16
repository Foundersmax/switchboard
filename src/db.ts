import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export type DB = DatabaseSync;

export function openDb(path: string): DB {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL,
      plan TEXT NOT NULL DEFAULT 'free', credits INTEGER NOT NULL, period_start INTEGER NOT NULL,
      stripe_customer TEXT, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL, content TEXT NOT NULL, images TEXT, model TEXT, route TEXT,
      input_tokens INTEGER, output_tokens INTEGER, credits INTEGER, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      model TEXT NOT NULL, provider TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
      cost_usd REAL NOT NULL, credits INTEGER NOT NULL, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS usage_user ON usage(user_id, created);
    CREATE INDEX IF NOT EXISTS msg_conv ON messages(conversation_id, id);
  `);
  // Added after launch: document attachments.
  const cols = (db.prepare('PRAGMA table_info(messages)').all() as any[]).map((c) => c.name);
  if (!cols.includes('files')) db.exec('ALTER TABLE messages ADD COLUMN files TEXT');
  // Added after launch: earlier answers to the latest turn, kept when it is retried.
  if (!cols.includes('hidden')) db.exec('ALTER TABLE messages ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0');
  // Added after launch: prompt-cache token counts.
  const ucols = (db.prepare('PRAGMA table_info(usage)').all() as any[]).map((c) => c.name);
  if (!ucols.includes('cache_read_tokens')) db.exec('ALTER TABLE usage ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0');
  if (!ucols.includes('cache_write_tokens')) db.exec('ALTER TABLE usage ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0');
  // What a request was for: 'chat' (billed to the user) or 'title' (ours, logged for cost).
  if (!ucols.includes('purpose')) db.exec("ALTER TABLE usage ADD COLUMN purpose TEXT NOT NULL DEFAULT 'chat'");
  // Read-only share links: a snapshot of a chat up to one message.
  db.exec(`CREATE TABLE IF NOT EXISTS shares (
    token TEXT PRIMARY KEY, conversation_id INTEGER UNIQUE NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    upto INTEGER NOT NULL, created INTEGER NOT NULL)`);
  // One-time password reset links; only a hash of the token is stored.
  db.exec(`CREATE TABLE IF NOT EXISTS password_resets (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL)`);
  // Added after launch: custom instructions.
  // Added after launch: pinned chats.
  const ccols = (db.prepare('PRAGMA table_info(conversations)').all() as any[]).map((c) => c.name);
  if (!ccols.includes('pinned')) db.exec('ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
  // Added after launch: archived chats. 0 when not archived, else when it was archived.
  if (!ccols.includes('archived')) db.exec('ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
  const ucols2 = (db.prepare('PRAGMA table_info(users)').all() as any[]).map((c) => c.name);
  // Added after launch: email verification. Accounts that existed before it count as verified.
  if (!ucols2.includes('verified')) {
    db.exec('ALTER TABLE users ADD COLUMN verified INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE users SET verified = 1');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS email_verifications (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL)`);
  if (!ucols2.includes('instructions')) db.exec("ALTER TABLE users ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
  db.exec(`CREATE TABLE IF NOT EXISTS prompts (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS prompts_user ON prompts(user_id)');
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_files (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL, media_type TEXT NOT NULL, data TEXT, text TEXT NOT NULL, pages INTEGER, created INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS project_files_project ON project_files(project_id)');
  if (!ccols.includes('project_id')) db.exec('ALTER TABLE conversations ADD COLUMN project_id INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS conversations_project ON conversations(project_id)');
  // Version 1: session tokens are stored as SHA-256 hashes. Hash any older plain ones so nobody is signed out.
  if ((db.prepare('PRAGMA user_version').get() as any).user_version < 1) {
    const rows = db.prepare('SELECT token FROM sessions').all() as any[];
    const update = db.prepare('UPDATE sessions SET token = ? WHERE token = ?');
    db.exec('BEGIN');
    for (const { token } of rows) update.run(createHash('sha256').update(token).digest('hex'), token);
    db.exec('PRAGMA user_version = 1; COMMIT');
  }
  return db;
}
