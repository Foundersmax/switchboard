// Operator numbers: revenue against what the providers actually charge us.
import type { DB } from './db.ts';
import type { Model } from './types.ts';
import { PLANS } from './billing.ts';

const DAY = 86_400_000;

export const isAdmin = (email: string, adminEmails: string | undefined) =>
  !!adminEmails && adminEmails.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean).includes(email.toLowerCase());

export function adminStats(db: DB, catalog: Model[], now = Date.now()) {
  const since = now - 30 * DAY;
  const one = (sql: string, ...p: any[]) => db.prepare(sql).get(...p) as any;
  const all = (sql: string, ...p: any[]) => db.prepare(sql).all(...p) as any[];
  const label = (id: string) => catalog.find((m) => m.id === id)?.label ?? id;

  const plans = Object.fromEntries(Object.keys(PLANS).map((p) => [p, 0])) as Record<string, number>;
  for (const r of all('SELECT plan, COUNT(*) AS n FROM users GROUP BY plan')) plans[r.plan] = r.n;
  const mrr = Object.entries(plans).reduce((s, [p, n]) => s + (PLANS[p as keyof typeof PLANS]?.priceUsd ?? 0) * n, 0);
  const users = one('SELECT COUNT(*) AS total, COALESCE(SUM(verified), 0) AS verified, COALESCE(SUM(created >= ?), 0) AS new7, COALESCE(SUM(created >= ?), 0) AS new30 FROM users', now - 7 * DAY, since);
  const spend = one('SELECT COUNT(*) AS requests, COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(SUM(credits), 0) AS credits, COUNT(DISTINCT user_id) AS active FROM usage WHERE created >= ?', since);

  return {
    generated: now,
    users: { ...users, active30: spend.active, plans },
    revenue: { mrr, cost30: spend.cost, margin30: mrr - spend.cost, requests30: spend.requests, credits30: spend.credits },
    providers: all(`SELECT provider, COUNT(*) AS requests, SUM(input_tokens + cache_read_tokens + cache_write_tokens) AS input, SUM(output_tokens) AS output, SUM(cost_usd) AS cost
      FROM usage WHERE created >= ? GROUP BY provider ORDER BY cost DESC`, since),
    models: all('SELECT model, provider, COUNT(*) AS requests, SUM(cost_usd) AS cost FROM usage WHERE created >= ? GROUP BY model ORDER BY cost DESC', since)
      .map((m) => ({ ...m, label: label(m.model), perRequest: m.cost / m.requests })),
    // Who costs the most, set against what their plan pays. Free users always show as a loss.
    topUsers: all(`SELECT u.email, u.plan, u.verified, COUNT(*) AS requests, SUM(g.cost_usd) AS cost
      FROM usage g JOIN users u ON u.id = g.user_id WHERE g.created >= ? GROUP BY u.id ORDER BY cost DESC LIMIT 20`, since)
      .map((u) => ({ ...u, verified: !!u.verified, revenue: PLANS[u.plan as keyof typeof PLANS]?.priceUsd ?? 0 })),
    days: Array.from({ length: 14 }, (_, i) => {
      const start = new Date(now - (13 - i) * DAY); start.setUTCHours(0, 0, 0, 0);
      const a = start.getTime(), b = a + DAY;
      const u = one('SELECT COUNT(*) AS n FROM users WHERE created >= ? AND created < ?', a, b);
      const g = one('SELECT COUNT(*) AS requests, COALESCE(SUM(cost_usd), 0) AS cost FROM usage WHERE created >= ? AND created < ?', a, b);
      return { day: start.toISOString().slice(0, 10), signups: u.n, requests: g.requests, cost: g.cost };
    }),
  };
}
