import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, rank, route } from '../src/router.ts';
import { catalog } from './helpers.ts';

const one = (content: string, images = false) => [{ role: 'user' as const, content, images: images ? [{ mediaType: 'image/png', data: '' }] : undefined }];

test('classifies intents', () => {
  assert.equal(classify(one('Fix this bug in my TypeScript function')).skill, 'code');
  assert.equal(classify(one('Prove that the square root of 2 is irrational, step by step')).skill, 'reasoning');
  assert.equal(classify(one('Write a short poem about autumn')).skill, 'creative');
  assert.equal(classify(one('hi!')).skill, 'quick');
  assert.equal(classify(one('x'.repeat(700_000))).skill, 'long');
});

test('quick questions go to fast, cheap models', () => {
  const r = route(catalog, one('hello'), 'balanced')!;
  assert.ok(r.model.speed >= 4 && r.model.price.out <= 3, r.model.id);
});

test('"best" picks a top-quality model for hard work', () => {
  const r = route(catalog, one('Refactor this Python class and add unit tests'), 'best')!;
  assert.equal(r.model.quality, 5);
  assert.ok(r.model.skills.includes('code'));
});

test('images exclude text-only models; huge prompts exclude small contexts', () => {
  assert.ok(rank(catalog, classify(one('what is this?', true))).every((m) => m.vision));
  assert.ok(rank(catalog, classify(one('x'.repeat(1_000_000)))).every((m) => m.context >= 300_000));
});

test('fit drops the oldest turns to fit a window, keeping the thread opening on a user turn', async () => {
  const { fit } = await import('../src/router.ts');
  const model = { ...catalog.find((m) => m.id === 'deepseek-chat')!, context: 10_000 };
  const big = 'x'.repeat(12_000); // ~3,000 tokens
  const msgs = [
    { role: 'user' as const, content: big }, { role: 'assistant' as const, content: big },
    { role: 'user' as const, content: big }, { role: 'assistant' as const, content: big },
    { role: 'user' as const, content: 'latest' },
  ];
  const r = fit(model, msgs, 1000) as any; // budget 8,000
  assert.equal(r.dropped, 2);
  assert.equal(r.messages[0].role, 'user');
  assert.equal(r.messages.at(-1).content, 'latest');
  assert.match((fit(model, [{ role: 'user', content: 'y'.repeat(40_000) }], 1000) as any).error, /too long for DeepSeek/);
});

test('fit hides earlier images from a model without vision, and refuses new ones', async () => {
  const { fit } = await import('../src/router.ts');
  const model = catalog.find((m) => m.id === 'deepseek-chat')!;
  const img = { mediaType: 'image/png', data: 'AAAA' };
  const r = fit(model, [{ role: 'user', content: 'look', images: [img] }, { role: 'assistant', content: 'a cat' }, { role: 'user', content: 'and?' }], 1000) as any;
  assert.equal(r.imagesHidden, 1);
  assert.equal(r.messages[0].images, undefined);
  assert.match(r.messages[0].content, /can't be shown to this model/);
  assert.match((fit(model, [{ role: 'user', content: 'look', images: [img] }], 1000) as any).error, /can't see images/);
});
