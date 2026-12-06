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
