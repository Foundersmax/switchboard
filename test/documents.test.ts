import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanFiles, asText } from '../src/documents.ts';
import { classify, route } from '../src/router.ts';
import { openaiCompatibleProvider } from '../src/providers/openai.ts';
import { makePdf } from './pdf.ts';
import { catalog } from './helpers.ts';

test('extracts text and page count from PDFs; keeps text files as text', async () => {
  const [pdf, notes] = (await cleanFiles([
    { name: 'q3.pdf', mediaType: 'application/pdf', data: makePdf(['Revenue grew 40 percent', 'Churn fell to 2 percent']) },
    { name: 'notes.md', mediaType: 'text/markdown', text: '# Notes\nShip Friday' },
  ]))!;
  assert.equal(pdf.pages, 2);
  assert.equal(pdf.text, "Revenue grew 40 percent\n\nChurn fell to 2 percent");
  assert.ok(pdf.data);
  assert.deepEqual(notes, { name: 'notes.md', mediaType: 'text/markdown', text: '# Notes\nShip Friday' });
  assert.match(asText(pdf), /^<document name="q3.pdf" pages="2">/);
});

test('rejects broken PDFs, unsupported types and too many files', async () => {
  await assert.rejects(cleanFiles([{ name: 'x.pdf', mediaType: 'application/pdf', data: Buffer.from('not a pdf').toString('base64') }]), /valid PDF/);
  await assert.rejects(cleanFiles([{ name: 'x.exe', mediaType: 'application/octet-stream', text: 'MZ' }]), /only PDFs and text/);
  await assert.rejects(cleanFiles(Array(5).fill({ name: 'a.txt', mediaType: 'text/plain', text: 'a' })), /up to 4/);
});

test('a document question routes as analysis; a huge one needs a long-context model', () => {
  const doc = (chars: number) => [{ role: 'user' as const, content: 'thoughts?', files: [{ name: 'd.txt', mediaType: 'text/plain', text: 'x'.repeat(chars) }] }];
  assert.equal(classify(doc(1000)).skill, 'analysis');
  const r = route(catalog, doc(2_400_000))!; // ~600K tokens
  assert.ok(r.model.context >= 1_000_000, r.model.id);
});

test('OpenAI gets the PDF itself; OpenAI-compatible providers get its text', async () => {
  const files = await cleanFiles([{ name: 'q3.pdf', mediaType: 'application/pdf', data: makePdf(['Revenue grew 40 percent']) }]);
  const sent: Record<string, any> = {};
  for (const id of ['openai', 'xai']) {
    // Capture the request body instead of sending it (the SDK picks up fetch when created).
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_u: any, init: any) => { sent[id] = JSON.parse(init.body); throw new Error('captured'); }) as any;
    const p = openaiCompatibleProvider(id, 'test-key', 'http://127.0.0.1:9');
    try { for await (const _ of p.stream({ model: catalog[0], messages: [{ role: 'user', content: 'Summarise', files }], maxTokens: 100 })); } catch {}
    finally { globalThis.fetch = orig; }
  }
  const oa = sent.openai.messages[0].content;
  assert.equal(oa[0].type, 'file');
  assert.match(oa[0].file.file_data, /^data:application\/pdf;base64,/);
  const xa = sent.xai.messages[0].content;
  assert.equal(typeof xa, 'string');
  assert.match(xa, /<document name="q3.pdf" pages="1">\nRevenue grew 40 percent/);
});

test('Claude and Gemini get the PDF itself; text files go in as text', async () => {
  const { anthropicProvider } = await import('../src/providers/anthropic.ts');
  const { googleProvider } = await import('../src/providers/google.ts');
  const files = await cleanFiles([
    { name: 'q3.pdf', mediaType: 'application/pdf', data: makePdf(['Revenue grew 40 percent']) },
    { name: 'notes.txt', mediaType: 'text/plain', text: 'Ship Friday' },
  ]);
  const capture = async (make: () => any, model: any) => {
    let body: any;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_u: any, init: any) => { body = JSON.parse(init.body); throw new Error('captured'); }) as any;
    try { for await (const _ of make().stream({ model, messages: [{ role: 'user', content: 'Summarise', files }], maxTokens: 100 })); } catch {}
    finally { globalThis.fetch = orig; }
    return body;
  };
  const claude = await capture(() => anthropicProvider('test-key'), catalog.find((m) => m.id === 'claude-haiku-5-5'));
  const [pdfBlock, txtBlock] = claude.messages[0].content;
  assert.deepEqual([pdfBlock.type, pdfBlock.source.type, pdfBlock.source.media_type, pdfBlock.title], ['document', 'base64', 'application/pdf', 'q3.pdf']);
  assert.deepEqual([txtBlock.type, txtBlock.source.type, txtBlock.source.data], ['document', 'text', 'Ship Friday']);

  const gemini = await capture(() => googleProvider('test-key'), catalog.find((m) => m.id === 'gemini-3.8-flash'));
  const parts = gemini.contents[0].parts;
  assert.equal(parts[0].inlineData.mimeType, 'application/pdf');
  assert.match(parts[1].text, /<document name="notes.txt">\nShip Friday/);
});
