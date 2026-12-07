// Read-only view of a shared chat.
import { esc, md } from './md.js';

const COLORS = { anthropic: '#d97757', openai: '#10a37f', google: '#4285f4', xai: '#e8e8e8', deepseek: '#4d6bfe', mistral: '#fa520f' };
const $ = (s) => document.querySelector(s);
const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };

const token = location.pathname.split('/').pop();
const res = await fetch(`/api/shared/${encodeURIComponent(token)}`);
const data = await res.json().catch(() => ({}));
if (!res.ok) {
  $('#title').textContent = 'Link not available';
  $('#meta').textContent = data.error ?? 'Something went wrong.';
} else {
  document.title = `${data.title} · Switchboard`;
  $('#title').textContent = data.title;
  const models = [...new Set(data.messages.filter((m) => m.model).map((m) => m.model.label))];
  $('#meta').textContent = `Shared ${new Date(data.shared).toLocaleDateString()}${models.length ? ` · ${models.join(', ')}` : ''}`;
  for (const m of data.messages) {
    if (m.role === 'user') {
      const node = el('<div class="msg user"></div>');
      const extras = [...(m.images ? [`${m.images} image${m.images > 1 ? 's' : ''}`] : []), ...m.files.map((f) => f.name)];
      if (extras.length) node.append(el(`<div class="imgs">${extras.map((x) => `📎 ${esc(x)}`).join(' ')}</div>`));
      node.append(Object.assign(document.createElement('span'), { className: 'text', textContent: m.content }));
      $('#messages').append(node);
    } else {
      const node = el(`<div class="msg ai"><div class="who"><span class="badge-dot" style="background:${COLORS[m.model?.provider] ?? '#888'}"></span><b></b></div><div class="body">${md(m.content)}</div></div>`);
      node.querySelector('b').textContent = m.model?.label ?? 'Assistant';
      $('#messages').append(node);
    }
  }
  $('#foot').hidden = false;
}

document.addEventListener('click', (e) => {
  if (e.target.matches('.code-head .copy')) { navigator.clipboard.writeText(e.target.closest('.codeblock').querySelector('code').textContent); e.target.textContent = 'Copied'; setTimeout(() => (e.target.textContent = 'Copy'), 1200); }
});
