import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, type DB } from './db.ts';
import { loadCatalog, tierAllows } from './catalog.ts';
import { buildRegistry, type Registry } from './providers/index.ts';
import { createSession, endSession, getUser, login, setPlan, signup, userFromToken, type User, setInstructions, systemFor, changePassword, confirmDelete, deleteUser, createReset, useReset, createVerification, useVerification } from './auth.ts';
import { listProjects, ownProject, saveProject, deleteProject, withProject, listProjectFiles, addProjectFiles, removeProjectFile, projectAttachments, withProjectFiles } from './projects.ts';
import { quickTitle, smartTitle } from './titles.ts';
import { listPrompts, savePrompt, deletePrompt } from './prompts.ts';
import { mailer, type Mailer } from './mail.ts';
import { adminStats, isAdmin } from './admin.ts';
import { checkConfig } from './config.ts';
import { available, run, type Ctx, type GatewayEvent } from './gateway.ts';
import { route, type Priority } from './router.ts';
import { PLANS, allowance } from './billing.ts';
import { cleanFiles } from './documents.ts';
import { createCheckout, createPortal, planChange, verifyWebhook, deleteCustomer } from './stripe.ts';
import { UserError, type Image, type Model, type Msg, type Tier, type Attachment } from './types.ts';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
// Scripts only from our own files (no inline script anywhere), no framing, and links
// to other sites carry no path, so share, reset and verify tokens never leak in a Referer.
export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
    "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(self), geolocation=()', // the mic is for dictation, on our own pages only
  'cross-origin-opener-policy': 'same-origin',
};

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
const SYSTEM = 'You are a helpful assistant inside Switchboard, a multi-model AI workspace. Answer clearly; use Markdown where it helps.';
const MAX_TEMP_TURNS = 200; // messages a temporary chat may carry
const MAX_BODY = 48 * 1024 * 1024; // images and PDFs ride in the body as base64
const MAX_COMPARE = 4;
// Compare answers are kept briefly so one can become a chat. Kept on the server, never sent back
// by the browser, so nobody can save (and share) an answer a model didn't give.
const COMPARE_TTL_MS = 30 * 60 * 1000;
const COMPARES_PER_USER = 5;

interface KeptCompare {
  userId: number; at: number; text: string; images?: Image[]; files?: Attachment[];
  lanes: { model: string; text: string; input: number; output: number; credits: number }[];
}

export interface AppOptions {
  db?: DB; catalog?: Model[]; registry?: Registry; env?: NodeJS.ProcessEnv; mail?: Mailer;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// --- small helpers ------------------------------------------------------------

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

/** About 120 characters of text around the first match of q, on one line. */
export function snippet(text: string, q: string): string {
  const flat = text.replace(/\s+/g, ' ');
  const at = flat.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return flat.slice(0, 120);
  const start = Math.max(0, at - 40);
  const end = Math.min(flat.length, at + q.length + 80);
  return (start ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const parse = async (req: IncomingMessage) => {
  try { return JSON.parse((await readBody(req)) || '{}'); } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'Invalid JSON');
  }
};

const cookie = (req: IncomingMessage, name: string) =>
  req.headers.cookie?.split(';').map((c) => c.trim().split('=')).find(([k]) => k === name)?.[1];

function sse(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  // A comment line every 15s keeps proxies from closing a stream that is waiting on a slow model.
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  ping.unref();
  res.on('close', () => clearInterval(ping));
  return (data: unknown) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`); };
}

/** Simple token bucket per key (user id or IP). */
function limiter(perMinute = 30) {
  const buckets = new Map<string | number, { tokens: number; at: number }>();
  return (id: string | number) => {
    const now = Date.now(); const b = buckets.get(id) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute); b.at = now;
    buckets.set(id, b);
    if (b.tokens < 1) throw new HttpError(429, 'Slow down a little: too many requests this minute.');
    b.tokens -= 1;
  };
}

/** Interleave several async streams, tagging each event with its lane. */
async function* merge<T>(streams: AsyncIterator<T>[]): AsyncGenerator<[number, T]> {
  const next = (i: number) => streams[i].next().then((r) => ({ i, r }));
  const pending = new Map(streams.map((_, i) => [i, next(i)]));
  while (pending.size) {
    const { i, r } = await Promise.race(pending.values());
    if (r.done) pending.delete(i);
    else { pending.set(i, next(i)); yield [i, r.value]; }
  }
}

function cleanImages(raw: unknown): Image[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return;
  return raw.slice(0, 4).map((i: any) => {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(i?.mediaType) || typeof i?.data !== 'string') throw new HttpError(400, 'Images must be PNG, JPEG, GIF or WebP.');
    return { mediaType: i.mediaType, data: i.data };
  });
}

// --- app ----------------------------------------------------------------------

export function createApp(opts: AppOptions = {}) {
  const env = opts.env ?? process.env;
  const db = opts.db ?? openDb(env.DATABASE_PATH ?? 'switchboard.db');
  const catalog = opts.catalog ?? loadCatalog();
  const sendMail = opts.mail ?? mailer(env);
  const registry = opts.registry ?? buildRegistry(env, env.DEMO_MODE !== '0');
  const titles: Promise<unknown>[] = []; // background title requests, awaited by tests
  const ctx: Ctx = { db, catalog, registry, system: SYSTEM, maxTokens: Number(env.MAX_OUTPUT_TOKENS ?? 8192),
    timeouts: { first: Number(env.PROVIDER_FIRST_TOKEN_MS ?? 90_000), idle: Number(env.PROVIDER_IDLE_MS ?? 60_000) } };
  const limit = limiter(Number(env.RATE_LIMIT_PER_MIN ?? 30));
  const authLimit = limiter(10); // slows password guessing
  const ip = (req: IncomingMessage) => `ip:${(env.TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket.remoteAddress}`;
  const secure = env.NODE_ENV === 'production' ? '; Secure' : '';
  const baseUrl = env.PUBLIC_URL ?? `http://localhost:${env.PORT ?? 8787}`;

  const authed = (req: IncomingMessage): User => {
    const u = userFromToken(db, cookie(req, 'sb'));
    if (!u) throw new HttpError(401, 'Sign in first.');
    return u;
  };
  const session = (res: ServerResponse, user: User, status = 200) => {
    const token = createSession(db, user.id);
    json(res, status, me(user), { 'set-cookie': `sb=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}` });
  };
  const me = (u: User) => ({ admin: isAdmin(u.email, env.ADMIN_EMAILS) || undefined, id: u.id, email: u.email, plan: u.plan, credits: u.credits, allowance: allowance(u.plan, u.verified), verified: u.verified, billing: !!stripeCustomer(u.id), periodStart: u.period_start, instructions: u.instructions });

  const ownConversation = (u: User, id: number) => {
    const c = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(id, u.id) as any;
    if (!c) throw new HttpError(404, 'Conversation not found');
    return c;
  };
  const history = (conversationId: number, beforeId = Number.MAX_SAFE_INTEGER): Msg[] =>
    (db.prepare('SELECT role, content, images, files FROM messages WHERE conversation_id = ? AND id < ? AND hidden = 0 ORDER BY id').all(conversationId, beforeId) as any[])
      .map((m) => ({ role: m.role, content: m.content, images: m.images ? JSON.parse(m.images) : undefined, files: m.files ? JSON.parse(m.files) : undefined }));

  const compares = new Map<string, KeptCompare>();
  const keepCompare = (id: string, c: KeptCompare) => {
    for (const [k, v] of compares) if (Date.now() - v.at > COMPARE_TTL_MS) compares.delete(k);
    const mine = [...compares].filter(([, v]) => v.userId === c.userId);
    for (const [k] of mine.slice(0, Math.max(0, mine.length - COMPARES_PER_USER + 1))) compares.delete(k); // oldest first
    compares.set(id, c);
  };

  /** A conversation row as the client sees it. */
  const convRow = ({ project_id, ...c }: any) => ({ ...c, pinned: !!c.pinned, archived: !!c.archived, projectId: project_id ?? null });
  const lastMessageId = (conversationId: number) =>
    (db.prepare('SELECT MAX(id) AS id FROM messages WHERE conversation_id = ? AND hidden = 0').get(conversationId) as any).id as number | null;
  // Answers to the latest turn: every assistant message after the last user message. One is shown;
  // the others were kept when the turn was retried, and the user can switch between them.
  const MAX_VARIANTS = 8;
  const variants = (conversationId: number) => {
    const lastUser = (db.prepare("SELECT MAX(id) AS id FROM messages WHERE conversation_id = ? AND role = 'user'").get(conversationId) as any).id ?? 0;
    const rows = db.prepare("SELECT id, hidden FROM messages WHERE conversation_id = ? AND role = 'assistant' AND id > ? ORDER BY id").all(conversationId, lastUser) as any[];
    return { ids: rows.map((r) => r.id as number), index: rows.findIndex((r) => !r.hidden), lastUser };
  };
  const shareInfo = (conversationId: number) => {
    const s = db.prepare('SELECT token, upto FROM shares WHERE conversation_id = ?').get(conversationId) as any;
    return s ? { url: `${baseUrl}/s/${s.token}`, upToDate: s.upto >= (lastMessageId(conversationId) ?? 0) } : null;
  };

  const sendVerification = (u: User) => {
    const token = createVerification(db, u.id);
    sendMail({
      to: u.email, subject: 'Verify your Switchboard email',
      text: `Welcome to Switchboard.\n\nVerify your email to unlock your full ${PLANS.free.credits.toLocaleString('en-US')} free credits:\n${baseUrl}/?verify=${token}\n\nThe link works for seven days. If you didn't sign up, ignore this email.`,
    }).catch((e) => console.error('Verification email failed:', e));
  };

  const stripeCustomer = (userId: number) =>
    ((db.prepare('SELECT stripe_customer FROM users WHERE id = ?').get(userId) as any)?.stripe_customer ?? null) as string | null;

  const routes: Record<string, (req: IncomingMessage, res: ServerResponse, p: string[]) => Promise<void> | void> = {
    'POST /api/auth/signup': async (req, res) => {
      authLimit(ip(req)); const b = await parse(req);
      const user = signup(db, String(b.email ?? ''), String(b.password ?? ''));
      session(res, user, 201);
      sendVerification(user);
    },
    'POST /api/auth/verify': async (req, res) => {
      authLimit(ip(req)); const b = await parse(req);
      const u = useVerification(db, String(b.token ?? ''));
      json(res, 200, { ok: true, credits: u.credits, allowance: allowance(u.plan, u.verified) });
    },
    'POST /api/me/verify-email': (req, res) => {
      const u = authed(req); authLimit(`verify:${u.id}`);
      if (u.verified) return json(res, 200, { ok: true, verified: true });
      sendVerification(u);
      json(res, 200, { ok: true });
    },
    'POST /api/auth/login': async (req, res) => { authLimit(ip(req)); const b = await parse(req); session(res, login(db, String(b.email ?? ''), String(b.password ?? ''))); },
    // Same answer whether or not the email has an account, and the mail goes out after
    // the reply, so neither the response nor its timing reveals who has signed up.
    'POST /api/auth/forgot': async (req, res) => {
      authLimit(ip(req)); const b = await parse(req);
      const email = String(b.email ?? '').trim().toLowerCase();
      authLimit(`forgot:${email}`);
      const reset = createReset(db, email);
      json(res, 200, { ok: true });
      if (reset) {
        sendMail({
          to: reset.email, subject: 'Reset your Switchboard password',
          text: `Someone asked to reset the password for this Switchboard account.\n\nSet a new password here (the link works once, for one hour):\n${baseUrl}/?reset=${reset.token}\n\nIf it wasn't you, ignore this email; your password stays the same.`,
        }).catch((e) => console.error('Password reset email failed:', e));
      }
    },
    'POST /api/auth/reset': async (req, res) => {
      authLimit(ip(req)); const b = await parse(req);
      session(res, useReset(db, String(b.token ?? ''), String(b.password ?? '')));
    },
    'POST /api/auth/logout': (req, res) => {
      const t = cookie(req, 'sb'); if (t) endSession(db, t);
      json(res, 200, { ok: true }, { 'set-cookie': `sb=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}` });
    },
    'GET /api/me': (req, res) => json(res, 200, me(authed(req))),
    'POST /api/me/password': async (req, res) => {
      const u = authed(req); authLimit(`pw:${u.id}`); const b = await parse(req);
      changePassword(db, u.id, String(b.current ?? ''), String(b.next ?? ''), cookie(req, 'sb'));
      json(res, 200, { ok: true });
    },
    // Everything we hold about the user, as one JSON file.
    'GET /api/me/export': (req, res) => {
      const u = authed(req);
      const account = db.prepare('SELECT email, plan, credits, period_start, instructions, created FROM users WHERE id = ?').get(u.id) as any;
      const conversations = (db.prepare('SELECT id, title, created, updated, archived > 0 AS archived, (SELECT name FROM projects WHERE id = project_id) AS project FROM conversations WHERE user_id = ? ORDER BY id').all(u.id) as any[]).map((c) => ({
        ...c, archived: !!c.archived,
        shared: !!db.prepare('SELECT 1 FROM shares WHERE conversation_id = ?').get(c.id),
        messages: (db.prepare('SELECT role, content, images, files, model, route, input_tokens, output_tokens, credits, created, hidden FROM messages WHERE conversation_id = ? ORDER BY id').all(c.id) as any[])
          .map(({ hidden, ...m }) => ({ ...m, images: m.images ? JSON.parse(m.images) : [], files: m.files ? JSON.parse(m.files) : [], ...(hidden ? { alternative: true } : {}) })),
      }));
      const usage = db.prepare('SELECT model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, credits, created FROM usage WHERE user_id = ? ORDER BY id').all(u.id);
      const prompts = listPrompts(db, u.id).map(({ title, body }) => ({ title, body }));
      json(res, 200, { exported: new Date().toISOString(), account, conversations, projects: listProjects(db, u.id).map(({ id, name, instructions }) => ({ name, instructions, files: projectAttachments(db, id) })), prompts, usage },
        { 'content-disposition': `attachment; filename="switchboard-export-${new Date().toISOString().slice(0, 10)}.json"`, 'cache-control': 'no-store' });
    },
    'DELETE /api/me': async (req, res) => {
      const u = authed(req); authLimit(`pw:${u.id}`); const b = await parse(req);
      const customer = confirmDelete(db, u.id, String(b.password ?? ''));
      // Cancel billing first, so a failure leaves the account intact and still paid for.
      if (customer && env.STRIPE_SECRET_KEY) {
        try { await deleteCustomer(env.STRIPE_SECRET_KEY, customer); }
        catch (e) { console.error(e); throw new HttpError(502, "We couldn't cancel your subscription, so your account was not deleted. Try again in a minute."); }
      }
      deleteUser(db, u.id);
      json(res, 200, { ok: true }, { 'set-cookie': `sb=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}` });
    },
    'PUT /api/me/instructions': async (req, res) => {
      const u = authed(req); const b = await parse(req);
      json(res, 200, { instructions: setInstructions(db, u.id, String(b.instructions ?? '')) });
    },
    'GET /api/projects': (req, res) => json(res, 200, { projects: listProjects(db, authed(req).id) }),
    'POST /api/projects': async (req, res) => {
      const u = authed(req); const b = await parse(req);
      json(res, 201, saveProject(db, u.id, { name: b.name, instructions: b.instructions }));
    },
    'PUT /api/projects/:id': async (req, res, [id]) => {
      const u = authed(req); const b = await parse(req);
      json(res, 200, saveProject(db, u.id, { id: Number(id), name: b.name, instructions: b.instructions }));
    },
    'GET /api/projects/:id/files': (req, res, [id]) => json(res, 200, { files: listProjectFiles(db, authed(req).id, Number(id)) }),
    'POST /api/projects/:id/files': async (req, res, [id]) => {
      const u = authed(req); limit(u.id); const b = await parse(req);
      const files = await cleanFiles(b.files);
      if (!files) throw new HttpError(400, 'Choose a file to add.');
      json(res, 201, { files: addProjectFiles(db, u.id, Number(id), files) });
    },
    'DELETE /api/projects/:id/files/:fileId': (req, res, [id, fileId]) => {
      const u = authed(req); removeProjectFile(db, u.id, Number(id), Number(fileId)); json(res, 200, { files: listProjectFiles(db, u.id, Number(id)) });
    },
    'DELETE /api/projects/:id': (req, res, [id]) => {
      deleteProject(db, authed(req).id, Number(id)); json(res, 200, { ok: true });
    },
    'GET /api/prompts': (req, res) => json(res, 200, { prompts: listPrompts(db, authed(req).id) }),
    'POST /api/prompts': async (req, res) => {
      const u = authed(req); const b = await parse(req);
      json(res, 201, savePrompt(db, u.id, { title: b.title, body: b.body }));
    },
    'PUT /api/prompts/:id': async (req, res, [id]) => {
      const u = authed(req); const b = await parse(req);
      json(res, 200, savePrompt(db, u.id, { id: Number(id), title: b.title, body: b.body }));
    },
    'DELETE /api/prompts/:id': (req, res, [id]) => {
      deletePrompt(db, authed(req).id, Number(id)); json(res, 200, { ok: true });
    },

    'GET /api/models': (req, res) => {
      const u = authed(req);
      json(res, 200, {
        plans: PLANS,
        models: catalog.map((m) => ({
          ...m, allowed: tierAllows(u.plan, m), live: registry.live(m.provider), enabled: !!registry.get(m.provider),
        })),
      });
    },

    'POST /api/route': async (req, res) => {
      const u = authed(req); const b = await parse(req);
      const r = route(available(ctx, u), [{ role: 'user', content: String(b.message ?? ''), images: b.hasImages ? [{ mediaType: 'image/png', data: '' }] : undefined,
        files: Number(b.docChars) > 0 ? [{ name: '', mediaType: 'text/plain', text: 'x'.repeat(Math.min(Number(b.docChars), 4_000_000)) }] : undefined }], b.priority);
      json(res, 200, r ? { model: r.model.id, label: r.model.label, reason: r.reason, skill: r.intent.skill } : null);
    },

    'GET /api/conversations': (req, res) => {
      const u = authed(req);
      const q = (new URL(req.url ?? '/', 'http://x').searchParams.get('q') ?? '').trim().slice(0, 200);
      const project = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('project')) || 0;
      // Archived chats are left out of the list (?archived=1 lists only them) but still turn up in search.
      const archived = new URL(req.url ?? '/', 'http://x').searchParams.get('archived') === '1' ? 1 : 0;
      if (!q) return json(res, 200, (db.prepare(`SELECT id, title, updated, pinned, project_id, archived FROM conversations WHERE user_id = ?1
          AND (?2 = 0 OR project_id = ?2) AND (archived > 0) = ?3 ORDER BY ${archived ? 'archived' : 'pinned DESC, updated'} DESC LIMIT 200`).all(u.id, project, archived) as any[]).map(convRow));
      // Title or any message, newest first; a snippet shows where the match is when the title doesn't.
      const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      const rows = db.prepare(`SELECT c.id, c.title, c.updated, c.pinned, c.project_id, c.archived,
          (SELECT content FROM messages m WHERE m.conversation_id = c.id AND m.hidden = 0 AND m.content LIKE ?1 ESCAPE '\\' ORDER BY m.id LIMIT 1) AS hit
        FROM conversations c WHERE c.user_id = ?2 AND (c.title LIKE ?1 ESCAPE '\\' OR EXISTS
          (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.hidden = 0 AND m.content LIKE ?1 ESCAPE '\\'))
        ORDER BY c.updated DESC LIMIT 50`).all(like, u.id) as any[];
      const inTitle = (t: string) => t.toLowerCase().includes(q.toLowerCase());
      json(res, 200, rows.map(({ hit, ...c }) => ({ ...convRow(c), snippet: hit && !inTitle(c.title) ? snippet(hit, q) : undefined })));
    },
    'GET /api/conversations/:id': (req, res, [id]) => {
      const u = authed(req); const c = ownConversation(u, Number(id));
      const messages = db.prepare('SELECT id, role, content, images, files, model, route, input_tokens, output_tokens, credits, created FROM messages WHERE conversation_id = ? AND hidden = 0 ORDER BY id').all(c.id) as any[];
      const v = variants(c.id);
      const last = messages.at(-1);
      if (last?.role === 'assistant' && v.ids.length > 1) last.variants = { ids: v.ids, index: v.index };
      json(res, 200, { ...c, share: shareInfo(c.id), messages: messages.map((m) => ({
        ...m, images: m.images ? JSON.parse(m.images).length : 0,
        files: m.files ? JSON.parse(m.files).map((f: any) => ({ name: f.name, pages: f.pages })) : [],
      })) });
    },
    // Share links show the chat as it was when shared; sharing again brings it up to date.
    'POST /api/conversations/:id/share': (req, res, [id]) => {
      const u = authed(req); const c = ownConversation(u, Number(id));
      const last = lastMessageId(c.id);
      if (!last) throw new HttpError(400, 'Nothing to share yet.');
      const token = (db.prepare('SELECT token FROM shares WHERE conversation_id = ?').get(c.id) as any)?.token ?? randomBytes(16).toString('base64url');
      db.prepare('INSERT INTO shares (token, conversation_id, upto, created) VALUES (?, ?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET upto = excluded.upto')
        .run(token, c.id, last, Date.now());
      json(res, 200, shareInfo(c.id));
    },
    'DELETE /api/conversations/:id/share': (req, res, [id]) => {
      const u = authed(req); const c = ownConversation(u, Number(id));
      db.prepare('DELETE FROM shares WHERE conversation_id = ?').run(c.id);
      json(res, 200, { ok: true });
    },
    'GET /api/shared/:token': (req, res, [token]) => {
      limit(ip(req));
      const s = db.prepare('SELECT s.conversation_id, s.upto, s.created, c.title FROM shares s JOIN conversations c ON c.id = s.conversation_id WHERE s.token = ?').get(token) as any;
      if (!s) throw new HttpError(404, 'This link was turned off or never existed.');
      const rows = db.prepare('SELECT role, content, images, files, model FROM messages WHERE conversation_id = ? AND id <= ? AND hidden = 0 ORDER BY id').all(s.conversation_id, s.upto) as any[];
      json(res, 200, { title: s.title, shared: s.created, messages: rows.map((m) => {
        const model = catalog.find((x) => x.id === m.model);
        // Attachments show by name only; images and document text stay private.
        return { role: m.role, content: m.content, model: m.model ? { label: model?.label ?? m.model, provider: model?.provider ?? '' } : undefined,
          images: m.images ? JSON.parse(m.images).length : 0, files: m.files ? JSON.parse(m.files).map((f: any) => ({ name: f.name, pages: f.pages })) : [] };
      }) }, { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
    },

    'PATCH /api/conversations/:id': async (req, res, [id]) => {
      const u = authed(req); const c = ownConversation(u, Number(id)); const b = await parse(req);
      if (b.title !== undefined) {
        const title = String(b.title).replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!title) throw new HttpError(400, 'A chat needs a name.');
        db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(title, c.id);
      }
      if (b.pinned !== undefined) db.prepare('UPDATE conversations SET pinned = ? WHERE id = ?').run(b.pinned ? 1 : 0, c.id);
      // Archiving takes a chat out of the sidebar, unpinned; nothing in it is lost.
      if (b.archived !== undefined) db.prepare(b.archived ? 'UPDATE conversations SET archived = ?, pinned = 0 WHERE id = ?' : 'UPDATE conversations SET archived = ? WHERE id = ?').run(b.archived ? Date.now() : 0, c.id);
      if (b.projectId !== undefined) {
        const pid = b.projectId === null ? null : ownProject(db, u.id, Number(b.projectId)).id;
        db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(pid, c.id);
      }
      json(res, 200, convRow(db.prepare('SELECT id, title, updated, pinned, project_id, archived FROM conversations WHERE id = ?').get(c.id)));
    },
    // The chat as a Markdown file: title, then each turn under who said it.
    'GET /api/conversations/:id/markdown': (req, res, [id]) => {
      const u = authed(req); const c = ownConversation(u, Number(id));
      const rows = db.prepare('SELECT role, content, images, files, model, created FROM messages WHERE conversation_id = ? AND hidden = 0 ORDER BY id').all(c.id) as any[];
      const label = (m: string) => catalog.find((x) => x.id === m)?.label ?? m;
      const parts = [`# ${c.title}`, `_Exported from Switchboard on ${new Date().toISOString().slice(0, 10)}_`];
      for (const m of rows) {
        const extras = [...(m.files ? JSON.parse(m.files).map((f: any) => f.name) : []), ...(m.images ? [`${JSON.parse(m.images).length} image(s)`] : [])];
        parts.push(`---\n\n**${m.role === 'user' ? 'You' : label(m.model)}**${extras.length ? ` · attached: ${extras.join(', ')}` : ''}\n\n${m.content}`);
      }
      const name = c.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'chat';
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="${name}.md"`, 'cache-control': 'no-store' });
      res.end(parts.join('\n\n') + '\n');
    },
    // Start a new chat from any point in this one: everything up to that message is copied, nothing is re-run.
    'POST /api/conversations/:id/branch': async (req, res, [id]) => {
      const u = authed(req); const c = ownConversation(u, Number(id)); const b = await parse(req);
      const upto = Number(b.messageId);
      if (!db.prepare('SELECT 1 FROM messages WHERE id = ? AND conversation_id = ? AND hidden = 0').get(upto, c.id)) throw new HttpError(400, 'That message is no longer in this chat.');
      const now = Date.now();
      db.exec('BEGIN');
      try {
        const copy = Number(db.prepare('INSERT INTO conversations (user_id, title, created, updated, project_id) VALUES (?, ?, ?, ?, ?)').run(u.id, `${c.title} · branch`.slice(0, 120), now, now, c.project_id ?? null).lastInsertRowid);
        db.prepare(`INSERT INTO messages (conversation_id, role, content, images, files, model, route, input_tokens, output_tokens, credits, created)
          SELECT ?, role, content, images, files, model, route, input_tokens, output_tokens, credits, created FROM messages
          WHERE conversation_id = ? AND id <= ? AND hidden = 0 ORDER BY id`).run(copy, c.id, upto);
        db.exec('COMMIT');
        json(res, 200, { id: copy });
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    // Show another of the kept answers to the latest turn; the chat continues from the one shown.
    'POST /api/conversations/:id/variant': async (req, res, [id]) => {
      const u = authed(req); const c = ownConversation(u, Number(id)); const b = await parse(req);
      const v = variants(c.id); const pick = Number(b.id);
      if (!v.ids.includes(pick)) throw new HttpError(400, 'That answer is no longer available.');
      db.prepare("UPDATE messages SET hidden = CASE WHEN id = ? THEN 0 ELSE 1 END WHERE conversation_id = ? AND role = 'assistant' AND id > ?").run(pick, c.id, v.lastUser);
      const m = db.prepare('SELECT id, content, model, route, credits FROM messages WHERE id = ?').get(pick) as any;
      json(res, 200, { ...m, variants: { ids: v.ids, index: v.ids.indexOf(pick) } });
    },
    'DELETE /api/conversations/:id': (req, res, [id]) => {
      const u = authed(req); ownConversation(u, Number(id));
      db.prepare('DELETE FROM conversations WHERE id = ?').run(Number(id));
      json(res, 200, { ok: true });
    },

    'POST /api/chat': async (req, res) => {
      const u = authed(req); limit(u.id);
      const b = await parse(req);
      const retry = b.retry === true; // re-answer the last message; earlier answers are kept to switch back to
      const editFrom = Number(b.editFrom) || 0; // rewrite an earlier user message; drops everything after it
      const text = String(b.message ?? '').trim();
      let images = cleanImages(b.images);
      let files = await cleanFiles(b.files);
      const now = Date.now();
      let convId = Number(b.conversationId) || 0;
      let messages: Msg[];
      let replaces: number | undefined;
      let isNew = false;
      if (retry) {
        if (!convId) throw new HttpError(400, 'Nothing to retry.');
        ownConversation(u, convId);
        const last = db.prepare('SELECT id, role FROM messages WHERE conversation_id = ? AND hidden = 0 ORDER BY id DESC LIMIT 1').get(convId) as any;
        if (last?.role !== 'assistant') throw new HttpError(400, 'Nothing to retry.');
        replaces = last.id;
        messages = history(convId).slice(0, -1);
      } else if (editFrom) {
        if (!convId) throw new HttpError(400, 'Nothing to edit.');
        ownConversation(u, convId);
        const orig = db.prepare('SELECT role, images, files FROM messages WHERE id = ? AND conversation_id = ?').get(editFrom, convId) as any;
        if (orig?.role !== 'user') throw new HttpError(400, 'Only your own messages can be edited.');
        // An edit keeps the original attachments.
        images ??= orig.images ? JSON.parse(orig.images) : undefined;
        files ??= orig.files ? JSON.parse(orig.files) : undefined;
        if (!text && !images && !files) throw new HttpError(400, 'Say something first.');
        messages = [...history(convId, editFrom), { role: 'user' as const, content: text, images, files }];
      } else {
        if (!text && !images && !files) throw new HttpError(400, 'Say something first.');
        if (convId) ownConversation(u, convId);
        else {
          const pid = b.projectId ? ownProject(db, u.id, Number(b.projectId)).id : null;
          convId = Number(db.prepare('INSERT INTO conversations (user_id, title, created, updated, project_id) VALUES (?, ?, ?, ?, ?)')
            .run(u.id, quickTitle(text, files?.[0]?.name ?? 'Image'), now, now, pid).lastInsertRowid);
          isNew = true;
        }
        messages = [...history(convId), { role: 'user' as const, content: text, images, files }];
      }
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      const send = sse(res);
      send({ type: 'conversation', id: convId });

      let routeInfo: GatewayEvent | undefined;
      let finished = false;
      const project = db.prepare('SELECT p.id, p.name, p.instructions FROM projects p JOIN conversations c ON c.project_id = p.id WHERE c.id = ?').get(convId) as any;
      if (project) messages = withProjectFiles(messages, projectAttachments(db, project.id));
      for await (const ev of run(ctx, { user: u, model: String(b.model ?? 'auto'), priority: b.priority as Priority, messages, system: withProject(systemFor(SYSTEM, u), project), signal: ac.signal })) {
        if (ev.type === 'route') routeInfo = ev;
        if (ev.type === 'done') {
          // Save only once it succeeds, so a failed turn leaves the thread as it was.
          let userMessageId: number | undefined;
          db.exec('BEGIN');
          try {
            if (replaces) {
              // Keep the earlier answers as alternatives, up to a limit (oldest go first).
              const v = variants(convId);
              db.prepare("UPDATE messages SET hidden = 1 WHERE conversation_id = ? AND role = 'assistant' AND id > ?").run(convId, v.lastUser);
              for (const id of v.ids.slice(0, Math.max(0, v.ids.length - MAX_VARIANTS + 1))) db.prepare('DELETE FROM messages WHERE id = ?').run(id);
            } else {
              db.prepare('DELETE FROM messages WHERE conversation_id = ? AND hidden = 1').run(convId); // moving on: alternatives to the old turn go
              if (editFrom) db.prepare('DELETE FROM messages WHERE conversation_id = ? AND id >= ?').run(convId, editFrom);
              userMessageId = Number(db.prepare('INSERT INTO messages (conversation_id, role, content, images, files, created) VALUES (?, ?, ?, ?, ?, ?)')
                .run(convId, 'user', text, images ? JSON.stringify(images) : null, files ? JSON.stringify(files) : null, now).lastInsertRowid);
            }
            const assistantMessageId = Number(db.prepare('INSERT INTO messages (conversation_id, role, content, model, route, input_tokens, output_tokens, credits, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(convId, 'assistant', ev.text, ev.model, routeInfo?.type === 'route' ? routeInfo.reason : null, ev.input, ev.output, ev.credits, Date.now()).lastInsertRowid);
            db.prepare('UPDATE conversations SET updated = ?, archived = 0 WHERE id = ?').run(Date.now(), convId); // carrying on brings an archived chat back
            // Editing the opening message renames the chat to match.
            if (editFrom && !history(convId, editFrom).length) db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(quickTitle(text, files?.[0]?.name ?? 'Image'), convId);
            db.exec('COMMIT');
            finished = true;
            // A better title in the background; never over one the person has since changed.
            if (isNew) {
              const id = convId, quick = quickTitle(text, files?.[0]?.name ?? 'Image');
              titles.push(smartTitle(db, registry, catalog, u.id, text || quick, ev.text)
                .then((t) => { if (t) db.prepare('UPDATE conversations SET title = ? WHERE id = ? AND title = ?').run(t, id, quick); }).catch(() => {}));
            }
            const { text: _t, ...rest } = ev;
            const v = variants(convId);
            send({ ...rest, userMessageId, assistantMessageId, variants: v.ids.length > 1 ? { ids: v.ids, index: v.index } : undefined });
          } catch (e) { db.exec('ROLLBACK'); throw e; }
        } else send(ev);
      }
      if (!finished && !history(convId).length) db.prepare('DELETE FROM conversations WHERE id = ?').run(convId);
      res.end();
    },

    // A temporary chat: the browser holds the thread and sends it each turn; nothing is saved
    // but the usage record that billing needs. Projects, retries, branches and shares don't apply.
    'POST /api/chat/temporary': async (req, res) => {
      const u = authed(req); limit(u.id);
      const b = await parse(req);
      const text = String(b.message ?? '').trim();
      const images = cleanImages(b.images);
      const files = await cleanFiles(b.files);
      if (!text && !images && !files) throw new HttpError(400, 'Say something first.');
      const raw = Array.isArray(b.history) ? b.history : [];
      if (raw.length > MAX_TEMP_TURNS) throw new HttpError(400, 'This temporary chat is too long. Start a new one.');
      if (raw.length % 2) throw new HttpError(400, 'This temporary chat could not be continued. Start a new one.');
      const history: Msg[] = [];
      for (const [i, m] of raw.entries()) {
        const role = i % 2 ? 'assistant' : 'user';
        if (m?.role !== role || typeof m.content !== 'string') throw new HttpError(400, 'This temporary chat could not be continued. Start a new one.');
        history.push(role === 'user'
          ? { role, content: m.content, images: cleanImages(m.images), files: await cleanFiles(m.files) }
          : { role, content: m.content });
      }
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      const send = sse(res);
      const messages: Msg[] = [...history, { role: 'user', content: text, images, files }];
      for await (const ev of run(ctx, { user: u, model: String(b.model ?? 'auto'), priority: b.priority as Priority, messages, system: systemFor(SYSTEM, u), signal: ac.signal })) {
        if (ev.type === 'done') { const { text: _t, ...rest } = ev; send(rest); } else send(ev);
      }
      res.end();
    },

    // Same prompt, several models, streamed side by side. Not saved to a thread.
    'POST /api/compare': async (req, res) => {
      const u = authed(req); limit(u.id);
      const b = await parse(req);
      const text = String(b.message ?? '').trim();
      const models: string[] = Array.isArray(b.models) ? [...new Set(b.models.map(String))].slice(0, MAX_COMPARE) : [];
      if (!text || models.length < 2) throw new HttpError(400, 'Pick at least two models and write a prompt.');
      const images = cleanImages(b.images);
      const files = await cleanFiles(b.files);
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      const send = sse(res);
      const streams = models.map((model) => run(ctx, { user: u, model, messages: [{ role: 'user', content: text, images, files }], system: systemFor(SYSTEM, u), signal: ac.signal }));
      const compareId = randomBytes(12).toString('base64url');
      const kept: KeptCompare = { userId: u.id, at: Date.now(), text, images, files, lanes: [] };
      keepCompare(compareId, kept);
      for await (const [lane, ev] of merge(streams)) {
        if (ev.type === 'done') {
          const { text: answer, ...rest } = ev;
          kept.lanes[lane] = { model: ev.model, text: answer, input: ev.input, output: ev.output, credits: ev.credits };
          send({ lane, ...rest, compareId });
        } else send({ lane, ...ev });
      }
      res.end();
    },
    // Turn one Compare answer into a normal chat with that model.
    'POST /api/compare/continue': async (req, res) => {
      const u = authed(req); const b = await parse(req);
      const c = compares.get(String(b.compareId ?? ''));
      const lane = c && c.userId === u.id && Date.now() - c.at < COMPARE_TTL_MS ? c.lanes[Number(b.lane)] : undefined;
      if (!lane) throw new HttpError(404, 'That comparison has expired. Run it again to continue from it.');
      const now = Date.now();
      db.exec('BEGIN');
      try {
        const id = Number(db.prepare('INSERT INTO conversations (user_id, title, created, updated) VALUES (?, ?, ?, ?)')
          .run(u.id, quickTitle(c!.text, c!.files?.[0]?.name ?? 'Comparison'), now, now).lastInsertRowid);
        db.prepare('INSERT INTO messages (conversation_id, role, content, images, files, created) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, 'user', c!.text, c!.images ? JSON.stringify(c!.images) : null, c!.files ? JSON.stringify(c!.files) : null, now);
        db.prepare('INSERT INTO messages (conversation_id, role, content, model, route, input_tokens, output_tokens, credits, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, 'assistant', lane.text, lane.model, 'picked from Compare', lane.input, lane.output, lane.credits, now);
        db.exec('COMMIT');
        json(res, 200, { id, model: lane.model });
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },

    // Operators only. Anyone else gets the same 404 as a route that doesn't exist.
    'GET /api/admin/stats': (req, res) => {
      const u = authed(req);
      if (!isAdmin(u.email, env.ADMIN_EMAILS)) throw new HttpError(404, 'Not found');
      json(res, 200, adminStats(db, catalog), { 'cache-control': 'no-store' });
    },
    'GET /api/usage': (req, res) => {
      const u = authed(req);
      const byModel = db.prepare(`SELECT model, COUNT(*) AS requests, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
        SUM(cache_read_tokens) AS cached, SUM(cache_write_tokens) AS cacheWrites, SUM(credits) AS credits
        FROM usage WHERE user_id = ? AND created >= ? AND purpose = 'chat' GROUP BY model ORDER BY credits DESC`).all(u.id, u.period_start) as any[];
      // What caching saved versus paying full input price for every cached token (standard rates).
      const savedUsd = byModel.reduce((sum, r) => {
        const p = catalog.find((m) => m.id === r.model)?.price;
        if (!p) return sum;
        return sum + (r.cached * (p.in - (p.cacheRead ?? p.in)) - r.cacheWrites * ((p.cacheWrite ?? p.in) - p.in)) / 1_000_000;
      }, 0);
      json(res, 200, { ...me(u), byModel, cacheSavedCredits: Math.max(0, Math.round(savedUsd * 1000)) });
    },

    'POST /api/billing/checkout': async (req, res) => {
      const u = authed(req); const { plan } = await parse(req);
      if (!(plan in PLANS) || plan === 'free') throw new HttpError(400, 'Unknown plan');
      const priceId = env[`STRIPE_PRICE_${String(plan).toUpperCase()}`];
      if (env.STRIPE_SECRET_KEY && priceId) {
        // Already subscribed: switch plans in the portal, never a second subscription on top of the first.
        const customer = stripeCustomer(u.id);
        if (customer && u.plan !== 'free') return json(res, 200, { url: await createPortal({ secretKey: env.STRIPE_SECRET_KEY, customer, returnUrl: `${baseUrl}/` }) });
        return json(res, 200, { url: await createCheckout({ secretKey: env.STRIPE_SECRET_KEY, priceId, userId: u.id, email: u.email, plan, baseUrl, customer }) });
      }
      if (env.NODE_ENV === 'production') throw new HttpError(503, 'Billing is not configured.');
      setPlan(db, u.id, plan as Tier); // dev: instant upgrade, no payment
      json(res, 200, { url: `/?upgraded=${plan}`, dev: true });
    },
    'POST /api/billing/portal': async (req, res) => {
      const u = authed(req);
      const customer = stripeCustomer(u.id);
      if (!env.STRIPE_SECRET_KEY || !customer) throw new HttpError(400, 'There is no billing account to manage yet.');
      json(res, 200, { url: await createPortal({ secretKey: env.STRIPE_SECRET_KEY, customer, returnUrl: `${baseUrl}/` }) });
    },
    'POST /api/billing/webhook': async (req, res) => {
      if (!env.STRIPE_WEBHOOK_SECRET) throw new HttpError(503, 'Webhook secret not set');
      let event;
      try { event = verifyWebhook(await readBody(req), req.headers['stripe-signature'] as string, env.STRIPE_WEBHOOK_SECRET); }
      catch (e) { throw new HttpError(400, (e as Error).message); }
      const change = planChange(event, { pro: env.STRIPE_PRICE_PRO, max: env.STRIPE_PRICE_MAX });
      // Stripe sends many subscription updates (card changes, cancel-at-period-end...). Only a real
      // plan change resets credits; anything else would hand out a free refill.
      const current = change?.userId ? getUser(db, change.userId) : undefined;
      if (change && current) {
        if (current.plan !== change.plan) setPlan(db, change.userId, change.plan, change.customer);
        else if (change.customer) db.prepare('UPDATE users SET stripe_customer = ? WHERE id = ?').run(change.customer, change.userId);
      }
      json(res, 200, { received: true });
    },
  };

  const match = (method: string, path: string) => {
    for (const [key, fn] of Object.entries(routes)) {
      const [m, pattern] = key.split(' ');
      if (m !== method) continue;
      const a = pattern.split('/'), b = path.split('/');
      if (a.length !== b.length) continue;
      const params: string[] = [];
      if (a.every((seg, i) => (seg.startsWith(':') ? (params.push(decodeURIComponent(b[i])), true) : seg === b[i]))) return { fn, params };
    }
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (env.NODE_ENV === 'production') res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
    try {
      if (url.pathname.startsWith('/api/')) {
        // Reject cross-site writes: cookie auth plus an Origin check.
        const origin = req.headers.origin;
        if (req.method !== 'GET' && origin && new URL(origin).host !== req.headers.host && url.pathname !== '/api/billing/webhook') {
          throw new HttpError(403, 'Cross-origin request refused');
        }
        const hit = match(req.method ?? 'GET', url.pathname);
        if (!hit) throw new HttpError(404, 'Not found');
        return await hit.fn(req, res, hit.params);
      }
      if (url.pathname === '/healthz') {
        try { db.prepare('SELECT 1').get(); return json(res, 200, { ok: true }, { 'cache-control': 'no-store' }); }
        catch { return json(res, 503, { ok: false }); }
      }
      const rel = url.pathname === '/' ? 'index.html' : url.pathname === '/admin' ? 'admin.html' : /^\/s\/[\w-]+$/.test(url.pathname) ? 'share.html' : normalize(url.pathname.slice(1));
      if (rel.startsWith('..')) throw new HttpError(404, 'Not found');
      const body = await readFile(join(PUBLIC, rel)).catch(() => null);
      if (!body) throw new HttpError(404, 'Not found');
      res.writeHead(200, { 'content-type': MIME[extname(rel)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(body);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : e instanceof UserError ? 400 : 500;
      if (status === 500) console.error(e);
      if (res.headersSent) {
        // Mid-stream: tell the client in-band, since the status code has already gone.
        if (String(res.getHeader('content-type')).startsWith('text/event-stream') && !res.writableEnded)
          res.write(`data: ${JSON.stringify({ type: 'error', code: 'provider', message: 'Something went wrong on our side. Try again.' })}\n\n`);
        res.end(); return;
      }
      json(res, status, { error: status === 500 ? 'Something went wrong.' : (e as Error).message });
    }
  });
  /** Resolves once background work (chat titles) has finished. */
  (server as typeof server & { settled: () => Promise<unknown> }).settled = () => Promise.allSettled(titles.splice(0));
  if (!opts.db) server.on('close', () => db.close());
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { errors, warnings } = checkConfig(process.env);
  for (const w of warnings) console.warn(`Config warning: ${w}`);
  if (errors.length) {
    for (const e of errors) console.error(`Config error: ${e}`);
    console.error('Not starting. Fix the settings above; see "Before launch" in the README.');
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 8787);
  const server = createApp().listen(port, () => console.log(`Switchboard on http://localhost:${port}`));

  // On a redeploy, stop taking new requests and let answers that are streaming finish.
  const grace = Number(process.env.SHUTDOWN_GRACE_MS ?? 25_000);
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal}: finishing open requests (up to ${grace / 1000}s), then exiting.`);
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => { server.closeAllConnections(); process.exit(0); }, grace).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
