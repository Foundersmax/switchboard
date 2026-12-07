import type { Model, Msg, Skill } from './types.ts';
import { attachmentTokens } from './documents.ts';

export type Priority = 'best' | 'balanced' | 'fast';

export interface Intent { skill: Skill; needsVision: boolean; tokens: number }
export interface Route { model: Model; intent: Intent; reason: string; ranked: Model[] }

const PATTERNS: [Skill, RegExp][] = [
  ['code', /```|\b(function|class|def|const|import|stack ?trace|exception|bug|refactor|regex|sql|typescript|python|javascript|rust|golang|api|compile|unit test)\b|=>|\{\s*\n/i],
  ['reasoning', /\b(prove|proof|step[- ]by[- ]step|derive|solve|equation|logic|puzzle|probability|calculate|optimi[sz]e|trade-?offs?|why does)\b|\d+\s*[\^*/+-]\s*\d+/i],
  ['research', /\b(latest|current|news|compare .* (vs|versus)|market|sources?|cite|research|today)\b/i],
  ['creative', /\b(story|poem|lyrics|joke|fiction|character|brainstorm|slogan|name ideas|tagline|creative)\b/i],
  ['analysis', /\b(analy[sz]e|summari[sz]e|review|evaluate|critique|extract|report|data|table|csv|spreadsheet)\b/i],
  ['writing', /\b(write|draft|rewrite|email|essay|blog|article|proofread|tone|letter|post)\b/i],
];

export const estimateTokens = (msgs: Msg[]) =>
  msgs.reduce((n, m) => n + Math.ceil(m.content.length / 4) + (m.images?.length ?? 0) * 1500
    + (m.files ?? []).reduce((t, f) => t + attachmentTokens(f), 0), 0);

export interface Fit { messages: Msg[]; dropped: number; imagesHidden: number }

/**
 * Shape a conversation for one model: hide earlier images from a model without
 * vision, then drop the oldest turns until it fits the context window with room
 * for the answer. Returns why not, when even the newest message can't be sent.
 */
export function fit(model: Model, messages: Msg[], reserve: number): Fit | { error: string } {
  const last = messages.at(-1);
  if (last?.images?.length && !model.vision) return { error: `${model.label} can't see images. Pick a model with vision, or use Auto.` };
  let imagesHidden = 0;
  const msgs = model.vision ? messages : messages.map((m) => {
    if (!m.images?.length) return m;
    imagesHidden += m.images.length;
    return { ...m, images: undefined, content: `${m.content}\n\n[${m.images.length === 1 ? 'An image' : `${m.images.length} images`} shared here can't be shown to this model.]` };
  });
  const budget = Math.floor(model.context * 0.9) - reserve;
  const sizes = msgs.map((m) => estimateTokens([m]));
  let total = sizes.reduce((a, b) => a + b, 0);
  let start = 0;
  // Drop whole turns from the front; the thread must still open with a user message.
  while (start < msgs.length - 1 && (total > budget || msgs[start].role !== 'user')) total -= sizes[start++];
  if (total > budget) return { error: `That message is too long for ${model.label}. Shorten it, attach less, or pick a model with a larger context window.` };
  return { messages: msgs.slice(start), dropped: start, imagesHidden };
}

/** Cheap, deterministic intent detection: no extra model call, no latency. */
export function classify(messages: Msg[]): Intent {
  const last = messages.at(-1);
  const text = last?.content ?? '';
  const tokens = estimateTokens(messages);
  // Earlier images can be left out for a model without vision; only new ones need it.
  const needsVision = !!last?.images?.length;
  let skill: Skill = 'writing';
  if (tokens > 150_000) skill = 'long';
  else {
    const hit = PATTERNS.find(([, re]) => re.test(text));
    if (hit) skill = hit[0];
    else if (text.length < 80 && messages.length <= 2) skill = 'quick';
    // A question about an attached document is analysis, whatever its wording.
    if (last?.files?.length && (skill === 'quick' || skill === 'writing')) skill = 'analysis';
  }
  return { skill, needsVision, tokens };
}

const WEIGHTS: Record<Priority, { q: number; s: number; c: number }> = {
  best: { q: 3, s: 0.5, c: 0.3 },
  balanced: { q: 2, s: 1, c: 1 },
  fast: { q: 1, s: 2, c: 2 },
};

/** Score every eligible model for this intent; best first. */
export function rank(models: Model[], intent: Intent, priority: Priority = 'balanced'): Model[] {
  const w = WEIGHTS[priority];
  const maxPrice = Math.max(...models.map((m) => m.price.in + m.price.out), 1);
  const score = (m: Model) => {
    const fit = m.skills.includes(intent.skill) ? 2 : 0;
    // Quick questions don't need a frontier model: lean hard on speed and price.
    const q = intent.skill === 'quick' ? Math.min(m.quality, 3) : m.quality;
    const cheap = 5 * (1 - (m.price.in + m.price.out) / maxPrice);
    return fit * 2 + q * w.q + m.speed * w.s + cheap * w.c;
  };
  return models
    .filter((m) => m.context > intent.tokens * 1.2 && (!intent.needsVision || m.vision))
    .sort((a, b) => score(b) - score(a));
}

const LABEL: Record<Skill, string> = {
  code: 'coding', reasoning: 'reasoning', writing: 'writing', analysis: 'analysis',
  long: 'long context', quick: 'quick answer', creative: 'creative', research: 'research',
};

export function route(models: Model[], messages: Msg[], priority: Priority = 'balanced'): Route | null {
  const intent = classify(messages);
  let ranked = rank(models, intent, priority);
  // Longer than any window: rank as if only the newest turn counted, since the gateway trims the rest.
  if (!ranked.length) ranked = rank(models, { ...intent, tokens: estimateTokens(messages.slice(-1)) }, priority);
  if (!ranked.length) return null;
  const docs = messages.at(-1)?.files?.length;
  const extra = intent.needsVision ? ' with images' : docs ? ' with documents' : '';
  return { model: ranked[0], intent, ranked, reason: `${LABEL[intent.skill]}${extra}, ${priority}` };
}
