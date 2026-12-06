// Markdown for chat messages: escape first, then a safe subset. Shared by the app and share pages.

export const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_]+)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}
export function md(src) {
  const out = []; const parts = src.split(/```/);
  parts.forEach((part, idx) => {
    if (idx % 2) {
      const nl = part.indexOf('\n'); const code = nl >= 0 ? part.slice(nl + 1) : part;
      out.push(`<pre><button class="copy">Copy</button><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
      return;
    }
    let list = null;
    const flush = () => { if (list) { out.push(`<${list.t}>${list.items.map((i) => `<li>${i}</li>`).join('')}</${list.t}>`); list = null; } };
    let para = [];
    const flushP = () => { if (para.length) { out.push(`<p>${para.join('<br>')}</p>`); para = []; } };
    for (const raw of part.split('\n')) {
      const line = esc(raw);
      const h = line.match(/^(#{1,3})\s+(.*)/);
      const ul = line.match(/^\s*[-*•]\s+(.*)/);
      const ol = line.match(/^\s*\d+[.)]\s+(.*)/);
      if (h) { flushP(); flush(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); }
      else if (ul || ol) {
        flushP(); const t = ul ? 'ul' : 'ol';
        if (list?.t !== t) { flush(); list = { t, items: [] }; }
        list.items.push(inline((ul || ol)[1]));
      } else if (line.startsWith('&gt; ')) { flushP(); flush(); out.push(`<blockquote>${inline(line.slice(5))}</blockquote>`); }
      else if (!line.trim()) { flushP(); flush(); }
      else { flush(); para.push(inline(line)); }
    }
    flushP(); flush();
  });
  return out.join('');
}
