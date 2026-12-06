import type { Model, Tier } from './types.ts';

// One subscription, one currency. A credit is $0.001 of provider cost, so
// credits map straight to what every request actually costs us.
export const PLANS: Record<Tier, { name: string; priceUsd: number; credits: number }> = {
  free: { name: 'Free', priceUsd: 0, credits: 2_000 },
  pro: { name: 'Pro', priceUsd: 20, credits: 15_000 },
  max: { name: 'Max', priceUsd: 60, credits: 50_000 },
};

export const PERIOD_MS = 30 * 24 * 3600 * 1000;

export function costUsd(m: Model, input: number, output: number) {
  const rate = m.price.long && input > m.price.long.over ? m.price.long : m.price;
  return (input * rate.in + output * rate.out) / 1_000_000;
}

export const credits = (usd: number) => Math.max(1, Math.ceil(usd * 1000));

/** Worst-case cost of a request, checked before it is sent. */
export const maxCredits = (m: Model, inputTokens: number, maxTokens: number) =>
  credits(costUsd(m, inputTokens, maxTokens));
