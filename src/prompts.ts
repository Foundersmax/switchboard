import type { DB } from './db.ts';
import { UserError } from './types.ts';

// Saved prompts: reusable text a user inserts with "/" in the message box.
export const MAX_PROMPTS = 100, MAX_TITLE = 60, MAX_BODY = 4000;
export type Prompt = { id: number; title: string; body: string };

export function listPrompts(db: DB, userId: number): Prompt[] {
  return db.prepare('SELECT id, title, body FROM prompts WHERE user_id = ? ORDER BY title COLLATE NOCASE, id').all(userId) as Prompt[];
}

/** Creates a prompt, or updates one when `id` is given. Titles are unique per user, case aside. */
export function savePrompt(db: DB, userId: number, input: { id?: number; title?: unknown; body?: unknown }): Prompt {
  const title = String(input.title ?? '').replace(/\s+/g, ' ').trim();
  const body = String(input.body ?? '').trim();
  if (!title) throw new UserError('Give the prompt a name.');
  if (title.length > MAX_TITLE) throw new UserError(`Keep the name under ${MAX_TITLE} characters.`);
  if (!body) throw new UserError('The prompt is empty.');
  if (body.length > MAX_BODY) throw new UserError(`Keep prompts under ${MAX_BODY} characters.`);
  const clash = db.prepare('SELECT id FROM prompts WHERE user_id = ? AND title = ? COLLATE NOCASE AND id IS NOT ?').get(userId, title, input.id ?? null);
  if (clash) throw new UserError(`You already have a prompt called “${title}”.`);
  if (input.id !== undefined) {
    const r = db.prepare('UPDATE prompts SET title = ?, body = ? WHERE id = ? AND user_id = ?').run(title, body, input.id, userId);
    if (!r.changes) throw new UserError('That prompt no longer exists.');
    return { id: input.id, title, body };
  }
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE user_id = ?').get(userId) as any;
  if (n >= MAX_PROMPTS) throw new UserError(`You can keep up to ${MAX_PROMPTS} prompts. Delete one to add another.`);
  const r = db.prepare('INSERT INTO prompts (user_id, title, body, created) VALUES (?, ?, ?, ?)').run(userId, title, body, Date.now());
  return { id: Number(r.lastInsertRowid), title, body };
}

export function deletePrompt(db: DB, userId: number, id: number): void {
  db.prepare('DELETE FROM prompts WHERE id = ? AND user_id = ?').run(id, userId);
}
