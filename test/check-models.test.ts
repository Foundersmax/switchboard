import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkModels } from '../src/check-models.ts';
import { registryFrom } from '../src/providers/index.ts';
import { demoProvider } from '../src/providers/demo.ts';
import { ProviderError, type Provider } from '../src/types.ts';
import { catalog } from './helpers.ts';

const lister = (id: string, models: string[] | Error): Provider => ({
  ...demoProvider(id),
  listModels: async () => { if (models instanceof Error) throw models; return models; },
});

test('reports missing, extra and unreachable models per provider', async () => {
  const reports = await checkModels(catalog, registryFrom([
    lister('anthropic', ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-5']),
    lister('openai', ['gpt-6.2-sol']),
    lister('google', new ProviderError('bad key', 401)),
  ]));
  const by = Object.fromEntries(reports.map((r) => [r.provider, r]));
  assert.equal(by.anthropic.status, 'ok');
  assert.deepEqual(by.anthropic.unlisted, ['claude-opus-5']);
  assert.equal(by.openai.status, 'missing');
  assert.deepEqual(by.openai.missing, ['gpt-6.2-astra']);
  assert.equal(by.google.status, 'error');
  assert.equal(by.xai.status, 'no-key');
});
