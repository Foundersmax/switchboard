// Switchboard client: no framework, no build step.

import { esc, md } from './md.js';

const $ = (s, el = document) => el.querySelector(s);
const PROVIDERS = {
  anthropic: { name: 'Anthropic', color: '#d97757' }, openai: { name: 'OpenAI', color: '#10a37f' },
  google: { name: 'Google', color: '#4285f4' }, xai: { name: 'xAI', color: '#e8e8e8' },
  deepseek: { name: 'DeepSeek', color: '#4d6bfe' }, mistral: { name: 'Mistral', color: '#fa520f' },
};
const SKILL_LABEL = { code: 'Code', reasoning: 'Reasoning', writing: 'Writing', analysis: 'Analysis', long: 'Long context', quick: 'Fast answers', creative: 'Creative', research: 'Research' };

const state = {
  me: null, models: [], plans: {}, conversations: [], conversationId: null,
  model: localStorage.sbModel || 'auto', priority: localStorage.sbPriority || 'balanced',
  images: [], docs: [], streaming: null, view: 'chat', compare: (() => { try { return JSON.parse(localStorage.sbCompare || '[]'); } catch { return []; } })(),
};

// --- API ----------------------------------------------------------------------

/** fetch, with a readable error when the network is down and a way back to sign-in when the session ends. */
async function request(path, init) {
  let res;
  try { res = await fetch(path, init); }
  catch (e) {
    if (e.name === 'AbortError') throw e;
    throw Object.assign(new Error(navigator.onLine ? "Can't reach Switchboard. Check your connection and try again." : "You're offline. Reconnect and try again."), { network: true });
  }
  if (res.status === 401 && state.me && !path.startsWith('/api/auth/')) { sessionStorage.sbExpired = '1'; location.reload(); }
  return res;
}

async function api(path, body, method) {
  const res = await request(path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status });
  return data;
}

/** POST and read a server-sent event stream. */
async function stream(path, body, onEvent, signal) {
  const res = await request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw Object.assign(new Error(d.error || res.statusText), { status: res.status }); }
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!line.startsWith('data: ')) continue; // heartbeats and comments
      let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
      onEvent(ev);
    }
  }
}

// --- Helpers -----------------------------------------------------------------

// While a model thinks: a wireframe sphere that turns and breathes, drawn in the text colour,
// with sparks of light running along its links from node to node, like calls being put
// through a switchboard; a node glows for a moment as a spark arrives.
// The same mesh, larger and denser, is the hero on the sign-in and empty screens; it leans toward the cursor.
const THINKING = '<span class="thinking"><canvas class="orb wave" aria-hidden="true"></canvas><span class="think-text">Thinking</span></span>';
const orb = (() => {
  const meshes = {};
  function mesh(N) {
    if (meshes[N]) return meshes[N];
    const pts = []; const links = [];
    for (let i = 0; i < N; i++) { // evenly spread points (Fibonacci sphere)
      const y = 1 - (2 * (i + 0.5)) / N; const r = Math.sqrt(1 - y * y); const a = i * Math.PI * (3 - Math.sqrt(5));
      pts.push([Math.cos(a) * r, y, Math.sin(a) * r]);
    }
    const d2 = (p, q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
    pts.forEach((p, i) => pts.map((q, j) => [j, d2(p, q)]).filter(([j]) => j > i).sort((x, y) => x[1] - y[1]).slice(0, 3).forEach(([j]) => links.push([i, j])));
    const near = pts.map(() => []); // which links touch each node, so a spark can hop on
    links.forEach(([i, j], n) => { near[i].push(n); near[j].push(n); });
    return (meshes[N] = { pts, links, near });
  }
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const tilt = { x: 0, y: 0, tx: 0, ty: 0 };
  addEventListener('pointermove', (e) => { tilt.tx = (e.clientX / innerWidth - 0.5) * 1.2; tilt.ty = (e.clientY / innerHeight - 0.5) * 1.2; }, { passive: true });
  let running = false;
  // While a model thinks: a few soft lines rippling together, a pink one leading, like a signal on a scope.
  function wave(c, now, ink, signal) {
    const W = c.clientWidth; const H = c.clientHeight; const dpr = devicePixelRatio || 1;
    if (c.width !== Math.round(W * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    c.seed ??= Math.random() * 100; // each wave keeps its own rhythm, so Compare lanes don't move in lockstep
    const t = now / 1000 + c.seed; const mid = H / 2; const A = H * 0.44 * (0.7 + 0.3 * Math.sin(t * 1.7)); // the swell rises and falls
    const lines = [[1.6, 2.6, 0, 0.22], [2.1, -1.9, 1.3, 0.3], [1.2, 3.4, 2.6, 0.18], [1.8, 2.2, 0.7, 1]]; // [cycles, speed, phase, alpha]; last one leads
    g.lineCap = 'round'; g.lineJoin = 'round';
    lines.forEach(([f, v, ph, a], n) => {
      const lead = n === lines.length - 1;
      g.strokeStyle = lead ? signal : ink; g.globalAlpha = a; g.lineWidth = lead ? 1.6 : 1;
      g.beginPath();
      for (let x = 0; x <= W; x += 1.5) {
        const u = x / W; const env = Math.sin(Math.PI * u) ** 1.6; // pinned flat at both ends
        const y = mid + A * env * (Math.sin(2 * Math.PI * f * u - t * v + ph) * 0.8 + Math.sin(2 * Math.PI * f * 2.3 * u + t * v * 0.7 + ph) * 0.2);
        x ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.stroke();
    });
    g.globalAlpha = 1;
    c.t0 ??= now;
    const secs = Math.floor((now - c.t0) / 1000);
    if (secs >= 2 && c.nextElementSibling) c.nextElementSibling.textContent = `Thinking · ${secs}s`;
  }
  function draw(c, now, ink, signal) {
    if (c.classList.contains('wave')) return wave(c, now, ink, signal);
    const size = c.clientWidth; const dpr = devicePixelRatio || 1;
    if (c.width !== Math.round(size * dpr)) c.width = c.height = Math.round(size * dpr);
    const hero = c.classList.contains('hero');
    const { pts, links, near } = mesh(hero ? 260 : 80);
    const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, size, size);
    const t = now / 1000 * (hero ? 0.35 : 1); const h = size / 2; const R = size * (hero ? 0.4 : 0.36);
    const A = t * 0.9 + (hero ? tilt.x : 0); const B = t * 0.55 + 0.6 + (hero ? tilt.y : 0);
    const ca = Math.cos(A); const sa = Math.sin(A); const cb = Math.cos(B); const sb = Math.sin(B);
    const P = pts.map(([x, y, z], i) => {
      const k = 1 + (hero ? 0.07 : 0.13) * Math.sin(t * 2.4 + i * 1.7) * Math.sin(t * 0.8 + y * 3); // the mesh breathes unevenly
      x *= k; y *= k; z *= k;
      const X = x * ca + z * sa; const Z1 = -x * sa + z * ca;
      const Y = y * cb - Z1 * sb; const Z = y * sb + Z1 * cb;
      return [h + X * R, h + Y * R, Math.max(-1, Math.min(1, Z))];
    });
    g.strokeStyle = g.fillStyle = ink; g.lineWidth = hero ? 0.5 : 0.6;
    for (const [i, j] of links) {
      g.globalAlpha = 0.04 + 0.4 * (((P[i][2] + P[j][2]) / 2 + 1) / 2) ** 2;
      g.beginPath(); g.moveTo(P[i][0], P[i][1]); g.lineTo(P[j][0], P[j][1]); g.stroke();
    }
    for (const [x, y, z] of P) { g.globalAlpha = 0.1 + 0.6 * (z + 1) / 2; g.beginPath(); g.arc(x, y, 0.4 + (hero ? 0.8 : 0.7) * (z + 1) / 2, 0, 7); g.fill(); }

    // Sparks: each runs along one link, then hops to a neighbouring link at the far node.
    const hop = hero ? 900 : 380; const want = hero ? 16 : 5;
    c.sparks ??= []; c.lit ??= new Map();
    while (c.sparks.length < want) { const l = (Math.random() * links.length) | 0; c.sparks.push({ l, from: links[l][0], t0: now - Math.random() * hop }); }
    g.strokeStyle = g.fillStyle = signal;
    for (const s of c.sparks) {
      let k = (now - s.t0) / hop;
      while (k >= 1) { // arrived: light the node and go on along another link
        const [a, b] = links[s.l]; const at = s.from === a ? b : a;
        c.lit.set(at, s.t0 + hop);
        const next = near[at].filter((n) => n !== s.l); s.l = next[(Math.random() * next.length) | 0] ?? s.l; s.from = at; s.t0 += hop; k -= 1;
      }
      const [a, b] = links[s.l]; const p = P[s.from]; const q = P[s.from === a ? b : a];
      const ease = k * k * (3 - 2 * k); const tail = Math.max(0, ease - 0.35);
      const x = p[0] + (q[0] - p[0]) * ease; const y = p[1] + (q[1] - p[1]) * ease; const z = (p[2] + (q[2] - p[2]) * ease + 1) / 2;
      g.globalAlpha = 0.25 + 0.75 * z ** 1.5; g.lineWidth = hero ? 1.2 : 1;
      g.beginPath(); g.moveTo(p[0] + (q[0] - p[0]) * tail, p[1] + (q[1] - p[1]) * tail); g.lineTo(x, y); g.stroke(); // a short comet tail
      g.shadowColor = signal; g.shadowBlur = hero ? 12 : 6;
      g.beginPath(); g.arc(x, y, (hero ? 2 : 1.4) * (0.6 + 0.4 * z), 0, 7); g.fill();
      g.shadowBlur = 0;
    }
    // Nodes a spark just reached glow and fade.
    for (const [i, at] of c.lit) {
      const age = (now - at) / 700;
      if (age > 1 || age < 0) { if (age > 1) c.lit.delete(i); continue; }
      const [x, y, z] = P[i]; const glow = (1 - age) ** 2 * (0.3 + 0.7 * (z + 1) / 2);
      g.globalAlpha = glow * 0.35; g.beginPath(); g.arc(x, y, (hero ? 7 : 4) * (0.5 + age), 0, 7); g.fill();
      g.globalAlpha = glow; g.beginPath(); g.arc(x, y, hero ? 2 : 1.5, 0, 7); g.fill();
    }
    g.globalAlpha = 1;
    if (hero) return;
    // After a couple of seconds, say how long it has been thinking.
    c.t0 ??= now;
    const secs = Math.floor((now - c.t0) / 1000);
    if (secs >= 2 && c.nextElementSibling) c.nextElementSibling.textContent = `Thinking · ${secs}s`;
  }
  function frame(now) {
    const list = [...document.querySelectorAll('canvas.orb')].filter((c) => c.clientWidth && c.offsetParent);
    if (!list.length) { running = false; return; }
    tilt.x += (tilt.tx - tilt.x) * 0.04; tilt.y += (tilt.ty - tilt.y) * 0.04;
    const css = getComputedStyle(document.body); const ink = css.color; const signal = css.getPropertyValue('--signal').trim() || ink;
    for (const c of list) draw(c, now, ink, signal);
    if (still.matches) { running = false; return; }
    requestAnimationFrame(frame);
  }
  return () => { if (!running) { running = true; requestAnimationFrame(frame); } };
})();

// Starter cards light up where the pointer is.
addEventListener('pointermove', (e) => {
  const t = e.target.closest?.('.starters button');
  if (!t) return;
  const r = t.getBoundingClientRect();
  t.style.setProperty('--mx', `${e.clientX - r.left}px`); t.style.setProperty('--my', `${e.clientY - r.top}px`);
}, { passive: true });

const modelById = (id) => state.models.find((m) => m.id === id);
const color = (provider) => PROVIDERS[provider]?.color ?? '#888';
const fmt = (n) => Number(n || 0).toLocaleString();
const plural = (n, word) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3200);
}
function el(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }
const pips = (n) => `<span class="pips">${[1, 2, 3, 4, 5].map((i) => `<i class="${i <= n ? 'f' : ''}"></i>`).join('')}</span>`;

// --- Auth ----------------------------------------------------------------------

// Modes: signup, login, forgot (ask for a link), reset (set a new password from the link).
const resetToken = new URLSearchParams(location.search).get('reset');
let mode = resetToken ? 'reset' : 'signup';
function setMode(m) {
  mode = m;
  const f = $('#auth-form');
  f.email.hidden = f.email.disabled = m === 'reset';
  f.password.hidden = f.password.disabled = m === 'forgot';
  f.password.placeholder = m === 'reset' ? 'New password (8+ characters)' : 'Password (8+ characters)';
  f.password.autocomplete = m === 'login' ? 'current-password' : 'new-password';
  $('#auth-submit').textContent = { signup: 'Create account', login: 'Sign in', forgot: 'Email me a reset link', reset: 'Set new password' }[m];
  $('#auth-toggle').textContent = m === 'signup' ? 'Already have an account? Sign in' : m === 'login' ? 'New here? Create an account' : 'Back to sign in';
  $('#auth-forgot').hidden = m !== 'login';
  $('#auth-error').textContent = ''; $('#auth-error').classList.remove('ok');
}
$('#auth-toggle').onclick = () => {
  if (mode === 'reset') history.replaceState(null, '', '/');
  setMode(mode === 'signup' ? 'login' : mode === 'login' ? 'signup' : 'login');
};
$('#auth-forgot').onclick = () => setMode('forgot');
$('#auth-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target); $('#auth-submit').disabled = true;
  const msg = $('#auth-error'); msg.classList.remove('ok');
  try {
    if (mode === 'forgot') {
      await api('/api/auth/forgot', { email: f.get('email') });
      msg.textContent = 'If that email has an account, a reset link is on its way. It works for one hour.'; msg.classList.add('ok');
      return;
    }
    if (mode === 'reset') {
      state.me = await api('/api/auth/reset', { token: resetToken, password: f.get('password') });
      history.replaceState(null, '', '/'); toast('Password changed. You are signed in.');
    } else state.me = await api(mode === 'signup' ? '/api/auth/signup' : '/api/auth/login', { email: f.get('email'), password: f.get('password') });
    await boot();
  } catch (err) { msg.textContent = err.message; }
  finally { $('#auth-submit').disabled = false; }
};
setMode(mode);
$('#logout').onclick = async () => { await api('/api/auth/logout', {}); location.reload(); };

// --- Account + sidebar ----------------------------------------------------------

function renderAccount() {
  const { me, plans } = state;
  $('#plan-name').textContent = `${plans[me.plan]?.name ?? me.plan} plan`;
  $('#credit-text').textContent = plural(me.credits, 'credit');
  $('#credit-bar').style.width = `${Math.min(100, (me.credits / me.allowance) * 100)}%`;
  $('#email').textContent = me.email;
  $('#verify-banner').hidden = me.verified !== false || me.plan !== 'free';
  const low = me.credits < me.allowance * 0.15;
  $('#open-usage').classList.toggle('low', low);
  const next = nextPlan(me.plan);
  $('#low-banner').hidden = !low || !$('#verify-banner').hidden;
  $('#low-text').textContent = me.credits < 1 ? 'Out of credits until your reset.' : `Running low: ${plural(me.credits, 'credit')} left.`;
  $('#low-upgrade').hidden = !next;
  if (next) $('#low-upgrade').textContent = `Upgrade to ${state.plans[next]?.name ?? next}`;
  $('#open-admin').hidden = !me.admin;
}
$('#low-upgrade').onclick = () => { const next = nextPlan(state.me.plan); if (next) checkout(next); };
$('#resend-verify').onclick = async (e) => {
  e.target.disabled = true;
  try { await api('/api/me/verify-email', {}); toast(`Sent. Check ${state.me.email}.`); }
  catch (err) { toast(err.message); }
  finally { setTimeout(() => (e.target.disabled = false), 30_000); }
};

// Opening the emailed link verifies, signed in or not, then carries on as normal.
async function verifyFromLink() {
  const token = new URLSearchParams(location.search).get('verify');
  if (!token) return;
  history.replaceState(null, '', '/');
  try {
    const r = await api('/api/auth/verify', { token });
    if (state.me) { state.me.verified = true; state.me.credits = r.credits; state.me.allowance = r.allowance; renderAccount(); }
    toast(`Email verified. You now have ${plural(r.credits, 'credit')}.`);
  } catch (err) { toast(err.message); }
}

// Per-chat options in the sidebar.
function chatMenu(row, c) {
  document.querySelector('.menu-pop')?.remove();
  const pop = el('<div class="menu-pop down"></div>');
  const item = (label, fn, danger) => { const b = el(`<button class="${danger ? 'danger' : ''}"></button>`); b.textContent = label; b.onclick = (e) => { e.stopPropagation(); pop.remove(); fn(); }; pop.append(b); };
  item('Rename', () => renameChat(row, c));
  item('Move to project…', () => openMove(c));
  if (!c.archived) item(c.pinned ? 'Unpin' : 'Pin to top', async () => { await api(`/api/conversations/${c.id}`, { pinned: !c.pinned }, 'PATCH'); loadConversations(); });
  item(c.archived ? 'Unarchive' : 'Archive', () => archiveChat(c, !c.archived));
  item('Export as Markdown', () => { const a = Object.assign(document.createElement('a'), { href: `/api/conversations/${c.id}/markdown`, download: '' }); a.click(); });
  item('Delete', async () => {
    if (!confirm(`Delete "${c.title}"? This can't be undone.`)) return;
    await api(`/api/conversations/${c.id}`, null, 'DELETE');
    if (state.conversationId === c.id) newChat();
    loadConversations();
  }, true);
  row.append(pop);
  menuKeys(pop, row.querySelector('.more'));
}

async function archiveChat(c, archived) {
  try { await api(`/api/conversations/${c.id}`, { archived }, 'PATCH'); } catch (e) { return toast(e.message); }
  if (state.conversationId === c.id) state.openArchived = archived;
  if (archived && state.conversationId === c.id && !state.showArchived) newChat();
  toast(archived ? `Archived “${c.title}”. It's under Archived at the bottom of the list.` : `“${c.title}” is back in your chats.`);
  loadConversations();
}

function showArchived(on) {
  state.showArchived = on; $('#search').value = '';
  if (on && state.project) setProject(null);
  loadConversations();
}

function renameChat(row, c) {
  const span = row.querySelector('.conv-text');
  const input = Object.assign(document.createElement('input'), { className: 'rename', value: c.title, maxLength: 120 });
  span.replaceWith(input); input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const title = input.value.trim();
    if (save && title && title !== c.title) {
      try { await api(`/api/conversations/${c.id}`, { title }, 'PATCH'); } catch (e) { toast(e.message); }
    }
    loadConversations();
  };
  input.onclick = (e) => e.stopPropagation();
  input.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); };
  input.onblur = () => finish(true);
}

/** Text with each case-insensitive match of q wrapped in <mark>, safely escaped. */
function highlight(text, q) {
  if (!q) return esc(text);
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  let out = '', last = 0;
  for (const m of text.matchAll(re)) { out += esc(text.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`; last = m.index + m[0].length; }
  return out + esc(text.slice(last));
}

async function loadConversations() {
  syncShareButton();
  const q = $('#search').value.trim();
  const archiveView = state.showArchived && !q;
  const [all, archived] = await Promise.all([
    api('/api/conversations' + (q ? `?q=${encodeURIComponent(q)}` : archiveView ? '?archived=1' : state.project ? `?project=${state.project}` : '')),
    q || archiveView || state.project ? null : api('/api/conversations?archived=1'), loadProjects()]);
  if (q !== $('#search').value.trim()) return; // a newer search is on its way
  if (archiveView) return renderArchived(all);
  const project = currentProject();
  // In a project: just its chats. Otherwise: projects, then chats outside them (pinned ones always show).
  const list = q ? all : project ? all.filter((c) => c.projectId === project.id) : all.filter((c) => !c.projectId || c.pinned);
  state.conversations = all;
  const nav = $('#conversations'); nav.innerHTML = '';
  if (!q) renderProjectsNav(nav, project, list);
  const pinned = q ? [] : list.filter((c) => c.pinned);
  if (q) nav.append(el(`<div class="label">${list.length ? `${fmt(list.length)} ${list.length === 1 ? 'match' : 'matches'}` : 'No chats match'}</div>`));
  else if (pinned.length) nav.append(el('<div class="label">Pinned</div>'));
  for (const c of list) {
    if (!q && pinned.length && c === list.find((x) => !x.pinned)) nav.append(el('<div class="label">Recent</div>'));
    else if (!q && !pinned.length && c === list[0]) nav.append(el(`<div class="label">${project ? 'Chats' : 'Recent'}</div>`));
    const row = el(`<div class="conv ${c.id === state.conversationId ? 'on' : ''}"><button class="conv-text"${c.id === state.conversationId ? ' aria-current="page"' : ''}><span>${c.pinned && q ? '📌 ' : ''}${highlight(c.title, q)}${c.archived ? ' <em class="tag">Archived</em>' : ''}</span>${c.snippet ? `<small>${highlight(c.snippet, q)}</small>` : ''}</button><button class="more" title="More" aria-label="Options for ${esc(c.title)}" aria-haspopup="menu">⋯</button></div>`);
    row.onclick = () => openConversation(c.id);
    row.querySelector('.more').onclick = (e) => { e.stopPropagation(); chatMenu(row, c); };
    nav.append(row);
  }
  if (archived?.length) {
    const link = el(`<button class="archived-link"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICON.archive}</svg>Archived<span class="count">${fmt(archived.length)}</span></button>`);
    link.onclick = () => showArchived(true); nav.append(link);
  }
}

// The archive: chats taken out of the list, newest archived first.
function renderArchived(list) {
  state.conversations = list;
  const nav = $('#conversations'); nav.innerHTML = '';
  const back = el('<button class="proj-back"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" style="width:14px;height:14px"><path d="M15 18l-6-6 6-6"/></svg>All chats</button>');
  back.onclick = () => showArchived(false); nav.append(back);
  nav.append(el('<div class="proj-head"><b>Archived</b></div>'));
  if (!list.length) nav.append(el('<p class="side-empty">Nothing archived. Archive a chat from its ⋯ menu to tidy it away without deleting it.</p>'));
  for (const c of list) {
    const row = el(`<div class="conv ${c.id === state.conversationId ? 'on' : ''}"><button class="conv-text"${c.id === state.conversationId ? ' aria-current="page"' : ''}><span>${esc(c.title)}</span></button><button class="more" title="More" aria-label="Options for ${esc(c.title)}" aria-haspopup="menu">⋯</button></div>`);
    row.onclick = () => openConversation(c.id);
    row.querySelector('.more').onclick = (e) => { e.stopPropagation(); chatMenu(row, c); };
    nav.append(row);
  }
}

function newChat() {
  if (!leaveTemporary()) return;
  stopStreaming(); stopSpeaking(); stopDictation();
  state.conversationId = null; state.showArchived = false; renderEmptyTitle();
  $('#messages').innerHTML = ''; $('#empty').hidden = false; orb();
  setView('chat'); loadConversations(); $('#input').focus();
  $('#app').classList.remove('nav-open');
}

async function openConversation(id) {
  if (!leaveTemporary()) return;
  stopStreaming(); stopSpeaking();
  const c = await api(`/api/conversations/${id}`);
  state.conversationId = id; state.openArchived = !!c.archived; setView('chat'); setProject(c.project_id ?? null);
  $('#messages').innerHTML = ''; $('#empty').hidden = true;
  for (const m of c.messages) {
    if (m.role === 'user') addUser(m.content, m.images ? [`${m.images} image${m.images > 1 ? 's' : ''}`] : [], m.id, m.files);
    else {
      const ai = addAI();
      const model = modelById(m.model);
      setWho(ai, model ?? { label: m.model, provider: '' }, m.route, m.credits);
      ai.querySelector('.body').innerHTML = md(m.content); ai.raw = m.content; ai.dataset.id = m.id;
      if (m.variants) setVariants(ai, m.variants);
    }
  }
  scrollDown(true); loadConversations();
  $('#app').classList.remove('nav-open');
}

// --- Model picker ---------------------------------------------------------------

function renderPill() {
  const m = modelById(state.model);
  $('#pill-label').textContent = m ? m.label : 'Auto';
  $('#pill-dot').style.background = m ? color(m.provider) : '';
  $('#pill-aim').textContent = !m && state.priority !== 'balanced' ? `· ${state.priority[0].toUpperCase()}${state.priority.slice(1)}` : '';
  $('#input').placeholder = m ? `Message ${m.label}…` : matchMedia('(max-width: 820px)').matches ? 'Message any model…' : 'Message any model. Auto picks the best fit…';
}

function renderPicker(filter = '') {
  const body = $('#picker-body'); body.innerHTML = '';
  const q = filter.toLowerCase();
  const auto = el(`<div class="grid"><button class="card auto-card ${state.model === 'auto' ? 'on' : ''}">
    <div class="name"><span class="dot"></span>Auto <span class="tier">recommended</span></div>
    <div class="muted" style="font-size:13px">Reads each message and sends it to the best model for the job on your plan, with automatic failover if a provider is down.</div></button></div>`);
  auto.querySelector('button').onclick = () => choose('auto');
  if (!q || 'auto'.includes(q)) body.append(auto);
  for (const [pid, p] of Object.entries(PROVIDERS)) {
    const list = state.models.filter((m) => m.provider === pid && m.enabled && (!q || `${m.label} ${m.id} ${p.name}`.toLowerCase().includes(q)));
    if (!list.length) continue;
    const live = list[0].live;
    body.append(el(`<div class="group-title"><span class="badge-dot" style="background:${p.color}"></span>${p.name}<span class="live ${live ? 'on' : ''}">${live ? 'live' : 'demo'}</span></div>`));
    const grid = el('<div class="grid"></div>');
    for (const m of list) {
      const card = el(`<button class="card ${m.id === state.model ? 'on' : ''} ${m.allowed ? '' : 'locked'}">
        <div class="name"><span class="badge-dot" style="background:${p.color}"></span>${esc(m.label)}${m.allowed ? '' : `<span class="tier">🔒 ${m.tier}</span>`}</div>
        <div class="meta"><span>Quality${pips(m.quality)}</span><span>Speed${pips(m.speed)}</span></div>
        <div class="meta"><span>${m.context >= 1e6 ? `${m.context / 1e6}M` : `${m.context / 1e3}K`} context</span><span title="${m.price.long ? `Prompts over ${fmt(m.price.long.over)} tokens: $${m.price.long.in} / $${m.price.long.out}` : ''}">$${m.price.in} / $${m.price.out} per 1M${m.price.long ? '*' : ''}</span>${m.vision ? '<span>Vision</span>' : ''}</div>
        <div class="tags">${m.skills.map((s) => `<span>${SKILL_LABEL[s]}</span>`).join('')}</div></button>`);
      card.onclick = () => (m.allowed ? choose(m.id) : (toast(`${m.label} is on the ${state.plans[m.tier].name} plan.`), openUsage()));
      grid.append(card);
    }
    body.append(grid);
  }
}

function choose(id) {
  state.model = id; localStorage.sbModel = id;
  renderPill(); $('#picker').close(); previewRoute(); $('#input').focus();
}
function openPicker() { renderPicker(); $('#picker-search').value = ''; $('#picker').showModal(); $('#picker-search').focus(); }
$('#open-picker').onclick = openPicker;
$('#picker-search').oninput = (e) => renderPicker(e.target.value);

for (const b of $('#priority').children) {
  b.classList.toggle('on', b.dataset.p === state.priority);
  b.onclick = () => {
    state.priority = b.dataset.p; localStorage.sbPriority = state.priority;
    for (const x of $('#priority').children) x.classList.toggle('on', x === b);
    if (state.model !== 'auto') choose('auto'); else { renderPill(); renderPicker($('#picker-search').value); previewRoute(); }
  };
}

// Live "Auto will use…" hint while typing.
let routeTimer;
function previewRoute() {
  clearTimeout(routeTimer);
  const hint = $('#route-hint'); const text = $('#input').value.trim();
  if (state.view !== 'chat' || state.model !== 'auto' || (!text && !state.docs.length)) { hint.innerHTML = ''; return; }
  routeTimer = setTimeout(async () => {
    const r = await api('/api/route', { message: text, priority: state.priority, hasImages: state.images.length > 0, docChars: state.docs.reduce((n, d) => n + (d.text?.length ?? d.size / 2), 0) }).catch(() => null);
    if (!r || $('#input').value.trim() !== text) return;
    const m = modelById(r.model);
    hint.innerHTML = `<span class="badge-dot" style="background:${color(m?.provider)}"></span>Auto → <b>${esc(r.label)}</b> · ${esc(r.reason)}`;
  }, 250);
}

// --- Chat --------------------------------------------------------------------

function addUser(text, imgs = [], id, docs = []) {
  $('#empty').hidden = true;
  const node = el('<div class="msg user"><button class="edit" title="Edit and resend">Edit</button></div>');
  if (id) node.dataset.id = id;
  node.raw = text;
  node.querySelector('.edit').onclick = () => editMessage(node);
  if (imgs.length) {
    const box = el('<div class="imgs"></div>');
    for (const i of imgs) box.append(i.startsWith('data:') ? Object.assign(document.createElement('img'), { src: i }) : document.createTextNode(`📎 ${i}`));
    node.append(box);
  }
  if (docs.length) {
    const box = el('<div class="docs"></div>');
    for (const d of docs) {
      const chip = el(`<span class="doc"><span class="doc-icon ${/\.pdf$/i.test(d.name) ? 'pdf' : ''}">${/\.pdf$/i.test(d.name) ? 'PDF' : 'TXT'}</span><span class="doc-name"></span>${d.pages ? `<span class="muted">${d.pages} p</span>` : ''}</span>`);
      chip.querySelector('.doc-name').textContent = d.name;
      box.append(chip);
    }
    node.append(box);
  }
  node.append(Object.assign(document.createElement('span'), { className: 'text', textContent: text }));
  $('#messages').append(node); scrollDown(true);
  return node;
}

// Turn a sent message back into a text box; sending rewrites the thread from here.
function editMessage(node) {
  if (state.streaming) return toast('Wait for the current answer to finish.');
  if (!node.dataset.id) return toast('Still saving this message. Try again in a moment.');
  if (node.querySelector('textarea')) return;
  const box = el(`<div class="edit-box"><textarea rows="3"></textarea><div class="edit-actions">
    <span class="muted">Replaces this message and everything after it.</span>
    <button type="button" class="ghost-btn">Cancel</button><button type="button" class="primary small">Send</button></div></div>`);
  const ta = box.querySelector('textarea'); ta.value = node.raw;
  node.classList.add('editing'); node.append(box);
  ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  const close = () => { box.remove(); node.classList.remove('editing'); };
  box.querySelector('.ghost-btn').onclick = close;
  const go = () => { const t = ta.value.trim(); if (!t) return; close(); send(t, null, node); };
  box.querySelector('.primary').onclick = go;
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); go(); }
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  });
}

function addAI() {
  const node = el(`<div class="msg ai"><div class="who"><span class="badge-dot"></span><b>Routing…</b><span class="why"></span><span class="cost"></span></div>
    <div class="notices"></div><div class="body">${THINKING}</div>
    <div class="actions"><span class="variants" hidden><button data-v="-1" aria-label="Previous answer">‹</button><span class="vpos" aria-live="polite"></span><button data-v="1" aria-label="Next answer">›</button></span><button data-a="copy">Copy</button><button data-a="retry">Retry with… ▾</button><button data-a="branch" title="Start a new chat from this answer">Branch</button>${speech ? '<button data-a="speak" aria-pressed="false">Read aloud</button>' : ''}</div></div>`);
  node.querySelector('[data-a=copy]').onclick = () => { navigator.clipboard.writeText(node.raw || ''); toast('Copied'); };
  node.querySelector('[data-a=retry]').onclick = (e) => retryMenu(e.currentTarget, node);
  for (const b of node.querySelectorAll('[data-v]')) b.onclick = () => switchVariant(node, Number(b.dataset.v));
  node.querySelector('[data-a=branch]').onclick = () => branchFrom(node);
  node.querySelector('[data-a=speak]')?.addEventListener('click', () => speak(node));
  $('#messages').append(node); orb();
  return node;
}

// The latest turn can hold several answers (each retry keeps the last). ‹ › switches between them,
// and the chat carries on from whichever is shown.
function setVariants(node, v) {
  node.variants = v;
  const box = node.querySelector('.variants'); box.hidden = !v || v.ids.length < 2;
  if (box.hidden) return;
  box.querySelector('.vpos').textContent = `${v.index + 1} / ${v.ids.length}`;
  box.querySelector('[data-v="-1"]').disabled = v.index === 0;
  box.querySelector('[data-v="1"]').disabled = v.index === v.ids.length - 1;
}
// A new chat that starts with everything up to this answer; the original stays as it is.
async function branchFrom(node) {
  if (state.streaming) return toast('Wait for the current answer to finish.');
  if (!node.dataset.id) return toast('This answer is still being saved.');
  try {
    const { id } = await api(`/api/conversations/${state.conversationId}/branch`, { messageId: Number(node.dataset.id) });
    await openConversation(id); input.focus();
    toast('Branched into a new chat. The original is unchanged.');
  } catch (err) { toast(err.message); }
}
async function switchVariant(node, by) {
  const v = node.variants; if (!v || state.streaming) return;
  const id = v.ids[v.index + by]; if (!id) return;
  try {
    const m = await api(`/api/conversations/${state.conversationId}/variant`, { id });
    setWho(node, modelById(m.model) ?? { label: m.model, provider: '' }, m.route, m.credits);
    node.querySelector('.notices').innerHTML = '';
    node.querySelector('.body').innerHTML = md(m.content); node.raw = m.content; node.dataset.id = m.id;
    setVariants(node, m.variants);
  } catch (err) { toast(err.message); }
}

// Small menu of models to re-answer the latest message with.
function retryMenu(anchor, node) {
  document.querySelector('.menu-pop')?.remove();
  if (state.streaming) return;
  if (node !== [...document.querySelectorAll('.msg.ai')].at(-1)) return toast('Only the latest answer can be retried.');
  const pop = el('<div class="menu-pop"></div>');
  const opts = [{ id: 'auto', label: 'Auto', provider: '' }, ...state.models.filter((m) => m.allowed && m.enabled)];
  for (const m of opts) {
    const b = el(`<button><span class="badge-dot" style="background:${m.provider ? color(m.provider) : 'conic-gradient(#d97757 0 25%, #10a37f 0 50%, #4285f4 0 75%, #e8e8e8 0)'}"></span>${esc(m.label)}</button>`);
    b.onclick = () => { pop.remove(); send('', { retry: node, model: m.id }); };
    pop.append(b);
  }
  anchor.after(pop);
  menuKeys(pop, anchor);
}

/** Pop-up menus: focus the first item, arrows move, Escape or a click elsewhere closes and returns focus. */
function menuKeys(pop, opener) {
  pop.setAttribute('role', 'menu');
  const items = [...pop.querySelectorAll('button')];
  items.forEach((b) => b.setAttribute('role', 'menuitem'));
  items[0]?.focus();
  const close = (refocus) => { pop.remove(); document.removeEventListener('click', outside); if (refocus) opener?.focus(); };
  const outside = () => close(false);
  setTimeout(() => document.addEventListener('click', outside, { once: true }));
  pop.addEventListener('keydown', (e) => {
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Tab') close(false);
  });
}

function setWho(node, model, why, credits) {
  node.querySelector('.badge-dot').style.background = color(model.provider);
  node.querySelector('b').textContent = model.label;
  node.querySelector('.why').textContent = why ? `· ${why}` : '';
  if (credits != null) node.querySelector('.cost').textContent = plural(credits, 'credit');
}

// An out-of-credits or plan error, with the quickest ways forward as buttons.
function errorNotice(ev, ai, userNode) {
  const resets = new Date(state.me.periodStart + 30 * 864e5).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const text = ev.code === 'credits'
    ? (state.me.credits < 1 ? `You've used all your credits for this period. They reset on ${resets}.` : `That needs more than your ${plural(state.me.credits, 'credit')} left. Credits reset on ${resets}.`)
    : ev.message;
  const n = el(`<div class="notice bad"><span>${esc(text)}</span><div class="notice-actions"></div></div>`);
  const row = n.querySelector('.notice-actions');
  const button = (label, primary, onclick) => { const b = el(`<button class="${primary ? 'primary small' : ''}"></button>`); b.textContent = label; b.onclick = onclick; row.append(b); };
  const next = ev.plan ?? nextPlan(state.me.plan);
  if (ev.code === 'credits' || ev.code === 'upgrade') {
    if (next) button(`Upgrade to ${state.plans[next].name}`, true, () => checkout(next));
    if (ev.suggest) button(`Answer with ${ev.suggest.label}`, false, () => resendWith(ev.suggest.model, ai, userNode));
    else if (ev.code === 'upgrade') button('Answer with Auto', false, () => resendWith('auto', ai, userNode));
    if (!next) button('See usage', false, openUsage);
  } else if (ai.payload && userNode) button('Try again', false, () => resendWith(ai.payload.model, ai, userNode));
  return n;
}
const nextPlan = (plan) => ({ free: 'pro', pro: 'max' })[plan];
function resendWith(model, ai, userNode) {
  if (state.streaming) return;
  const payload = { ...ai.payload, model };
  ai.remove();
  send(userNode?.raw ?? '', null, null, { userNode, payload });
}

/** What was left out so the conversation fits the model. */
function fitNote(ev) {
  const parts = [];
  if (ev.dropped) parts.push(`${ev.dropped === 1 ? 'the oldest message' : `the ${fmt(ev.dropped)} oldest messages`} to fit its context window`);
  if (ev.imagesHidden) parts.push(`${ev.imagesHidden === 1 ? 'an earlier image' : 'earlier images'}, which it can't see`);
  return `${esc(ev.label)} didn't get ${parts.join(', or ')}.`;
}

function notice(node, html, bad) { node.querySelector('.notices').append(el(`<div class="notice ${bad ? 'bad' : ''}">${html}</div>`)); }

let stickToBottom = true;
$('#chat-view').addEventListener('scroll', (e) => { const v = e.target; stickToBottom = v.scrollHeight - v.scrollTop - v.clientHeight < 80; });
function scrollDown(force) { const v = $('#chat-view'); if (force || stickToBottom) v.scrollTop = v.scrollHeight; }

function stopStreaming() { state.streaming?.abort(); state.streaming = null; setSending(false); }
function setSending(on) {
  const b = $('#send'); b.classList.toggle('stop', on); b.innerHTML = on ? '<svg class="ico" viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/></svg>' : '<svg class="ico" viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg>'; b.setAttribute('aria-label', on ? 'Stop' : 'Send');
}

async function send(text, retry, edit, again) {
  const images = retry || edit || again ? [] : state.images.map((i) => ({ mediaType: i.mediaType, data: i.data }));
  let userNode = edit || again?.userNode;
  // An edit hides the rest of the thread until the new answer lands, then drops it.
  const later = [];
  if (edit) {
    for (let n = edit.nextElementSibling; n; n = n.nextElementSibling) later.push(n);
    later.forEach((n) => (n.hidden = true));
    edit.dataset.before = edit.raw; edit.raw = text; edit.querySelector('.text').textContent = text;
  }
  const files = retry || edit || again ? [] : takeDocs();
  if (!retry && !edit && !again) { userNode = addUser(text, state.images.map((i) => i.url), undefined, files); state.images = []; renderAttachments(); }
  const ai = addAI(); const body = ai.querySelector('.body');
  if (retry) { retry.retry.replaceWith(ai); }
  let ok = false; let failed = false;
  let raw = ''; let frame = 0;
  const paint = () => { frame = 0; body.innerHTML = md(raw); body.classList.add('cursor'); scrollDown(); };
  const ac = new AbortController(); state.streaming = ac; setSending(true);
  try {
    const payload = again ? again.payload : retry
      ? { conversationId: state.conversationId, model: retry.model, priority: state.priority, retry: true }
      : state.temporary ? { model: state.model, priority: state.priority, message: text, images, files, history: state.tempHistory.slice() }
      : { conversationId: state.conversationId, model: state.model, priority: state.priority, message: text, images, files, editFrom: edit ? Number(edit.dataset.id) : undefined, projectId: state.conversationId ? undefined : state.project ?? undefined };
    ai.payload = payload;
    let created = false;
    const temporary = !!payload.history; // the browser holds a temporary chat; the server keeps nothing
    await stream(temporary ? '/api/chat/temporary' : '/api/chat', payload, (ev) => {
      if (ev.type === 'conversation') { if (!state.conversationId) { state.conversationId = ev.id; created = true; loadConversations(); } }
      else if (ev.type === 'route') setWho(ai, { label: ev.label, provider: ev.provider }, ev.reason !== 'your pick' ? ev.reason : '');
      else if (ev.type === 'failover') notice(ai, `${esc(ev.from)} is unavailable right now, so ${esc(ev.to)} picked this up.`);
      else if (ev.type === 'fit') notice(ai, fitNote(ev));
      else if (ev.type === 'text') { raw += ev.text; frame ||= requestAnimationFrame(paint); }
      else if (ev.type === 'done') {
        ok = true;
        if (temporary && state.temporary) state.tempHistory.push({ role: 'user', content: payload.message, images: payload.images, files: payload.files }, { role: 'assistant', content: raw });
        if (ev.userMessageId && userNode) userNode.dataset.id = ev.userMessageId;
        if (ev.assistantMessageId) ai.dataset.id = ev.assistantMessageId;
        if (edit) loadConversations();
        // Carrying on in an archived chat brings it back to the list.
        if (state.openArchived && !temporary) { state.openArchived = false; state.showArchived = false; loadConversations(); toast('This chat is back in your list.'); }
        // A model writes a short title in the background; show it when it lands.
        if (created) for (const ms of [1500, 4000]) setTimeout(loadConversations, ms);
        const total = ev.input + ev.cacheRead + ev.cacheWrite + ev.output;
        ai.querySelector('.cost').textContent = `${plural(ev.credits, 'credit')} · ${plural(total, 'token')}${ev.cacheRead ? ` · ${fmt(ev.cacheRead)} cached` : ''}`;
        state.me.credits = ev.balance; renderAccount();
        if (ev.cutOff) notice(ai, `${esc(ev.cutOff)}.${temporary ? '' : ' What arrived is saved.'}`);
        // Earlier turns' alternatives are let go once the chat moves on; the new turn may have its own.
        for (const n of document.querySelectorAll('.msg.ai')) if (n !== ai) setVariants(n, null);
        setVariants(ai, ev.variants);
        $('#sr-status').textContent = `${ai.querySelector('.who b').textContent} answered.`;
      } else if (ev.type === 'error') {
        failed = true; body.innerHTML = '';
        ai.classList.add('failed'); if (ai.querySelector('.who b').textContent === 'Routing…') ai.querySelector('.who').hidden = true; ai.querySelector('.notices').append(errorNotice(ev, ai, userNode)); scrollDown(true);
      }
    }, ac.signal);
    if (!ok && !failed) throw new Error('The connection dropped before the answer finished.');
  } catch (err) {
    if (err.name !== 'AbortError') {
      body.innerHTML = ''; ai.classList.add('failed');
      if (ai.querySelector('.who b').textContent === 'Routing…') ai.querySelector('.who').hidden = true;
      ai.querySelector('.notices').append(errorNotice({ code: 'network', message: err.message }, ai, userNode)); scrollDown(true);
    }
  } finally {
    if (edit) {
      if (ok) later.forEach((n) => n.remove());
      else { // the edit didn't go through: put the thread back as it was
        const why = ai.querySelector('.notice')?.firstChild?.textContent;
        ai.remove(); later.forEach((n) => (n.hidden = false));
        edit.raw = edit.dataset.before; edit.querySelector('.text').textContent = edit.raw;
        toast(why || 'Edit not sent.');
      }
    }
    if (retry && !raw) { // nothing new arrived: keep the old answer and say why
      const why = ai.querySelector('.notice')?.firstChild?.textContent;
      ai.replaceWith(retry.retry);
      if (why) toast(why);
    }
    cancelAnimationFrame(frame);
    if (raw) body.innerHTML = md(raw);
    else if (body.querySelector('.thinking')) body.innerHTML = '';
    body.classList.remove('cursor'); ai.raw = raw;
    if (state.streaming === ac) { state.streaming = null; setSending(false); }
  }
}

// --- Compare -------------------------------------------------------------------

function setView(v) {
  state.view = v;
  $('#chat-view').hidden = v !== 'chat'; $('#compare-view').hidden = v !== 'compare';
  $('#open-picker').style.visibility = v === 'chat' ? '' : 'hidden';
  syncShareButton();
  $('#input').placeholder = v === 'compare' ? (matchMedia('(max-width: 820px)').matches ? 'One prompt, every model…' : 'One prompt, every model you picked…') : $('#input').placeholder;
  if (v === 'compare') renderCompare(); else renderPill();
  previewRoute();
}

function renderCompare() {
  const allowed = state.models.filter((m) => m.allowed && m.enabled);
  state.compare = state.compare.filter((id) => allowed.some((m) => m.id === id));
  if (state.compare.length < 2) state.compare = [...new Set(allowed.map((m) => m.provider))].map((p) => allowed.find((m) => m.provider === p).id).slice(0, 3);
  const chips = $('#compare-models'); chips.innerHTML = '';
  for (const m of allowed) {
    const on = state.compare.includes(m.id);
    const c = el(`<button class="chip ${on ? 'on' : ''}"><span class="badge-dot" style="background:${color(m.provider)}"></span>${esc(m.label)}</button>`);
    c.disabled = !on && state.compare.length >= 4;
    c.onclick = () => {
      state.compare = on ? state.compare.filter((x) => x !== m.id) : [...state.compare, m.id];
      localStorage.sbCompare = JSON.stringify(state.compare); renderCompare();
    };
    chips.append(c);
  }
  const lanes = $('#lanes');
  if (!lanes.dataset.ran) {
    lanes.innerHTML = '';
    for (const id of state.compare) {
      const m = modelById(id);
      lanes.append(el(`<div class="lane"><div class="lane-head"><span class="badge-dot" style="background:${color(m.provider)}"></span>${esc(m.label)}</div><div class="lane-empty">Waiting for a prompt</div></div>`));
    }
  }
}

async function runCompare(text) {
  if (state.compare.length < 2) return toast('Pick at least two models.');
  const ids = [...state.compare]; const lanes = $('#lanes'); lanes.innerHTML = ''; lanes.dataset.ran = '1';
  const t0 = performance.now();
  const L = ids.map((id) => {
    const m = modelById(id);
    const node = el(`<div class="lane"><div class="lane-head"><span class="badge-dot" style="background:${color(m.provider)}"></span><span class="lname">${esc(m.label)}</span><span class="stats">waiting…</span></div><div class="notices"></div><div class="body">${THINKING}</div></div>`);
    lanes.append(node); orb();
    return { node, raw: '', first: 0, done: 0 };
  });
  const ac = new AbortController(); state.streaming = ac; setSending(true);
  const images = state.images.map((i) => ({ mediaType: i.mediaType, data: i.data })); state.images = [];
  const files = takeDocs(); renderAttachments();
  const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;
  try {
    await stream('/api/compare', { message: text, models: ids, images, files }, (ev) => {
      const lane = L[ev.lane];
      if (!lane) { if (ev.type === 'error') toast(ev.message); return; }
      const body = lane.node.querySelector('.body'); const stats = lane.node.querySelector('.stats');
      if (ev.type === 'text') {
        if (!lane.first) lane.first = performance.now() - t0;
        lane.raw += ev.text; body.innerHTML = md(lane.raw);
        stats.textContent = `first token ${secs(lane.first)}`;
      } else if (ev.type === 'route' && ev.reason.startsWith('failover')) lane.node.querySelector('.lname').textContent = ev.label;
      else if (ev.type === 'fit') lane.node.querySelector('.notices').append(el(`<div class="notice">${fitNote(ev)}</div>`));
      else if (ev.type === 'failover') lane.node.querySelector('.notices').append(el(`<div class="notice">${esc(ev.from)} unavailable, using ${esc(ev.to)}</div>`));
      else if (ev.type === 'done') {
        lane.done = performance.now() - t0;
        stats.textContent = `${secs(lane.first)} first · ${secs(lane.done)} total · ${fmt(ev.credits)} cr`;
        state.me.credits = ev.balance; renderAccount();
        const go = el('<button class="ghost-btn lane-continue">Continue in chat →</button>');
        go.onclick = () => continueFromCompare(ev.compareId, ev.lane, go);
        lane.node.append(go);
        if (ev.cutOff) lane.node.querySelector('.notices').append(el(`<div class="notice">${esc(ev.cutOff)}</div>`));
      } else if (ev.type === 'error') { lane.failed = true; body.innerHTML = `<div class="notice bad">${esc(ev.message)}</div>`; }
    }, ac.signal);
    for (const l of L) if (!l.done && !l.failed) l.node.querySelector('.body').innerHTML = '<div class="notice bad">The connection dropped before this answer finished.</div>';
    const finished = L.filter((l) => l.done);
    if (finished.length > 1) {
      const win = finished.reduce((a, b) => (a.done < b.done ? a : b));
      win.node.classList.add('win'); win.node.querySelector('.lane-head .lname').after(el('<span class="trophy">fastest</span>'));
    }
  } catch (err) { if (err.name !== 'AbortError') toast(err.message); }
  finally { if (state.streaming === ac) { state.streaming = null; setSending(false); } }
}

async function continueFromCompare(compareId, lane, button) {
  if (state.streaming) return;
  button.disabled = true;
  try {
    const r = await api('/api/compare/continue', { compareId, lane });
    state.model = r.model; localStorage.sbModel = r.model; // keep talking to the model you picked
    delete $('#lanes').dataset.ran;
    await openConversation(r.id);
    $('#input').focus();
  } catch (e) { toast(e.message); button.disabled = false; }
}

$('#open-compare').onclick = () => { stopStreaming(); setView('compare'); $('#app').classList.remove('nav-open'); $('#input').focus(); };
$('#new-chat').onclick = newChat;

// --- Composer ------------------------------------------------------------------

const input = $('#input');
function autosize() { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 220)}px`; }
input.addEventListener('input', () => { autosize(); previewRoute(); renderSlash(); if (state.view === 'chat') localStorage.sbDraft = input.value; });
input.addEventListener('keydown', (e) => {
  if (slashKey(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); }
});
$('#composer').onsubmit = (e) => {
  e.preventDefault(); stopDictation();
  if (state.streaming) return stopStreaming();
  const text = input.value.trim();
  if (!text && !state.images.length && !state.docs.length) return;
  input.value = ''; autosize(); $('#route-hint').innerHTML = ''; localStorage.removeItem('sbDraft');
  state.view === 'compare' ? runCompare(text) : send(text);
};
for (const b of document.querySelectorAll('.starters button')) b.onclick = () => { input.value = b.textContent; autosize(); previewRoute(); input.focus(); };

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|jsx?|tsx?|py|rb|go|rs|java|kt|swift|c|cpp|h|cs|php|sql|sh|toml|ini|log)$/i;
const TEXT_TYPE = /^(text\/[\w.+-]+|application\/(json|xml|x-yaml|yaml|javascript|typescript|x-sh|sql))$/;
const read = (f, how) => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = fail; r[how](f); });
const kb = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

async function addFiles(files) {
  for (const f of files) {
    if (/^image\/(png|jpeg|gif|webp)$/.test(f.type)) {
      if (state.images.length >= 4) { toast('Up to 4 images per message.'); continue; }
      if (f.size > 5e6) { toast(`${f.name} is over 5 MB.`); continue; }
      const url = await read(f, 'readAsDataURL');
      state.images.push({ mediaType: f.type, data: url.split(',')[1], url });
      continue;
    }
    if (state.docs.length >= 4) { toast('Up to 4 files per message.'); continue; }
    const doc = await readDoc(f, 'attach images, PDFs or text files');
    if (doc) state.docs.push(doc);
  }
  renderAttachments(); previewRoute();
}
/** A PDF or text file read for upload, or null (with a toast saying why). */
async function readDoc(f, kinds = 'only PDFs and text files work here') {
  const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
  const isText = TEXT_TYPE.test(f.type) || TEXT_EXT.test(f.name);
  if (!isPdf && !isText) { toast(`${f.name}: ${kinds}.`); return null; }
  if (isPdf) {
    if (f.size > 10e6) { toast(`${f.name} is over 10 MB.`); return null; }
    const url = await read(f, 'readAsDataURL');
    return { name: f.name, mediaType: 'application/pdf', data: url.split(',')[1], size: f.size };
  }
  if (f.size > 1e6) { toast(`${f.name} is over 1 MB.`); return null; }
  return { name: f.name, mediaType: TEXT_TYPE.test(f.type) ? f.type : 'text/plain', text: await read(f, 'readAsText'), size: f.size };
}
function renderAttachments() {
  const box = $('#attachments'); box.innerHTML = '';
  state.images.forEach((img, i) => {
    const n = el('<div><img alt=""><button type="button">✕</button></div>');
    n.querySelector('img').src = img.url;
    n.querySelector('button').onclick = () => { state.images.splice(i, 1); renderAttachments(); previewRoute(); };
    box.append(n);
  });
  state.docs.forEach((d, i) => {
    const n = el(`<div class="doc"><span class="doc-icon ${d.mediaType === 'application/pdf' ? 'pdf' : ''}">${d.mediaType === 'application/pdf' ? 'PDF' : 'TXT'}</span><span class="doc-name"></span><span class="muted">${kb(d.size)}</span><button type="button">✕</button></div>`);
    n.querySelector('.doc-name').textContent = d.name;
    n.querySelector('button').onclick = () => { state.docs.splice(i, 1); renderAttachments(); previewRoute(); };
    box.append(n);
  });
}
const takeDocs = () => { const d = state.docs.map(({ size, ...rest }) => rest); state.docs = []; return d; };
// Copy the list first: clearing the input empties the live FileList.
$('#file').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
input.addEventListener('paste', (e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles([...e.clipboardData.files]); } });
$('.main').addEventListener('dragover', (e) => e.preventDefault());
$('.main').addEventListener('drop', (e) => { e.preventDefault(); addFiles([...e.dataTransfer.files]); });

// Copy buttons on code blocks.
document.addEventListener('click', (e) => {
  if (e.target.matches('.code-head .copy')) { navigator.clipboard.writeText(e.target.closest('.codeblock').querySelector('code').textContent); e.target.textContent = 'Copied'; setTimeout(() => (e.target.textContent = 'Copy'), 1200); }
  if (e.target.matches('[data-close]')) e.target.closest('dialog').close();
});

// --- Usage & plans ---------------------------------------------------------------

async function checkout(plan) {
  try { const r = await api('/api/billing/checkout', { plan }); location.href = r.url; return true; }
  catch (e) { toast(e.message); return false; }
}

async function openUsage() {
  const u = await api('/api/usage'); state.me = { ...state.me, ...u }; renderAccount();
  const perks = {
    free: ['Claude Haiku, Gemini Flash, Mistral Large, DeepSeek', 'Auto routing and compare', 'Image input'],
    pro: ['Everything in Free', 'Claude Opus & Sonnet, GPT-6.2 Sol, Gemini Pro, Grok', '7.5× the credits'],
    max: ['Everything in Pro', 'Claude Fable and GPT-6.2 Astra, the most capable models', '25× the credits for heavy use'],
  };
  const rows = u.byModel.map((r) => { const m = modelById(r.model); return `<tr><td><span class="badge-dot" style="display:inline-block;background:${color(m?.provider)}"></span> ${esc(m?.label ?? r.model)}</td><td class="n">${fmt(r.requests)}</td><td class="n">${fmt(r.input + r.cacheWrites)}</td><td class="n">${fmt(r.cached)}</td><td class="n">${fmt(r.output)}</td><td class="n">${fmt(r.credits)}</td></tr>`; }).join('');
  const resets = new Date(u.periodStart + 30 * 864e5).toLocaleDateString();
  $('#usage-body').innerHTML = `
    <div><div class="meter-top"><span>${fmt(u.credits)} of ${fmt(u.allowance)} credits left</span><span class="muted">Resets ${resets}</span></div>
      <div class="bar"><i style="width:${Math.min(100, (u.credits / u.allowance) * 100)}%"></i></div>
      <p class="muted" style="font-size:13px;margin:8px 0 0">One credit is $0.001 of model cost, the same rate on every provider. A short answer costs a credit or two; a long Opus essay, a hundred or so.${u.cacheSavedCredits ? ` <b>Prompt caching saved you about ${plural(u.cacheSavedCredits, 'credit')} this period.</b>` : ''}</p></div>
    <div class="plans">${Object.entries(state.plans).map(([id, p]) => `
      <div class="plan ${u.plan === id ? 'current' : ''}"><h4>${p.name}${u.plan === id ? '<span class="trophy">current</span>' : ''}</h4>
      <div class="price">$${p.priceUsd}<small>/month</small></div><div class="muted" style="font-size:13px">${fmt(p.credits)} credits a month</div>
      <ul>${perks[id].map((x) => `<li>${x}</li>`).join('')}</ul>
      ${u.plan !== id && id !== 'free' ? `<button class="primary" data-plan="${id}">Upgrade to ${p.name}</button>` : ''}</div>`).join('')}</div>
    ${u.billing ? `<div class="settings-foot"><span class="muted">Change plan, update your card, download invoices or cancel, on Stripe.</span><button class="ghost-btn" id="manage-billing">Manage billing</button></div>` : ''}
    <div><h4 style="margin:0 0 6px">This period by model</h4>${rows ? `<table><tr><th>Model</th><th class="n">Requests</th><th class="n">Input tokens</th><th class="n">Cached</th><th class="n">Output tokens</th><th class="n">Credits</th></tr>${rows}</table>` : '<p class="muted">No usage yet this period.</p>'}</div>`;
  $('#manage-billing')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { location.href = (await api('/api/billing/portal', {})).url; } catch (err) { toast(err.message); e.target.disabled = false; }
  });
  for (const b of document.querySelectorAll('[data-plan]')) b.onclick = async () => { b.disabled = true; if (!(await checkout(b.dataset.plan))) b.disabled = false; };
  if (!$('#usage').open) $('#usage').showModal();
}
$('#open-usage').onclick = openUsage;

// --- Share links -----------------------------------------------------------------

function syncShareButton() {
  $('#open-share').hidden = !(state.view === 'chat' && state.conversationId);
  $('#temp-toggle').hidden = !(state.view === 'chat' && !state.conversationId);
}

async function openShare() {
  const id = state.conversationId;
  const { share } = await api(`/api/conversations/${id}`);
  const body = $('#share-body');
  const act = async (method) => {
    try { const r = await api(`/api/conversations/${id}/share`, method === 'POST' ? {} : null, method); if (method === 'POST') navigator.clipboard?.writeText(r.url).catch(() => {}); toast(method === 'POST' ? 'Link copied' : 'Sharing turned off'); openShare(); }
    catch (e) { toast(e.message); }
  };
  if (!share) {
    body.innerHTML = `<p class="muted">Anyone with the link can read this chat, without an account. It shows the chat as it is now; later messages stay private unless you update the link. Attached images and documents are not shared, only their names.</p>
      <div class="settings-foot"><span></span><button class="primary" data-go>Create link</button></div>`;
    body.querySelector('[data-go]').onclick = () => act('POST');
  } else {
    body.innerHTML = `<div class="share-link"><input readonly><button class="primary" data-copy>Copy</button></div>
      <p class="muted">${share.upToDate ? 'The link shows the whole chat.' : 'This chat has newer messages than the link shows.'}</p>
      <div class="settings-foot"><button class="link danger" data-off>Stop sharing</button>${share.upToDate ? '<span></span>' : '<button class="primary" data-go>Update link</button>'}</div>`;
    body.querySelector('input').value = share.url;
    body.querySelector('[data-copy]').onclick = () => { navigator.clipboard.writeText(share.url); toast('Link copied'); };
    body.querySelector('[data-off]').onclick = () => act('DELETE');
    body.querySelector('[data-go]')?.addEventListener('click', () => act('POST'));
  }
  if (!$('#share').open) $('#share').showModal();
}
$('#open-share').onclick = openShare;

let searchTimer;
$('#search').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadConversations, 200); };
$('#search').onkeydown = (e) => { if (e.key === 'Escape' && e.target.value) { e.stopPropagation(); e.target.value = ''; loadConversations(); } };

// --- Custom instructions ---------------------------------------------------------

const countInstructions = () => { $('#instructions-count').textContent = `${fmt($('#instructions').value.length)} / 4,000`; };
$('#instructions').oninput = countInstructions;
// Appearance: System, Light or Dark, saved on this device (theme.js applies it before the page draws).
function renderThemePick() {
  for (const b of document.querySelectorAll('[data-theme-choice]')) b.setAttribute('aria-checked', b.dataset.themeChoice === themeChoice());
}
function chooseTheme(choice) {
  setTheme(choice); renderThemePick();
  toast(choice === 'system' ? 'Following your system theme.' : `${choice[0].toUpperCase()}${choice.slice(1)} theme on.`);
}
for (const b of document.querySelectorAll('[data-theme-choice]')) b.onclick = () => chooseTheme(b.dataset.themeChoice);
$('.theme-pick').addEventListener('keydown', (e) => { // arrow keys move through a radio group
  const all = [...document.querySelectorAll('[data-theme-choice]')]; const i = all.indexOf(document.activeElement);
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (i < 0 || !step) return;
  e.preventDefault(); const next = all[(i + step + all.length) % all.length]; next.focus(); chooseTheme(next.dataset.themeChoice);
});
$('#open-settings').onclick = () => {
  renderThemePick(); renderPromptList(); resetPromptForm();
  $('#instructions').value = state.me.instructions ?? ''; countInstructions();
  $('#settings').showModal(); $('#instructions').focus();
};
$('#password-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try { await api('/api/me/password', { current: f.get('current'), next: f.get('next') }); e.target.reset(); toast('Password changed. Other devices are signed out.'); }
  catch (err) { toast(err.message); }
};
$('#delete-form').onsubmit = async (e) => {
  e.preventDefault();
  if (!confirm('Delete your account and everything in it? This cannot be undone.')) return;
  try { await api('/api/me', { password: new FormData(e.target).get('password') }, 'DELETE'); location.href = '/'; }
  catch (err) { toast(err.message); }
};
$('#settings-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/me/instructions', { instructions: $('#instructions').value }, 'PUT');
    state.me.instructions = r.instructions; toast(r.instructions ? 'Instructions saved' : 'Instructions cleared');
  } catch (err) { toast(err.message); }
};

// --- Voice -----------------------------------------------------------------------
// Dictation and read-aloud use the browser's own speech engines; nothing goes through our server.
// Where the browser has neither, the buttons don't appear.
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const speech = 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
let dictation = null;
function startDictation() {
  if (!Recognition || dictation) return;
  const rec = new Recognition();
  rec.lang = navigator.language || 'en-US'; rec.interimResults = true; rec.continuous = true;
  const before = input.value.replace(/\s+$/, '');
  const base = before ? `${before} ` : '';
  rec.onresult = (e) => {
    // Rebuilt from every result each time, so nothing is doubled however the browser reports changes.
    const heard = Array.from(e.results, (r) => r[0].transcript).join('');
    input.value = (base + heard.trimStart()).replace(/\s{2,}/g, ' ');
    autosize(); previewRoute(); if (state.view === 'chat') localStorage.sbDraft = input.value;
  };
  rec.onerror = (e) => {
    const msg = { 'not-allowed': 'Microphone access is blocked. Allow it in your browser to dictate.', 'service-not-allowed': 'Microphone access is blocked. Allow it in your browser to dictate.',
      'no-speech': "Didn't catch anything. Try again a little closer to the mic.", 'audio-capture': 'No microphone found.', network: 'Dictation needs an internet connection.' }[e.error];
    if (msg) toast(msg);
  };
  rec.onend = () => { if (dictation === rec) { dictation = null; renderMic(); } };
  try { rec.start(); } catch { return; }
  dictation = rec; renderMic(); input.focus();
}
function stopDictation() { const rec = dictation; dictation = null; rec?.stop(); renderMic(); }
function renderMic() {
  const b = $('#mic'); if (!b) return;
  b.classList.toggle('on', !!dictation); b.setAttribute('aria-pressed', String(!!dictation));
  b.setAttribute('aria-label', dictation ? 'Stop dictating' : 'Dictate'); b.title = dictation ? 'Stop dictating' : 'Dictate';
}
if (Recognition) {
  $('#mic').hidden = false;
  $('#mic').onclick = () => (dictation ? stopDictation() : startDictation());
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dictation) { e.stopPropagation(); stopDictation(); } });
}

// Read aloud: the answer's prose, with code blocks summarized rather than spelled out.
let speaking = null;
function spokenText(node) {
  const body = node.querySelector('.body').cloneNode(true);
  for (const pre of body.querySelectorAll('pre')) pre.replaceWith(' (code block) ');
  for (const t of body.querySelectorAll('table')) t.replaceWith(' (table) ');
  return body.textContent.replace(/\s+/g, ' ').trim();
}
function setSpeakButton(node, on) {
  const b = node?.querySelector('[data-a=speak]'); if (!b) return;
  b.textContent = on ? 'Stop reading' : 'Read aloud'; b.setAttribute('aria-pressed', String(on)); node.classList.toggle('speaking', on);
}
function stopSpeaking() {
  if (!speech) return;
  const node = speaking; speaking = null; speechSynthesis.cancel(); setSpeakButton(node, false);
}
function speak(node) {
  if (speaking === node) return stopSpeaking();
  stopSpeaking();
  const text = spokenText(node); if (!text) return;
  // Long answers are read sentence group by sentence group; some engines cut off a single long utterance.
  const parts = text.match(/[^.!?]+[.!?]*\s*/g)?.reduce((acc, s) => { if (acc.length && (acc.at(-1) + s).length < 220) acc[acc.length - 1] += s; else acc.push(s); return acc; }, []) ?? [text];
  speaking = node; setSpeakButton(node, true);
  parts.forEach((part, i) => {
    const u = new SpeechSynthesisUtterance(part);
    u.lang = document.documentElement.lang || navigator.language;
    if (i === parts.length - 1) u.onend = () => { if (speaking === node) { speaking = null; setSpeakButton(node, false); } };
    u.onerror = (e) => { if (e.error !== 'interrupted' && e.error !== 'canceled' && speaking === node) { speaking = null; setSpeakButton(node, false); toast("Your browser couldn't read this aloud."); } };
    speechSynthesis.speak(u);
  });
}
addEventListener('pagehide', () => { if (speech) speechSynthesis.cancel(); });

// --- Temporary chats ----------------------------------------------------------------
// The thread lives only in this tab and is sent with each message; the server saves nothing but usage.
state.temporary = false; state.tempHistory = [];
function renderTemporary() {
  $('#app').classList.toggle('temporary', state.temporary);
  const b = $('#temp-toggle'); b.setAttribute('aria-pressed', String(state.temporary));
  b.title = state.temporary ? 'End temporary chat' : 'Temporary chat: not saved to your history';
  input.placeholder = state.temporary ? 'Temporary message, not saved…' : 'Message any model…  (/ for saved prompts)';
  renderEmptyTitle(); syncShareButton();
}
/** Ends a temporary chat, asking first if it has anything in it. False if the person wants to stay. */
function leaveTemporary() {
  if (!state.temporary) return true;
  if (state.tempHistory.length && !confirm("End this temporary chat? It isn't saved anywhere.")) return false;
  state.temporary = false; state.tempHistory = []; renderTemporary();
  return true;
}
function toggleTemporary() {
  if (state.temporary) { if (leaveTemporary()) newChat(); return; }
  if (state.project) setProject(null); // a temporary chat belongs to no project
  newChat(); if (state.conversationId) return; // the person chose to stay where they were
  state.temporary = true; renderTemporary(); loadConversations(); input.focus();
}
$('#temp-toggle').onclick = toggleTemporary;
addEventListener('beforeunload', (e) => { if (state.temporary && state.tempHistory.length) e.preventDefault(); });

// --- Projects --------------------------------------------------------------------
// A project groups chats; its instructions go to every chat inside it.
state.projects = [];
state.project = Number(localStorage.sbProject) || null;
const currentProject = () => state.projects.find((p) => p.id === state.project) ?? null;
async function loadProjects() {
  try { state.projects = (await api('/api/projects')).projects; } catch { return; }
  if (state.project && !currentProject()) setProject(null); else renderEmptyTitle();
}
function setProject(id) {
  state.project = id || null;
  if (state.project) localStorage.sbProject = state.project; else localStorage.removeItem('sbProject');
  renderEmptyTitle();
}
function renderEmptyTitle() {
  const p = currentProject(); const sub = $('#empty-sub');
  if (state.temporary) {
    $('#empty-title').textContent = 'Temporary chat'; sub.hidden = false;
    sub.textContent = "Not saved to your history or search, and gone when you leave. Your custom instructions still apply.";
    return;
  }
  $('#empty-title').textContent = p ? p.name : 'What do you want to work on?';
  sub.hidden = !p;
  if (!p) return;
  const files = p.files ? ` Every chat here can read its ${plural(p.files, 'file')}.` : '';
  sub.textContent = p.instructions ? `New chats here follow this project's instructions: “${p.instructions.replace(/\s+/g, ' ').slice(0, 120)}${p.instructions.length > 120 ? '…' : ''}”${files}`
    : files ? files.trim() : 'Chats you start here stay together. Add instructions or files to shape every answer in this project.';
}
function enterProject(id) { state.showArchived = false; setProject(id); newChat(); }
function leaveProject() { setProject(null); newChat(); }

function renderProjectsNav(nav, project, list) {
  if (project) {
    const back = el('<button class="proj-back"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" style="width:14px;height:14px"><path d="M15 18l-6-6 6-6"/></svg>All chats</button>');
    back.onclick = leaveProject; nav.append(back);
    const head = el('<div class="proj-head"><b></b><button class="link" data-edit>Edit</button></div>');
    head.querySelector('b').textContent = project.name;
    head.querySelector('[data-edit]').setAttribute('aria-label', `Edit project ${project.name}`);
    head.querySelector('[data-edit]').onclick = () => openProjectDialog(project);
    nav.append(head);
    if (!list.length) nav.append(el('<p class="side-empty">No chats yet. Anything you start here is kept in this project.</p>'));
    return;
  }
  const label = el('<div class="label with-add">Projects<button class="add" aria-label="New project" title="New project">+</button></div>');
  label.querySelector('.add').onclick = () => openProjectDialog();
  nav.append(label);
  if (!state.projects.length) nav.append(el('<p class="side-empty">Group related chats and give them shared instructions.</p>'));
  for (const p of state.projects) {
    const row = el(`<div class="conv project"><button class="conv-text" style="display:flex;align-items:center"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICON.folder}</svg><span></span></button><span class="count" aria-label="${plural(p.chats, 'chat')}">${p.chats || ''}</span></div>`);
    row.querySelector('span').textContent = p.name;
    row.onclick = () => enterProject(p.id);
    nav.append(row);
  }
}

let editingProject = null;
function openProjectDialog(p = null) {
  editingProject = p; const f = $('#project-form').elements;
  f.name.value = p?.name ?? ''; f.instructions.value = p?.instructions ?? '';
  $('#project-heading').textContent = p ? 'Edit project' : 'New project';
  $('#project-save').textContent = p ? 'Save' : 'Create project';
  $('#project-delete').hidden = !p;
  projectFiles = []; pendingFiles = []; renderProjectFiles();
  if (p?.files) api(`/api/projects/${p.id}/files`).then((r) => { if (editingProject === p) { projectFiles = r.files; renderProjectFiles(); } }, () => {});
  $('#project-dialog').showModal(); f.name.focus();
}

// Files: saved right away when editing; held until the project exists when creating.
let projectFiles = [], pendingFiles = [];
const fileInfo = (f) => (f.pages ? plural(f.pages, 'page') : f.chars !== undefined ? (f.chars < 1000 ? plural(f.chars, 'character') : `${fmt(Math.round(f.chars / 1000))}k characters`) : `${fmt(Math.max(1, Math.round(f.size / 1024)))} KB`);
function renderProjectFiles() {
  const list = $('#project-file-list'); list.innerHTML = '';
  for (const f of [...projectFiles, ...pendingFiles]) {
    const li = el('<li><div class="prompt-text"><b></b><span class="muted"></span></div><button type="button" class="link danger">Remove</button></li>');
    li.querySelector('b').textContent = f.name; li.querySelector('span').textContent = fileInfo(f);
    const rm = li.querySelector('button'); rm.setAttribute('aria-label', `Remove ${f.name}`);
    rm.onclick = async () => {
      if (!f.id) { pendingFiles = pendingFiles.filter((x) => x !== f); return renderProjectFiles(); }
      try { projectFiles = (await api(`/api/projects/${editingProject.id}/files/${f.id}`, undefined, 'DELETE')).files; renderProjectFiles(); toast(`Removed ${f.name}.`); loadConversations(); }
      catch (err) { toast(err.message); }
    };
    list.append(li);
  }
  list.hidden = !list.children.length;
}
async function uploadProjectFiles(projectId, docs) {
  let files = [];
  for (let i = 0; i < docs.length; i += 4) files = (await api(`/api/projects/${projectId}/files`, { files: docs.slice(i, i + 4).map(({ size, ...d }) => d) })).files;
  return files;
}
$('#project-file-input').onchange = async (e) => {
  const docs = (await Promise.all([...e.target.files].map((f) => readDoc(f)))).filter(Boolean);
  e.target.value = '';
  if (!docs.length) return;
  if (projectFiles.length + pendingFiles.length + docs.length > 10) return toast('A project can hold up to 10 files.');
  if (!editingProject) { pendingFiles.push(...docs); return renderProjectFiles(); }
  const label = $('.file-btn'); label.classList.add('busy');
  try { projectFiles = await uploadProjectFiles(editingProject.id, docs); renderProjectFiles(); toast(docs.length === 1 ? `Added ${docs[0].name}.` : `Added ${docs.length} files.`); loadConversations(); }
  catch (err) { toast(err.message); }
  finally { label.classList.remove('busy'); }
};
$('#project-form').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target.elements;
  const body = { name: f.name.value, instructions: f.instructions.value };
  try {
    const p = editingProject ? await api(`/api/projects/${editingProject.id}`, body, 'PUT') : await api('/api/projects', body);
    $('#project-dialog').close();
    if (editingProject) { toast('Project saved.'); await loadConversations(); renderEmptyTitle(); }
    else {
      let note = '';
      if (pendingFiles.length) { try { await uploadProjectFiles(p.id, pendingFiles); } catch (err) { note = ` ${err.message}`; } }
      await loadProjects(); enterProject(p.id); toast(`Created “${p.name}”.${note}`);
    }
  } catch (err) { toast(err.message); }
};
$('#project-delete').onclick = async () => {
  const p = editingProject;
  if (!confirm(`Delete the project “${p.name}”? Its ${plural(p.chats, 'chat')} ${p.chats === 1 ? 'is' : 'are'} kept and move to your main list.`)) return;
  try {
    await api(`/api/projects/${p.id}`, undefined, 'DELETE');
    $('#project-dialog').close(); if (state.project === p.id) setProject(null);
    await loadConversations(); toast(`Deleted “${p.name}”.`);
  } catch (err) { toast(err.message); }
};

function openMove(c) {
  const list = $('#move-list'); list.innerHTML = '';
  const opt = (label, projectId, icon) => {
    const b = el(`<button aria-current="${(c.projectId ?? null) === projectId}"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICON[icon]}</svg><span></span></button>`);
    b.querySelector('span').textContent = label;
    b.onclick = async () => {
      $('#move-dialog').close();
      if (projectId === 'new') return openProjectDialog();
      if ((c.projectId ?? null) === projectId) return;
      try {
        await api(`/api/conversations/${c.id}`, { projectId }, 'PATCH');
        const name = state.projects.find((p) => p.id === projectId)?.name;
        toast(name ? `Moved to “${name}”.` : 'Moved out of the project.');
        if (state.conversationId === c.id) setProject(projectId);
        loadConversations();
      } catch (err) { toast(err.message); }
    };
    list.append(b);
  };
  for (const p of state.projects) opt(p.name, p.id, 'folder');
  opt('No project', null, 'chat');
  opt('New project…', 'new', 'new');
  $('#move-dialog').showModal(); list.querySelector('[aria-current=true]')?.focus() ?? list.querySelector('button').focus();
}

// --- Saved prompts ---------------------------------------------------------------
// Typed "/" at the start of the message box lists them; Enter or Tab inserts one.
async function loadPrompts() {
  try { state.prompts = (await api('/api/prompts')).prompts; } catch { state.prompts ??= []; }
}
function insertPrompt(p, replace = false) {
  const cur = input.value.trimEnd();
  input.value = replace || !cur ? p.body : `${cur}\n\n${p.body}`;
  closeSlash(); autosize(); previewRoute(); if (state.view === 'chat') localStorage.sbDraft = input.value;
  input.focus(); input.setSelectionRange(input.value.length, input.value.length);
}
const slash = { items: [], active: 0 };
function closeSlash() { $('#slash').hidden = true; input.removeAttribute('aria-activedescendant'); }
function renderSlash() {
  const m = /^\/([^\n]{0,60})$/.exec(input.value);
  if (!m || !state.prompts) return closeSlash();
  const q = m[1].trim().toLowerCase();
  const hits = [];
  for (const p of state.prompts) { const s = palScore(p.title, q); if (s) hits.push({ ...s, p }); }
  hits.sort((a, b) => b.score - a.score);
  slash.items = [...hits.slice(0, 7).map((h) => ({ html: h.html, hint: h.p.body, run: () => insertPrompt(h.p, true) })),
    { html: state.prompts.length ? 'Manage prompts…' : 'Save your first prompt…', icon: 'gear', run: managePrompts }];
  slash.active = Math.min(slash.active, slash.items.length - 1);
  const box = $('#slash'); box.innerHTML = '';
  slash.items.forEach((it, i) => {
    const row = el(`<div class="pal-item" role="option" id="slash-${i}" aria-selected="${i === slash.active}"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICON[it.icon ?? 'prompt']}</svg><span class="pal-text">${it.html}${it.hint ? `<small>${esc(it.hint.replace(/\s+/g, ' ').slice(0, 90))}</small>` : ''}</span></div>`);
    row.onpointerdown = (e) => e.preventDefault(); // keep focus in the message box
    row.onclick = () => it.run();
    row.onpointermove = () => { if (slash.active !== i) { slash.active = i; renderSlash(); } };
    box.append(row);
  });
  box.hidden = false; input.setAttribute('aria-activedescendant', `slash-${slash.active}`);
}
function slashKey(e) {
  if ($('#slash').hidden) return false;
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step) { slash.active = (slash.active + step + slash.items.length) % slash.items.length; renderSlash(); $(`#slash-${slash.active}`)?.scrollIntoView({ block: 'nearest' }); }
  else if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing) || e.key === 'Tab') slash.items[slash.active]?.run();
  else if (e.key === 'Escape') { e.stopPropagation(); closeSlash(); }
  else return false;
  e.preventDefault(); return true;
}
input.addEventListener('blur', () => setTimeout(closeSlash, 0));
input.addEventListener('focus', renderSlash);
function managePrompts() {
  closeSlash(); const typed = /^\/(.*)$/.exec(input.value)?.[1].trim();
  if (typed !== undefined) { input.value = ''; autosize(); localStorage.removeItem('sbDraft'); }
  $('#open-settings').click();
  const title = $('#prompt-form [name=title]');
  if (typed && !state.prompts.some((p) => p.title.toLowerCase() === typed.toLowerCase())) title.value = typed;
  $('#prompts-section').scrollIntoView({ block: 'start' }); title.focus();
}

let editingPrompt = null;
function renderPromptList() {
  const list = $('#prompt-list'); list.innerHTML = '';
  for (const p of state.prompts ?? []) {
    const li = el(`<li><div class="prompt-text"><b></b><span class="muted"></span></div><button type="button" class="link" data-edit>Edit</button><button type="button" class="link danger" data-del>Delete</button></li>`);
    li.querySelector('b').textContent = p.title; li.querySelector('span').textContent = p.body.replace(/\s+/g, ' ');
    li.querySelector('[data-edit]').setAttribute('aria-label', `Edit ${p.title}`);
    li.querySelector('[data-del]').setAttribute('aria-label', `Delete ${p.title}`);
    li.querySelector('[data-edit]').onclick = () => {
      editingPrompt = p.id; const f = $('#prompt-form').elements; f.title.value = p.title; f.body.value = p.body;
      $('#prompt-save').textContent = 'Save changes'; $('#prompt-cancel').hidden = false; f.title.focus();
    };
    li.querySelector('[data-del]').onclick = async () => {
      try {
        await api(`/api/prompts/${p.id}`, undefined, 'DELETE');
        state.prompts = state.prompts.filter((x) => x.id !== p.id); if (editingPrompt === p.id) resetPromptForm();
        renderPromptList(); toast(`Deleted “${p.title}”.`); $('#prompt-form').elements.title.focus();
      } catch (err) { toast(err.message); }
    };
    list.append(li);
  }
  list.hidden = !list.children.length;
}
function resetPromptForm() {
  editingPrompt = null; $('#prompt-form').reset(); $('#prompt-save').textContent = 'Add prompt'; $('#prompt-cancel').hidden = true;
}
$('#prompt-cancel').onclick = resetPromptForm;
$('#prompt-form').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target.elements;
  try {
    const body = { title: f.title.value, body: f.body.value };
    const p = editingPrompt ? await api(`/api/prompts/${editingPrompt}`, body, 'PUT') : await api('/api/prompts', body);
    state.prompts = [...state.prompts.filter((x) => x.id !== p.id), p].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
    toast(editingPrompt ? 'Prompt saved.' : `Saved. Type /${p.title.split(' ')[0].toLowerCase()} to use it.`);
    resetPromptForm(); renderPromptList();
  } catch (err) { toast(err.message); }
};

// --- Command menu (⌘K) -------------------------------------------------------------
// One box for everything: actions, models and chats. Chats are searched by
// title and content on the server, as the sidebar search does.

const ICON = {
  new: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  compare: '<rect x="3" y="4" width="7" height="16" rx="2"/><rect x="14" y="4" width="7" height="16" rx="2"/>',
  model: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="9"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
  credit: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
  share: '<path d="M12 3v13M7 8l5-5 5 5"/><path d="M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/>',
  out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  ghost: '<path d="M12 3a7 7 0 0 0-7 7v10l2.3-1.7L9.7 20 12 18.3 14.3 20l2.4-1.7L19 20V10a7 7 0 0 0-7-7Z"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9"/><path d="M10 13h4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  prompt: '<path d="M4 17l6-6-6-6M12 19h8"/>',
  theme: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor"/>',
};
const pal = { items: [], active: 0, chats: null, timer: 0 };

// Rank a match: whole-string start, then a word start, then anywhere, then letters in order.
function palScore(text, q) {
  if (!q) return { score: 1, html: esc(text) };
  const t = text.toLowerCase(); const i = t.indexOf(q);
  if (i >= 0) {
    const score = i === 0 ? 4 : /\W/.test(t[i - 1]) ? 3 : 2;
    return { score, html: `${esc(text.slice(0, i))}<mark>${esc(text.slice(i, i + q.length))}</mark>${esc(text.slice(i + q.length))}` };
  }
  let html = ''; let k = 0;
  for (const ch of text) { if (k < q.length && ch.toLowerCase() === q[k]) { html += `<mark>${esc(ch)}</mark>`; k++; } else html += esc(ch); }
  return k === q.length ? { score: 1, html } : null;
}

function palCommands() {
  const cmds = [
    { group: 'Actions', icon: 'new', label: 'New chat', hint: '⌘J', run: newChat },
    ...(Recognition ? [{ group: 'Actions', icon: 'mic', label: 'Dictate a message', run: () => setTimeout(startDictation, 50) }] : []),
    { group: 'Actions', icon: 'ghost', label: state.temporary ? 'End temporary chat' : 'Start a temporary chat', run: toggleTemporary },
    { group: 'Actions', icon: 'folder', label: 'New project', run: () => openProjectDialog() },
    { group: 'Actions', icon: 'compare', label: 'Compare models', run: () => $('#open-compare').click() },
    { group: 'Actions', icon: 'model', label: 'Choose a model…', run: openPicker },
  ];
  if (state.view === 'chat' && state.conversationId) cmds.push({ group: 'Actions', icon: 'share', label: 'Share this chat', run: openShare });
  cmds.push(
    { group: 'Actions', icon: 'archive', label: 'Archived chats', run: () => { showArchived(true); $('#app').classList.add('nav-open'); } },
    { group: 'Actions', icon: 'gear', label: 'Settings', run: () => $('#open-settings').click() },
    { group: 'Actions', icon: 'credit', label: 'Usage & plans', run: openUsage },
    { group: 'Actions', icon: 'out', label: 'Sign out', run: () => $('#logout').click() },
    ...(state.projects ?? []).map((p) => ({ group: 'Projects', icon: 'folder', label: p.name, hint: plural(p.chats, 'chat'), run: () => enterProject(p.id) })),
    ...(state.prompts ?? []).map((p) => ({ group: 'Prompts', icon: 'prompt', label: p.title, run: () => insertPrompt(p) })),
    ...[['system', 'Match system theme'], ['light', 'Light theme'], ['dark', 'Dark theme']].map(([t, label]) =>
      ({ group: 'Appearance', icon: 'theme', label, hint: themeChoice() === t ? 'current' : '', run: () => chooseTheme(t) })),
    { group: 'Models', icon: 'model', label: 'Auto', hint: state.model === 'auto' ? 'current' : 'picks per message', run: () => choose('auto') },
  );
  for (const m of state.models.filter((x) => x.enabled)) {
    cmds.push({ group: 'Models', icon: 'model', label: m.label, hint: m.id === state.model ? 'current' : m.allowed ? PROVIDERS[m.provider]?.name : `${state.plans[m.tier]?.name ?? m.tier} plan`,
      run: () => (m.allowed ? choose(m.id) : (toast(`${m.label} is on the ${state.plans[m.tier].name} plan.`), openUsage())) });
  }
  return cmds;
}

function renderPalette() {
  const q = $('#pal-input').value.trim().toLowerCase();
  const found = [];
  for (const c of palCommands()) { const m = palScore(c.label, q); if (m) found.push({ ...c, ...m }); }
  // Without a query, actions come first and models wait to be searched for.
  const items = q ? found.sort((a, b) => b.score - a.score) : found.filter((c) => c.group === 'Actions');
  const chats = (q ? pal.chats ?? [] : (state.conversations ?? []).slice(0, 6)).map((c) => ({
    group: q ? 'Chats' : 'Recent chats', icon: 'chat', label: c.title, html: palScore(c.title, q)?.html ?? esc(c.title), hint: q && !palScore(c.title, q) ? c.snippet : '', run: () => openConversation(c.id),
  }));
  pal.items = q ? [...items.slice(0, 8), ...chats.slice(0, 8)] : [...items, ...chats];
  pal.active = Math.min(pal.active, Math.max(0, pal.items.length - 1));
  const list = $('#pal-list'); list.innerHTML = '';
  let group = '';
  pal.items.forEach((it, i) => {
    if (it.group !== group) { group = it.group; list.append(el(`<div class="pal-group" role="presentation">${group}</div>`)); }
    const row = el(`<div class="pal-item" role="option" id="pal-${i}" aria-selected="${i === pal.active}"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICON[it.icon]}</svg><span class="pal-text">${it.html}${it.hint ? `<small>${esc(it.hint)}</small>` : ''}</span></div>`);
    row.onpointermove = () => { if (pal.active !== i) palMove(i - pal.active); };
    row.onclick = () => palRun(i);
    list.append(row);
  });
  if (!pal.items.length) list.append(el(`<div class="pal-empty">${pal.chats === null && q ? 'Searching…' : 'Nothing matches'}</div>`));
  $('#pal-input').setAttribute('aria-activedescendant', pal.items.length ? `pal-${pal.active}` : '');
}

function palMove(by) {
  if (!pal.items.length) return;
  pal.active = (pal.active + by + pal.items.length) % pal.items.length;
  for (const r of $('#pal-list').querySelectorAll('.pal-item')) r.setAttribute('aria-selected', r.id === `pal-${pal.active}`);
  $(`#pal-${pal.active}`)?.scrollIntoView({ block: 'nearest' });
  $('#pal-input').setAttribute('aria-activedescendant', `pal-${pal.active}`);
}

function palRun(i) {
  const it = pal.items[i]; if (!it) return;
  $('#palette').close(); it.run();
}

function openPalette() {
  if ($('#palette').open) return $('#palette').close();
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  $('#pal-input').value = ''; pal.active = 0; pal.chats = null;
  renderPalette(); $('#palette').showModal(); $('#pal-input').focus();
}

$('#pal-input').oninput = () => {
  pal.active = 0; pal.chats = null; renderPalette();
  clearTimeout(pal.timer);
  const q = $('#pal-input').value.trim();
  if (!q) return;
  pal.timer = setTimeout(async () => {
    try {
      const list = await api(`/api/conversations?q=${encodeURIComponent(q)}`);
      if ($('#pal-input').value.trim() === q) { pal.chats = list; renderPalette(); }
    } catch { pal.chats = []; renderPalette(); }
  }, 120);
};
$('#pal-input').onkeydown = (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); palMove(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); palMove(-1); }
  else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); palRun(pal.active); }
};
$('#palette').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }); // click outside
$('#open-palette').onclick = () => { $('#app').classList.remove('nav-open'); openPalette(); };

// --- Keyboard + mobile ----------------------------------------------------------

document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  if (mod && e.key.toLowerCase() === 'j') { e.preventDefault(); newChat(); }
  if (e.key === 'Escape' && state.streaming) stopStreaming();
});
$('#menu').onclick = () => $('#app').classList.toggle('nav-open');
$('#app').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.classList.remove('nav-open'); });

// --- Boot ------------------------------------------------------------------------

async function boot() {
  const { models, plans } = await api('/api/models');
  state.models = models; state.plans = plans;
  if (state.model !== 'auto' && !modelById(state.model)?.allowed) state.model = 'auto';
  $('#auth').hidden = true; $('#app').hidden = false; orb();
  $('#demo-tag').hidden = models.every((m) => m.live || !m.enabled);
  renderAccount(); renderPill(); loadPrompts(); await loadConversations();
  const up = new URLSearchParams(location.search).get('upgraded');
  if (up) { toast(`Welcome to ${plans[up]?.name ?? up}. Your credits are topped up.`); history.replaceState(null, '', '/'); }
  if (localStorage.sbDraft && !input.value) { input.value = localStorage.sbDraft; autosize(); }
  input.focus();
}

// Say when the network goes and comes back; surface anything that slipped through.
addEventListener('offline', () => toast("You're offline."));
addEventListener('online', () => toast('Back online.'));
addEventListener('unhandledrejection', (e) => { if (e.reason?.name !== 'AbortError') toast(e.reason?.message || 'Something went wrong.'); });

function unreachable() {
  const n = el(`<section class="auth"><div class="auth-card"><div class="brand big"><span class="logo"></span>Switchboard</div>
    <p class="muted" style="margin-top:24px"></p><button class="primary">Try again</button></div></section>`);
  n.querySelector('p').textContent = navigator.onLine ? "Can't reach Switchboard right now." : "You're offline. Switchboard opens again as soon as you reconnect.";
  n.querySelector('button').onclick = () => location.reload();
  // Come back by ourselves once the server answers again, whether the network or the server was the problem.
  const back = () => location.reload();
  addEventListener('online', back, { once: true });
  setInterval(() => fetch('/healthz', { cache: 'no-store' }).then((r) => r.ok && back(), () => {}), 10_000);
  $('#auth').hidden = true; $('#app').hidden = true; document.body.append(n);
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

(async () => {
  if (resetToken) { $('#auth').hidden = false; orb(); return; } // a reset link always shows the reset form
  try { state.me = await api('/api/me'); }
  catch (e) { if (!e.status || e.status >= 500) return unreachable(); }
  if (!state.me) {
    $('#auth').hidden = false; orb();
    if (sessionStorage.sbExpired) { delete sessionStorage.sbExpired; setMode('login'); $('#auth-error').textContent = 'Your session ended. Sign in again.'; }
  } else {
    try { await boot(); } catch { return unreachable(); }
  }
  await verifyFromLink();
})();
