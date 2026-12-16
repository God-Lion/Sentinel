/**
 * Predefined memory categories and category management.
 */

import { validateCategoryName } from './sanitize.js';
import type { ImportanceLevel, MemoryType } from './types.js';

export const PREDEFINED_CATEGORIES: Record<string, string> = {
  personal: 'Personal life, family, relationships, life events',
  preferences: 'Likes, dislikes, style, communication preferences',
  health: 'Physical, mental, medical, fitness, diet',
  work: 'Job, career, professional, colleagues',
  technical: 'Tools, languages, infrastructure, patterns, debugging',
  finance: 'Money, investments, billing, expenses',
  home: 'House, apartment, appliances, maintenance, repairs',
  vehicles: 'Cars, bikes, maintenance history, insurance',
  travel: 'Trips, places, itineraries, transportation',
  entertainment: 'Movies, music, books, games, hobbies',
  goals: 'Objectives, plans, ambitions, deadlines',
  decisions: 'Conclusions, choices made, reasoning, trade-offs',
  project: 'Project-specific memories (use project:<name> format)',
};

export const VALID_MEMORY_TYPES: readonly MemoryType[] = [
  'preference',
  'fact',
  'episodic',
  'procedural',
  'context',
];

export const IMPORTANCE_WEIGHTS: Record<ImportanceLevel, number> = {
  low: 0.1,
  normal: 0.4,
  high: 0.7,
  critical: 1.0,
};

export function importanceLevelsAtOrAbove(minLevel: ImportanceLevel | string): ImportanceLevel[] {
  const minWeight = IMPORTANCE_WEIGHTS[minLevel as ImportanceLevel] ?? 0.4;
  return (Object.keys(IMPORTANCE_WEIGHTS) as ImportanceLevel[]).filter(
    (level) => IMPORTANCE_WEIGHTS[level] >= minWeight
  );
}

export function isValidCategory(cat: string): boolean {
  try {
    validateCategories([cat]);
    return true;
  } catch {
    return false;
  }
}

export function validateCategories(categories: string[]): string[] {
  const validated: string[] = [];
  const validKeys = Object.keys(PREDEFINED_CATEGORIES);

  for (let cat of categories) {
    cat = cat.trim().toLowerCase();
    if (!cat) continue;

    if (cat.includes(':')) {
      const colonIdx = cat.indexOf(':');
      const prefix = cat.slice(0, colonIdx);
      const name = cat.slice(colonIdx + 1);

      if (!PREDEFINED_CATEGORIES[prefix]) {
        throw new Error(
          `Unknown category prefix '${prefix}' in '${cat}'. Valid prefixes: ${validKeys.sort().join(', ')}`
        );
      }
      validateCategoryName(name);
      validated.push(cat);
    } else if (PREDEFINED_CATEGORIES[cat]) {
      validated.push(cat);
    } else {
      throw new Error(
        `Unknown category '${cat}'. Valid categories: ${validKeys.sort().join(', ')}`
      );
    }
  }

  return validated;
}

export function validateMemoryType(memoryType: string): MemoryType {
  const normalized = memoryType.trim().toLowerCase() as MemoryType;
  if (!VALID_MEMORY_TYPES.includes(normalized)) {
    throw new Error(
      `Unknown memory_type '${memoryType}'. Valid types: ${VALID_MEMORY_TYPES.join(', ')}`
    );
  }
  return normalized;
}

export function validateImportance(importance: string): ImportanceLevel {
  const normalized = importance.trim().toLowerCase() as ImportanceLevel;
  if (!(normalized in IMPORTANCE_WEIGHTS)) {
    throw new Error(
      `Unknown importance '${importance}'. Valid levels: ${Object.keys(IMPORTANCE_WEIGHTS).join(', ')}`
    );
  }
  return normalized;
}

export function matchesCategoryFilter(
  memoryCategories: string[] = [],
  filterCategories: string[] = []
): boolean {
  if (!filterCategories || filterCategories.length === 0) {
    return true;
  }

  for (const fcRaw of filterCategories) {
    const fc = fcRaw.toLowerCase();
    for (const mcRaw of memoryCategories) {
      const mc = mcRaw.toLowerCase();
      if (fc === mc) return true;
      if (!fc.includes(':') && mc.startsWith(fc + ':')) return true;
    }
  }
  return false;
}

export function countCategories(
  memories: Array<{ metadata?: { categories?: string[] } }>
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of Object.keys(PREDEFINED_CATEGORIES)) {
    counts[key] = 0;
  }

  for (const mem of memories) {
    const cats = mem.metadata?.categories || [];
    for (const cat of cats) {
      const lower = cat.toLowerCase();
      counts[lower] = (counts[lower] || 0) + 1;
      if (lower.includes(':')) {
        const prefix = lower.split(':')[0];
        if (prefix in counts) {
          counts[prefix] = (counts[prefix] || 0) + 1;
        }
      }
    }
  }

  return counts;
}

