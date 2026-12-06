// Checks models.json against what each provider says your API key can use.
// Run with: npm run check-models   (reads keys from .env)

import { loadCatalog } from './catalog.ts';
import { buildRegistry, type Registry } from './providers/index.ts';
import type { Model } from './types.ts';

export interface ProviderReport {
  provider: string;
  status: 'ok' | 'missing' | 'no-key' | 'error';
  missing: string[];       // in models.json, not offered to this key
  unlisted: string[];      // offered, not in models.json (possible newer models)
  error?: string;
}

export async function checkModels(catalog: Model[], registry: Registry): Promise<ProviderReport[]> {
  const providers = [...new Set(catalog.map((m) => m.provider))];
  return Promise.all(providers.map(async (provider): Promise<ProviderReport> => {
    const p = registry.get(provider);
    const wanted = catalog.filter((m) => m.provider === provider).map((m) => m.id);
    if (!p || !registry.live(provider) || !p.listModels) return { provider, status: 'no-key', missing: [], unlisted: [] };
    try {
      const offered = new Set(await p.listModels());
      const missing = wanted.filter((id) => !offered.has(id));
      const unlisted = [...offered].filter((id) => !wanted.includes(id)).sort();
      return { provider, status: missing.length ? 'missing' : 'ok', missing, unlisted };
    } catch (e) {
      return { provider, status: 'error', missing: [], unlisted: [], error: (e as Error).message };
    }
  }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const reports = await checkModels(loadCatalog(), buildRegistry(process.env, false));
  const mark = { ok: '✓', missing: '✗', 'no-key': '–', error: '!' };
  for (const r of reports) {
    const line = { ok: 'all models available', missing: `not available: ${r.missing.join(', ')}`, 'no-key': 'no API key set, skipped', error: `could not list models: ${r.error}` }[r.status];
    console.log(`${mark[r.status]} ${r.provider.padEnd(10)} ${line}`);
    if (r.unlisted.length) console.log(`  also offered (not in models.json): ${r.unlisted.slice(0, 15).join(', ')}${r.unlisted.length > 15 ? ', …' : ''}`);
  }
  process.exitCode = reports.some((r) => r.status === 'missing' || r.status === 'error') ? 1 : 0;
}
