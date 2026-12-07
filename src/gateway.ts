// The gateway turns "answer this with model X (or auto)" into a metered,
// failover-protected stream, the same way for every provider.

import type { DB } from './db.ts';
import type { User } from './auth.ts';
import type { Registry } from './providers/index.ts';
import type { Model, Msg, Tier, Usage } from './types.ts';
import { ProviderError } from './types.ts';
import { tierAllows } from './catalog.ts';
import { classify, estimateTokens, fit, rank, route, type Priority } from './router.ts';
import { usageCost, credits, maxCredits } from './billing.ts';

export interface Ctx {
  db: DB; catalog: Model[]; registry: Registry; system?: string; maxTokens?: number;
  /** Give up on a provider that sends nothing for this long (ms): first event, then between events. */
  timeouts?: { first: number; idle: number };
}

export interface Turn { user: User; model: string; priority?: Priority; messages: Msg[]; system?: string; signal?: AbortSignal }

export type GatewayEvent =
  | { type: 'route'; model: string; label: string; provider: string; auto: boolean; reason: string }
  | { type: 'failover'; from: string; to: string; error: string }
  | { type: 'fit'; label: string; dropped: number; imagesHidden: number }
  | { type: 'text'; text: string }
  | ({ type: 'done'; model: string; text: string; credits: number; balance: number; cutOff?: string } & Required<Usage>)
  | { type: 'error'; code: 'upgrade' | 'credits' | 'unavailable' | 'provider'; message: string; plan?: Tier; suggest?: { model: string; label: string } };

const MAX_ATTEMPTS = 3;
const MIN_OUTPUT = 256;
const TIMEOUTS = { first: 90_000, idle: 60_000 };

/** Iterate a provider stream, aborting it if it stalls so the gateway can fail over. */
async function* watched<T>(open: (signal: AbortSignal) => AsyncIterable<T>, outer: AbortSignal | undefined, t: { first: number; idle: number }): AsyncGenerator<T> {
  const ac = new AbortController();
  const stop = () => ac.abort();
  if (outer?.aborted) stop(); else outer?.addEventListener('abort', stop, { once: true });
  const it = open(ac.signal)[Symbol.asyncIterator]();
  let wait = t.first;
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, fail) => {
        timer = setTimeout(() => { stop(); fail(new ProviderError(`timed out after ${Math.round(wait / 1000)}s without a response`)); }, wait);
      });
      let r: IteratorResult<T>;
      try { r = await Promise.race([it.next(), stalled]); } finally { clearTimeout(timer); }
      if (r.done) return;
      yield r.value;
      wait = t.idle;
    }
  } finally {
    outer?.removeEventListener('abort', stop);
    stop();
  }
}

/** Models this user can call right now: allowed by plan and backed by a provider. */
export const available = (ctx: Ctx, user: User) =>
  ctx.catalog.filter((m) => tierAllows(user.plan, m) && ctx.registry.get(m.provider));

/** First choice plus up to two comparable backups on other models. */
function candidates(ctx: Ctx, turn: Turn): { list: Model[]; reason: string; auto: boolean } | GatewayEvent {
  const pool = available(ctx, turn.user);
  if (turn.model === 'auto') {
    const r = route(pool, turn.messages, turn.priority);
    if (!r) return { type: 'error', code: 'unavailable', message: 'No model available for this request.' };
    return { list: r.ranked.slice(0, MAX_ATTEMPTS), reason: r.reason, auto: true };
  }
  const chosen = ctx.catalog.find((m) => m.id === turn.model);
  if (!chosen || !ctx.registry.get(chosen.provider)) return { type: 'error', code: 'unavailable', message: `Unknown model ${turn.model}.` };
  if (!tierAllows(turn.user.plan, chosen)) return { type: 'error', code: 'upgrade', plan: chosen.tier, message: `${chosen.label} needs the ${chosen.tier} plan.` };
  const backups = rank(pool, classify(turn.messages), turn.priority)
    .filter((m) => m.id !== chosen.id && m.quality >= chosen.quality - 1);
  return { list: [chosen, ...backups].slice(0, MAX_ATTEMPTS), reason: 'your pick', auto: false };
}

export async function* run(ctx: Ctx, turn: Turn): AsyncGenerator<GatewayEvent> {
  const plan = candidates(ctx, turn);
  if ('type' in plan) return yield plan;

  const balance = () => (ctx.db.prepare('SELECT credits FROM users WHERE id = ?').get(turn.user.id) as any).credits as number;

  let why = plan.reason;
  for (let i = 0; i < plan.list.length; i++) {
    const model = plan.list[i];
    const shaped = fit(model, turn.messages, ctx.maxTokens ?? 8192);
    if ('error' in shaped) {
      if (i < plan.list.length - 1) { why = turn.messages.at(-1)?.images?.length && !model.vision ? `${model.label} can't see images` : `too long for ${model.label}`; continue; }
      return yield { type: 'error', code: 'provider', message: shaped.error };
    }
    const messages = shaped.messages;
    const inputTokens = estimateTokens(messages);
    // Shrink the output cap to what the balance can pay for, never below a useful minimum.
    let maxTokens = ctx.maxTokens ?? 8192;
    while (maxTokens > MIN_OUTPUT && maxCredits(model, inputTokens, maxTokens) > balance()) maxTokens = Math.floor(maxTokens / 2);
    if (maxCredits(model, inputTokens, maxTokens) > balance()) {
      if (i < plan.list.length - 1) { why = `${model.label} exceeds your balance`; continue; } // a cheaper backup may fit
      // Backups stay close in quality, so a cheaper model further down may still fit: offer the cheapest.
      const fit = available(ctx, turn.user)
        .filter((m) => maxCredits(m, inputTokens, MIN_OUTPUT) <= balance())
        .sort((a, b) => a.price.in + a.price.out - (b.price.in + b.price.out))[0];
      return yield { type: 'error', code: 'credits', message: 'Not enough credits left this period. Upgrade or wait for your monthly reset.',
        suggest: fit && { model: fit.id, label: fit.label } };
    }

    yield { type: 'route', model: model.id, label: model.label, provider: model.provider, auto: plan.auto, reason: why };
    if (shaped.dropped || shaped.imagesHidden) yield { type: 'fit', label: model.label, dropped: shaped.dropped, imagesHidden: shaped.imagesHidden };
    let text = '';
    let cutOff: string | undefined;
    let usage: Usage = { input: 0, output: 0 };
    try {
      const provider = ctx.registry.get(model.provider)!;
      const events = watched((signal) => provider.stream({ model, system: turn.system ?? ctx.system, messages, maxTokens, signal }), turn.signal, ctx.timeouts ?? TIMEOUTS);
      for await (const ev of events) {
        if (ev.type === 'text') { text += ev.text; yield ev; }
        else { const { type: _t, ...u } = ev; usage = u; }
      }
    } catch (e) {
      const err = e instanceof ProviderError ? e : new ProviderError(String((e as Error)?.message ?? e));
      const next = plan.list[i + 1];
      // Fail over only if nothing reached the user yet; otherwise bill what streamed and stop.
      if (!text && err.retryable && next && !turn.signal?.aborted) {
        yield { type: 'failover', from: model.label, to: next.label, error: err.message };
        why = `failover from ${model.label}`;
        continue;
      }
      if (!text) return yield { type: 'error', code: 'provider', message: `${model.label} failed: ${err.message}` };
      if (!turn.signal?.aborted) cutOff = `${model.label} stopped partway: ${err.message}`;
    }
    if (!usage.input && !usage.output && !usage.cacheRead) usage = { input: inputTokens, output: Math.ceil(text.length / 4) };
    const u = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0 };
    const usd = usageCost(model, u);
    const spent = credits(usd);
    ctx.db.prepare('UPDATE users SET credits = MAX(0, credits - ?) WHERE id = ?').run(spent, turn.user.id);
    ctx.db.prepare('INSERT INTO usage (user_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, credits, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(turn.user.id, model.id, model.provider, u.input, u.output, u.cacheRead, u.cacheWrite, usd, spent, Date.now());
    return yield { type: 'done', model: model.id, text, ...u, credits: spent, balance: balance(), ...(cutOff && { cutOff }) };
  }
  yield { type: 'error', code: 'unavailable', message: 'Every candidate model was unavailable.' };
}
