import { openDb } from '../src/db.ts';
import { loadCatalog } from '../src/catalog.ts';
import { registryFrom } from '../src/providers/index.ts';
import { demoProvider } from '../src/providers/demo.ts';
import { signup } from '../src/auth.ts';
import { ProviderError, type Provider } from '../src/types.ts';
import type { Ctx } from '../src/gateway.ts';

export const catalog = loadCatalog();
const PROVIDERS = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'mistral'];

export function failing(id: string, status = 529): Provider {
  return { id, async *stream() { throw new ProviderError('overloaded', status); } };
}

export function setup(overrides: Provider[] = []) {
  const db = openDb(':memory:');
  const byId = new Map(PROVIDERS.map((p) => [p, demoProvider(p)] as [string, Provider]));
  for (const p of overrides) byId.set(p.id, p);
  const registry = registryFrom([...byId.values()]);
  const ctx: Ctx = { db, catalog, registry, maxTokens: 1024 };
  const user = signup(db, `u${Math.random()}@test.dev`, 'password123');
  return { db, ctx, registry, user };
}

export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []; for await (const x of it) out.push(x); return out;
}
