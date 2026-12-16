import type { DB } from './db.ts';
import type { Registry } from './providers/index.ts';
import type { Model } from './types.ts';
import { usageCost } from './billing.ts';

// Chat titles. A tidy one straight away from the first message, then, once the
// first answer is in, a short one written by the cheapest live model. The
// second costs the user nothing; it is logged at zero credits so the admin view
// still counts what it cost us.

/** A readable title from the first message alone: first line or sentence, markup and links stripped. */
export function quickTitle(text: string, fallback = 'New chat'): string {
  const line = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[`*_#>|~[\]]+/g, ' ')
    .split(/\n|(?<=[.?!])\s/).map((s) => s.trim()).find((s) => /\w/.test(s)) ?? '';
  const clean = line.replace(/\s+/g, ' ').replace(/[.:;,]+$/, '').trim();
  if (!clean) return fallback;
  const short = clean.length <= 60 ? clean : clean.slice(0, 60).replace(/\s+\S*$/, '') + '…';
  return short[0].toUpperCase() + short.slice(1);
}

/** Tidies what a model returned: one line, no quotes, labels or trailing dot. Null if it isn't usable. */
export function cleanTitle(raw: string): string | null {
  const t = raw.split('\n').map((s) => s.trim()).find(Boolean)?.replace(/^(title|chat title)\s*:\s*/i, '').replace(/^["'“‘*]+|["'”’*.]+$/g, '').replace(/\s+/g, ' ').trim() ?? '';
  if (t.length < 2 || t.length > 60 || t.split(' ').length > 8) return null;
  return t[0].toUpperCase() + t.slice(1);
}

export const TITLE_PROMPT = 'Write a title for this chat in 3 to 6 words, in the language of the user\'s message. Plain words: no quotes, no trailing punctuation, no emoji. Reply with the title only.';

/** Asks the cheapest live model for a title. Null when no provider has a key, or on any failure. */
export async function smartTitle(db: DB, registry: Registry, catalog: Model[], userId: number, question: string, answer: string): Promise<string | null> {
  const model = catalog.filter((m) => registry.live(m.provider) && registry.get(m.provider)).sort((a, b) => a.price.in + a.price.out - (b.price.in + b.price.out))[0];
  if (!model) return null;
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 10_000);
  try {
    let text = ''; let usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const req = { model, system: TITLE_PROMPT, maxTokens: 24, signal: ac.signal,
      messages: [{ role: 'user' as const, content: `${question.slice(0, 2000)}\n\n---\nFirst answer, for context:\n${answer.slice(0, 1000)}` }] };
    for await (const ev of registry.get(model.provider)!.stream(req)) {
      if (ev.type === 'text') text += ev.text; else usage = { ...usage, ...ev };
    }
    db.prepare("INSERT INTO usage (user_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, credits, created, purpose) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'title')")
      .run(userId, model.id, model.provider, usage.input, usage.output, usage.cacheRead ?? 0, usage.cacheWrite ?? 0, usageCost(model, usage), Date.now());
    return cleanTitle(text);
  } catch { return null; } finally { clearTimeout(timer); }
}
