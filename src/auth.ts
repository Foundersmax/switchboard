import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DB } from './db.ts';
import { UserError } from './types.ts';
import { PLANS, PERIOD_MS, allowance } from './billing.ts';
import type { Tier } from './types.ts';

export interface User { id: number; email: string; plan: Tier; credits: number; period_start: number; instructions: string; verified: boolean }

export const MAX_INSTRUCTIONS = 4000;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const hash = (pw: string, salt = randomBytes(16).toString('hex')) =>
  `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;

const verify = (pw: string, stored: string) => {
  const [salt, h] = stored.split(':');
  return timingSafeEqual(Buffer.from(h, 'hex'), scryptSync(pw, salt, 32));
};

export function signup(db: DB, email: string, password: string): User {
  email = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new UserError('Enter a valid email.');
  if (password.length < 8) throw new UserError('Password must be at least 8 characters.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new UserError('That email already has an account.');
  const now = Date.now();
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO users (email, pass, plan, credits, period_start, created) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(email, hash(password), 'free', allowance('free', false), now, now);
  return getUser(db, Number(lastInsertRowid))!;
}

export function login(db: DB, email: string, password: string): User {
  const row = db.prepare('SELECT id, pass FROM users WHERE email = ?').get(email.trim().toLowerCase()) as any;
  if (!row || !verify(password, row.pass)) throw new UserError('Wrong email or password.');
  return getUser(db, row.id)!;
}

export function createSession(db: DB, userId: number): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now()); // tidy as we go
  db.prepare('INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)').run(sha256(token), userId, Date.now() + PERIOD_MS);
  return token;
}

export const endSession = (db: DB, token: string) => db.prepare('DELETE FROM sessions WHERE token = ?').run(sha256(token));

/** Loads the user and rolls their credit allowance over when a period ends. */
export function getUser(db: DB, id: number): User | undefined {
  const u = db.prepare('SELECT id, email, plan, credits, period_start, instructions, verified FROM users WHERE id = ?').get(id) as User | undefined;
  if (u) u.verified = !!u.verified;
  if (u && Date.now() - u.period_start > PERIOD_MS) {
    u.credits = allowance(u.plan, u.verified);
    u.period_start = Date.now();
    db.prepare('UPDATE users SET credits = ?, period_start = ? WHERE id = ?').run(u.credits, u.period_start, id);
  }
  return u;
}

export function userFromToken(db: DB, token: string | undefined): User | undefined {
  if (!token) return;
  const s = db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(sha256(token), Date.now()) as any;
  return s ? getUser(db, s.user_id) : undefined;
}

export function setPlan(db: DB, userId: number, plan: Tier, customer?: string) {
  // A new plan starts a fresh period with its full allowance.
  const verified = !!(db.prepare('SELECT verified FROM users WHERE id = ?').get(userId) as any)?.verified;
  db.prepare('UPDATE users SET plan = ?, credits = ?, period_start = ?, stripe_customer = COALESCE(?, stripe_customer) WHERE id = ?')
    .run(plan, allowance(plan, verified), Date.now(), customer ?? null, userId);
}

export function setInstructions(db: DB, userId: number, text: string): string {
  text = text.trim();
  if (text.length > MAX_INSTRUCTIONS) throw new UserError(`Keep instructions under ${MAX_INSTRUCTIONS} characters.`);
  db.prepare('UPDATE users SET instructions = ? WHERE id = ?').run(text, userId);
  return text;
}

/** The base system prompt plus the user's own instructions, if any. */
export const systemFor = (base: string, u: User) =>
  u.instructions ? `${base}\n\nThe user has asked you to follow these instructions:\n<user_instructions>\n${u.instructions}\n</user_instructions>` : base;

function checkPassword(db: DB, userId: number, password: string) {
  const row = db.prepare('SELECT pass FROM users WHERE id = ?').get(userId) as any;
  if (!row || !verify(password, row.pass)) throw new UserError('Current password is wrong.');
}

/** Changes the password and signs out every other session. */
export function changePassword(db: DB, userId: number, current: string, next: string, keepToken?: string) {
  checkPassword(db, userId, current);
  if (next.length < 8) throw new UserError('Password must be at least 8 characters.');
  db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(hash(next), userId);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(userId, keepToken ? sha256(keepToken) : '');
}

/** Checks the password and returns the Stripe customer to cancel, if any; deleteUser does the rest. */
export function confirmDelete(db: DB, userId: number, password: string): string | null {
  checkPassword(db, userId, password);
  return (db.prepare('SELECT stripe_customer FROM users WHERE id = ?').get(userId) as any).stripe_customer ?? null;
}

/** Removes the account and, by cascade, its sessions, chats, share links and usage. */
export const deleteUser = (db: DB, userId: number) => db.prepare('DELETE FROM users WHERE id = ?').run(userId);

export const RESET_TTL_MS = 60 * 60 * 1000;

/** A one-hour reset token for the account with this email, or null if there is none. */
export function createReset(db: DB, email: string): { token: string; userId: number; email: string } | null {
  const u = db.prepare('SELECT id, email FROM users WHERE email = ?').get(email.trim().toLowerCase()) as any;
  if (!u) return null;
  const token = randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM password_resets WHERE user_id = ? OR expires < ?').run(u.id, Date.now()); // one live link at a time
  db.prepare('INSERT INTO password_resets (token_hash, user_id, expires) VALUES (?, ?, ?)').run(sha256(token), u.id, Date.now() + RESET_TTL_MS);
  return { token, userId: u.id, email: u.email };
}

/** Uses a reset token: sets the password, ends every session, and returns the user. */
export function useReset(db: DB, token: string, password: string): User {
  const r = db.prepare('SELECT user_id, expires FROM password_resets WHERE token_hash = ?').get(sha256(token)) as any;
  if (!r || r.expires < Date.now()) throw new UserError('This reset link has expired or was already used. Ask for a new one.');
  if (password.length < 8) throw new UserError('Password must be at least 8 characters.');
  db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(hash(password), r.user_id);
  db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(r.user_id);
  markVerified(db, r.user_id); // the link reached their inbox
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(r.user_id);
  return getUser(db, r.user_id)!;
}

export const VERIFY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** A seven-day email verification token, replacing any earlier one. */
export function createVerification(db: DB, userId: number): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM email_verifications WHERE user_id = ? OR expires < ?').run(userId, Date.now());
  db.prepare('INSERT INTO email_verifications (token_hash, user_id, expires) VALUES (?, ?, ?)').run(sha256(token), userId, Date.now() + VERIFY_TTL_MS);
  return token;
}

/** Marks the email verified and tops a free account up to the full allowance. Idempotent. */
export function markVerified(db: DB, userId: number) {
  const u = getUser(db, userId);
  if (!u || u.verified) return;
  const topUp = allowance(u.plan, true) - allowance(u.plan, false);
  db.prepare('UPDATE users SET verified = 1, credits = credits + ? WHERE id = ?').run(topUp, userId);
  db.prepare('DELETE FROM email_verifications WHERE user_id = ?').run(userId);
}

export function useVerification(db: DB, token: string): User {
  const r = db.prepare('SELECT user_id, expires FROM email_verifications WHERE token_hash = ?').get(sha256(token)) as any;
  if (!r || r.expires < Date.now()) throw new UserError('This verification link has expired or was already used. Send a new one from the app.');
  markVerified(db, r.user_id);
  return getUser(db, r.user_id)!;
}
