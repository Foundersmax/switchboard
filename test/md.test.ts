import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore: plain browser module
import { md, highlight } from '../public/md.js';

test('code blocks get a language label, a copy button and highlighting', () => {
  const html = md('```python\ndef f(x):\n    return "hi"  # done\n```');
  assert.match(html, /<div class="code-head"><span>python<\/span><button class="copy"/);
  assert.match(html, /<span class="t-kw">def<\/span> <span class="t-fn">f<\/span>/);
  assert.match(html, /<span class="t-str">&quot;hi&quot;<\/span>/);
  assert.match(html, /<span class="t-com"># done<\/span>/);
  assert.match(md('```\nplain\n```'), /<span>code<\/span>/);
});

test('highlighting never lets markup through', () => {
  for (const lang of ['js', 'py', 'xml', 'sql', 'nope', '']) {
    const out = highlight('<script>alert("x")</script> // <img src=x onerror=1>', lang);
    assert.doesNotMatch(out, /<script|<img/, lang);
    assert.equal(out.replace(/<\/?span[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'"),
      '<script>alert("x")</script> // <img src=x onerror=1>', lang);
  }
});

test('languages are recognised by their usual names', () => {
  assert.match(highlight('const a = 1', 'js'), /t-kw">const/);
  assert.match(md('```ts\nconst a = 1\n```'), /t-kw">const/);
  assert.match(md('```SQL\nselect 1\n```'), /t-kw">select/);
  assert.match(md('```bash\necho "#not a comment" # but this is\n```'), /t-str">&quot;#not a comment&quot;<\/span> <span class="t-com"># but this is/);
  assert.match(highlight('return 1', 'unknown'), /^return <span class="t-num">1<\/span>$/);
});
