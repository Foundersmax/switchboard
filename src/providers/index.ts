import type { Provider } from '../types.ts';
import { anthropicProvider } from './anthropic.ts';
import { openaiCompatibleProvider } from './openai.ts';
import { googleProvider } from './google.ts';
import { demoProvider } from './demo.ts';

const FACTORIES: Record<string, { env: string; make: (key: string) => Provider }> = {
  anthropic: { env: 'ANTHROPIC_API_KEY', make: (k) => anthropicProvider(k) },
  openai:    { env: 'OPENAI_API_KEY',    make: (k) => openaiCompatibleProvider('openai', k) },
  google:    { env: 'GEMINI_API_KEY',    make: (k) => googleProvider(k) },
  xai:       { env: 'XAI_API_KEY',       make: (k) => openaiCompatibleProvider('xai', k, 'https://api.x.ai/v1') },
  deepseek:  { env: 'DEEPSEEK_API_KEY',  make: (k) => openaiCompatibleProvider('deepseek', k, 'https://api.deepseek.com') },
  mistral:   { env: 'MISTRAL_API_KEY',   make: (k) => openaiCompatibleProvider('mistral', k, 'https://api.mistral.ai/v1') },
};

/** Environment variables that hold provider API keys. */
export const PROVIDER_KEYS = Object.values(FACTORIES).map((f) => f.env);

export interface Registry { get(id: string): Provider | undefined; live(id: string): boolean }

/** Live provider where a key is set; demo stand-in otherwise (if demo is on). */
export function buildRegistry(env: NodeJS.ProcessEnv, demo: boolean): Registry {
  const map = new Map<string, Provider>();
  const live = new Set<string>();
  for (const [id, f] of Object.entries(FACTORIES)) {
    const key = env[f.env];
    if (key) { map.set(id, f.make(key)); live.add(id); }
    else if (demo) map.set(id, demoProvider(id));
  }
  return { get: (id) => map.get(id), live: (id) => live.has(id) };
}

export function registryFrom(providers: Provider[]): Registry {
  const map = new Map(providers.map((p) => [p.id, p]));
  return { get: (id) => map.get(id), live: () => true };
}
