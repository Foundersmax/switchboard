import type { DB } from './db.ts';
import { UserError, type Attachment, type Msg } from './types.ts';

// Projects group chats and add their own instructions to every chat inside them.
export const MAX_PROJECTS = 50, MAX_NAME = 60, MAX_INSTRUCTIONS = 4000;
export const MAX_PROJECT_FILES = 10, MAX_PROJECT_CHARS = 1_500_000;
export type Project = { id: number; name: string; instructions: string; chats: number; files: number };
export type ProjectFile = { id: number; name: string; mediaType: string; pages?: number; chars: number };

export function listProjects(db: DB, userId: number): Project[] {
  return db.prepare(`SELECT p.id, p.name, p.instructions, (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id) AS chats,
    (SELECT COUNT(*) FROM project_files f WHERE f.project_id = p.id) AS files
    FROM projects p WHERE p.user_id = ? ORDER BY p.name COLLATE NOCASE, p.id`).all(userId) as Project[];
}

/** The project if this user owns it; a missing or foreign id is an error. */
export function ownProject(db: DB, userId: number, id: number): Project {
  const p = db.prepare(`SELECT id, name, instructions, (SELECT COUNT(*) FROM conversations c WHERE c.project_id = projects.id) AS chats,
    (SELECT COUNT(*) FROM project_files f WHERE f.project_id = projects.id) AS files FROM projects WHERE id = ? AND user_id = ?`).get(id, userId) as Project | undefined;
  if (!p) throw new UserError('That project no longer exists.');
  return p;
}

export function saveProject(db: DB, userId: number, input: { id?: number; name?: unknown; instructions?: unknown }): Project {
  const name = String(input.name ?? '').replace(/\s+/g, ' ').trim();
  const instructions = String(input.instructions ?? '').trim();
  if (!name) throw new UserError('Give the project a name.');
  if (name.length > MAX_NAME) throw new UserError(`Keep the name under ${MAX_NAME} characters.`);
  if (instructions.length > MAX_INSTRUCTIONS) throw new UserError(`Keep instructions under ${MAX_INSTRUCTIONS} characters.`);
  if (db.prepare('SELECT 1 FROM projects WHERE user_id = ? AND name = ? COLLATE NOCASE AND id IS NOT ?').get(userId, name, input.id ?? null))
    throw new UserError(`You already have a project called “${name}”.`);
  if (input.id !== undefined) {
    ownProject(db, userId, input.id);
    db.prepare('UPDATE projects SET name = ?, instructions = ? WHERE id = ?').run(name, instructions, input.id);
    return ownProject(db, userId, input.id);
  }
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM projects WHERE user_id = ?').get(userId) as any;
  if (n >= MAX_PROJECTS) throw new UserError(`You can have up to ${MAX_PROJECTS} projects.`);
  const id = Number(db.prepare('INSERT INTO projects (user_id, name, instructions, created) VALUES (?, ?, ?, ?)').run(userId, name, instructions, Date.now()).lastInsertRowid);
  return ownProject(db, userId, id);
}

/** Deletes the project; its chats are kept and simply leave it. */
export function deleteProject(db: DB, userId: number, id: number): void {
  const p = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(id, userId);
  if (!p) return;
  db.prepare('UPDATE conversations SET project_id = NULL WHERE project_id = ?').run(id);
  db.prepare('DELETE FROM project_files WHERE project_id = ?').run(id);
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

/** Project instructions go after the user's own, so the narrower context has the last word. */
export function withProject(system: string, project?: { name: string; instructions: string } | null): string {
  if (!project?.instructions) return system;
  return `${system}\n\nThis chat belongs to the user's project “${project.name}”. Follow its instructions:\n<project_instructions>\n${project.instructions}\n</project_instructions>`;
}

// Project files: documents every chat in the project can read. They ride on the
// first message of each chat, so the provider's prompt cache covers them after the first turn.
export function listProjectFiles(db: DB, userId: number, projectId: number): ProjectFile[] {
  ownProject(db, userId, projectId);
  return (db.prepare('SELECT id, name, media_type, pages, LENGTH(text) AS chars FROM project_files WHERE project_id = ? ORDER BY id').all(projectId) as any[])
    .map((f) => ({ id: f.id, name: f.name, mediaType: f.media_type, ...(f.pages ? { pages: f.pages } : {}), chars: f.chars }));
}

export function addProjectFiles(db: DB, userId: number, projectId: number, files: Attachment[]): ProjectFile[] {
  ownProject(db, userId, projectId);
  const have = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(text)), 0) AS chars FROM project_files WHERE project_id = ?').get(projectId) as any;
  if (have.n + files.length > MAX_PROJECT_FILES) throw new UserError(`A project can hold up to ${MAX_PROJECT_FILES} files.`);
  if (have.chars + files.reduce((n, f) => n + f.text.length, 0) > MAX_PROJECT_CHARS) throw new UserError('That would make the project\'s files too long for models to read. Remove a file first.');
  const insert = db.prepare('INSERT INTO project_files (project_id, name, media_type, data, text, pages, created) VALUES (?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  try { for (const f of files) insert.run(projectId, f.name, f.mediaType, f.data ?? null, f.text, f.pages ?? null, Date.now()); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  return listProjectFiles(db, userId, projectId);
}

export function removeProjectFile(db: DB, userId: number, projectId: number, fileId: number): void {
  ownProject(db, userId, projectId);
  db.prepare('DELETE FROM project_files WHERE id = ? AND project_id = ?').run(fileId, projectId);
}

export function projectAttachments(db: DB, projectId: number): Attachment[] {
  return (db.prepare('SELECT name, media_type, data, text, pages FROM project_files WHERE project_id = ? ORDER BY id').all(projectId) as any[])
    .map((f) => ({ name: f.name, mediaType: f.media_type, text: f.text, ...(f.data ? { data: f.data } : {}), ...(f.pages ? { pages: f.pages } : {}) }));
}

/** The chat with the project's files placed before anything else on its first message. */
export function withProjectFiles(messages: Msg[], files: Attachment[]): Msg[] {
  if (!files.length || !messages.length) return messages;
  const [first, ...rest] = messages;
  return [{ ...first, files: [...files, ...(first.files ?? [])] }, ...rest];
}
