import type { Model, Tier, Usage } from './types.ts';

// One subscription, one currency. A credit is $0.001 of provider cost, so
// credits map straight to what every request actually costs us.
export const PLANS: Record<Tier, { name: string; priceUsd: number; credits: number }> = {
  free: { name: 'Free', priceUsd: 0, credits: 2_000 },
  pro: { name: 'Pro', priceUsd: 20, credits: 15_000 },
  max: { name: 'Max', priceUsd: 60, credits: 50_000 },
};

export const PERIOD_MS = 30 * 24 * 3600 * 1000;

export function costUsd(m: Model, input: number, output: number, cacheRead = 0, cacheWrite = 0) {
  const prompt = input + cacheRead + cacheWrite;
  const r = m.price.long && prompt > m.price.long.over ? m.price.long : m.price;
  // A long-context tier without its own cache rates scales the standard ones.
  const scale = r.in / m.price.in;
  const read = r.cacheRead ?? (m.price.cacheRead ?? m.price.in) * scale;
  const write = r.cacheWrite ?? (m.price.cacheWrite ?? m.price.in) * scale;
  return (input * r.in + cacheRead * read + cacheWrite * write + output * r.out) / 1_000_000;
}

export const usageCost = (m: Model, u: Usage) => costUsd(m, u.input, u.output, u.cacheRead, u.cacheWrite);

/** What an unverified free account gets: enough to try things, not enough to farm. */
export const UNVERIFIED_CREDITS = 200;
export const allowance = (plan: Tier, verified: boolean) => (plan === 'free' && !verified ? UNVERIFIED_CREDITS : PLANS[plan].credits);

export const credits = (usd: number) => Math.max(1, Math.ceil(usd * 1000));

/** Worst-case cost of a request, checked before it is sent. */
export const maxCredits = (m: Model, inputTokens: number, maxTokens: number) =>
  credits(costUsd(m, inputTokens, maxTokens));
