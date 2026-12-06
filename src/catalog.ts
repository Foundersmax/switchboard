import { readFileSync } from 'node:fs';
import type { Model, Tier } from './types.ts';

const TIER_RANK: Record<Tier, number> = { free: 0, pro: 1, max: 2 };

export function loadCatalog(path = new URL('../models.json', import.meta.url)): Model[] {
  return JSON.parse(readFileSync(path, 'utf8')).models;
}

export const tierAllows = (plan: Tier, model: Model) => TIER_RANK[plan] >= TIER_RANK[model.tier];
