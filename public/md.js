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
// --- Code highlighting ------------------------------------------------------------
// One pass over the source with a sticky regex per language family. Output is
// escaped text in <span class="t-…"> wrappers: keywords, strings, comments,
// numbers, function names and types. Unknown languages get strings and numbers.

const ALIAS = { javascript: 'js', jsx: 'js', mjs: 'js', ts: 'js', tsx: 'js', typescript: 'js', node: 'js', json: 'js',
  python: 'py', py3: 'py', golang: 'go', rs: 'rust', 'c++': 'c', cpp: 'c', h: 'c', hpp: 'c', cs: 'c', csharp: 'c', java: 'c', kotlin: 'c', kt: 'c', swift: 'c', php: 'c', scala: 'c', dart: 'c',
  rb: 'ruby', shell: 'sh', bash: 'sh', zsh: 'sh', console: 'sh', yml: 'yaml', postgres: 'sql', postgresql: 'sql', mysql: 'sql', sqlite: 'sql', scss: 'css', html: 'xml', svg: 'xml', vue: 'xml', toml: 'yaml', dockerfile: 'sh' };
const KW = {
  js: 'async await break case catch class const continue debugger default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while with yield as interface type enum implements readonly declare keyof',
  py: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return self True try while with yield match case',
  go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false',
  rust: 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while Some None Ok Err',
  c: 'auto break case catch char class const continue default delete do double else enum extern false final float for fun func goto if import include int interface let long namespace new null nullptr override package private protected public return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using val var virtual void volatile while bool string',
  ruby: 'begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require attr_accessor',
  sh: 'if then else elif fi for while until do done case esac function in return local export echo exit set unset source cd sudo',
  sql: 'select from where and or not insert into values update set delete create table index drop alter add primary key foreign references join left right inner outer on group by order having limit offset as distinct union all null is in like between exists case when then else end returning with default unique',
  css: 'important media supports keyframes import from to',
  yaml: 'true false null yes no on off',
};
const KWSET = Object.fromEntries(Object.entries(KW).map(([k, v]) => [k, new Set(v.split(' '))]));
const STR = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const NUM = String.raw`\b(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)\b`;
const SLASH = String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/`;
const RULES = {
  js: [SLASH, STR + String.raw`|\`(?:[^\`\\]|\\.)*\``],
  py: [String.raw`#[^\n]*`, String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''|[rbfu]?(?:` + STR + ')'],
  go: [SLASH, STR + '|`[^`]*`'],
  rust: [SLASH, STR],
  c: [SLASH + String.raw`|^[ \t]*#[ \t]*\w+`, STR],
  ruby: [String.raw`#[^\n]*`, STR],
  sh: [String.raw`(?:^|(?<=\s))#[^\n]*`, STR],
  sql: [String.raw`--[^\n]*|\/\*[\s\S]*?\*\/`, STR],
  css: [String.raw`\/\*[\s\S]*?\*\/`, STR],
  yaml: [String.raw`(?:^|(?<=\s))#[^\n]*`, STR],
  xml: [String.raw`<!--[\s\S]*?-->`, STR],
};
const RX = {};
function lexer(lang) {
  if (RX[lang]) return RX[lang];
  const [com, str] = RULES[lang] ?? ['(?!)', STR];
  const tag = lang === 'xml' ? String.raw`|(<\/?[\w:-]+|\/?>)` : '|((?!))';
  return (RX[lang] = new RegExp(`(${com})|(${str})|(${NUM})|([A-Za-z_$][\\w$]*)(?=\\s*\\()|([A-Za-z_$][\\w$-]*)${tag}`, 'gm'));
}
export function highlight(code, lang) {
  if (code.length > 60000) return esc(code); // very long blocks stay plain
  const rx = lexer(lang); const kw = KWSET[lang]; let out = ''; let last = 0;
  const span = (c, t) => `<span class="t-${c}">${esc(t)}</span>`;
  rx.lastIndex = 0;
  for (let m; (m = rx.exec(code));) {
    if (!m[0]) { rx.lastIndex++; continue; }
    out += esc(code.slice(last, m.index)); last = rx.lastIndex;
    const [all, com, str, num, fn, word, tag] = m;
    if (com) out += lang === 'c' && /^\s*#/.test(com) ? span('kw', com) : span('com', com);
    else if (str) out += span('str', str);
    else if (num) out += span('num', num);
    else if (fn) out += kw?.has(fn) ? span('kw', fn) : span('fn', fn);
    else if (tag) out += span('kw', tag);
    else if (kw && (kw.has(word) || (lang === 'sql' && kw.has(word.toLowerCase())))) out += span('kw', word);
    else if (/^[A-Z][a-z]\w*$/.test(word) && lang !== 'sql' && lang !== 'yaml') out += span('ty', word);
    else out += esc(all);
  }
  return out + esc(code.slice(last));
}

export function md(src) {
  const out = []; const parts = src.split(/```/);
  parts.forEach((part, idx) => {
    if (idx % 2) {
      const nl = part.indexOf('\n'); const code = (nl >= 0 ? part.slice(nl + 1) : part).replace(/\n$/, '');
      const label = (nl >= 0 ? part.slice(0, nl) : '').trim().split(/\s/)[0].toLowerCase();
      out.push(`<div class="codeblock"><div class="code-head"><span>${esc(label || 'code')}</span><button class="copy">Copy</button></div><pre tabindex="0"><code>${highlight(code, ALIAS[label] ?? label)}</code></pre></div>`);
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
