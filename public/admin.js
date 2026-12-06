// Operator dashboard: revenue, provider cost, and who costs what.
import { esc } from './md.js';

const $ = (s) => document.querySelector(s);
const n = (x) => Number(x || 0).toLocaleString();
const usd = (x) => `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// Fractions of a cent need more places: Haiku runs about $0.005 a request.
const cents = (x) => (x > 0 && x < 0.01 ? `$${x.toFixed(4)}` : usd(x));
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '–');
// Column names ending in a space are numeric and right-aligned.
const table = (head, rows) => rows.length
  ? `<table><tr>${head.map((h) => `<th class="${h.endsWith(' ') ? 'n' : ''}">${h.trim()}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c, i) => `<td class="${head[i].endsWith(' ') ? 'n' : ''}">${c}</td>`).join('')}</tr>`).join('')}</table>`
  : '<p class="muted">Nothing in the last 30 days.</p>';
const tile = (label, value, sub, tone = '') => `<div class="tile ${tone}"><span class="muted">${label}</span><b>${value}</b>${sub ? `<small class="muted">${sub}</small>` : ''}</div>`;

const res = await fetch('/api/admin/stats');
if (!res.ok) {
  $('#admin').innerHTML = `<h1>Not found</h1><p class="muted">${res.status === 401 ? 'Sign in first.' : 'This page is for Switchboard operators.'}</p>`;
} else {
  const s = await res.json();
  const { users: u, revenue: r } = s;
  $('#admin').innerHTML = `
    <div class="tiles">
      ${tile('Monthly revenue', usd(r.mrr), `${n(u.plans.pro)} Pro · ${n(u.plans.max)} Max`)}
      ${tile('Provider cost, 30 days', usd(r.cost30), `${n(r.requests30)} requests`)}
      ${tile('Margin, 30 days', usd(r.margin30), r.mrr ? `${pct(r.margin30, r.mrr)} of revenue` : 'no paying users yet', r.margin30 < 0 ? 'bad' : 'good')}
      ${tile('Users', n(u.total), `${n(u.new7)} new this week · ${n(u.active30)} active`)}
      ${tile('Verified', pct(u.verified, u.total), `${n(u.verified)} of ${n(u.total)}`)}
    </div>
    <p class="muted note">Revenue counts current plans at list price; cost is what the providers bill for usage, at catalog prices. Deleted accounts take their usage with them.</p>
    <section><h2>Last 14 days</h2>${table(['Day', 'Signups ', 'Requests ', 'Cost '], s.days.map((d) => [d.day, n(d.signups), n(d.requests), usd(d.cost)]))}</section>
    <div class="cols">
      <section><h2>By provider</h2>${table(['Provider', 'Requests ', 'Input tokens ', 'Output tokens ', 'Cost '], s.providers.map((p) => [esc(p.provider), n(p.requests), n(p.input), n(p.output), usd(p.cost)]))}</section>
      <section><h2>By model</h2>${table(['Model', 'Requests ', 'Per request ', 'Cost '], s.models.map((m) => [esc(m.label), n(m.requests), cents(m.perRequest), usd(m.cost)]))}</section>
    </div>
    <section><h2>Costliest users</h2>${table(['User', 'Plan', 'Requests ', 'Cost ', 'Pays ', 'Net '], s.topUsers.map((x) => [
      `${esc(x.email)}${x.verified ? '' : ' <span class="muted">(unverified)</span>'}`, x.plan, n(x.requests), usd(x.cost), usd(x.revenue),
      `<span class="${x.revenue - x.cost < 0 ? 'neg' : ''}">${usd(x.revenue - x.cost)}</span>`]))}</section>
    <p class="muted note">Updated ${new Date(s.generated).toLocaleString()}.</p>`;
}
