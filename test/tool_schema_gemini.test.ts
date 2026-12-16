import { FunctionTool } from '@google/adk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { APP_TOOLS } from '../src/core/app/agent_setup.js';

/**
 * Gemini's function-calling schema takes string-only enums, so a numeric `enum` (what `z.union([z.literal(1), z.literal(2)])` becomes)
 * makes the whole request a 400 and takes every agent that lists the tool down with it:
 * "tools[0].function_declarations[12].parameters.properties[3].value.any_of[0].enum[0] (TYPE_STRING), 1".
 */
function numericEnums(node: unknown, path: string, found: string[]): string[] {
  if (Array.isArray(node)) node.forEach((v, i) => numericEnums(v, `${path}[${i}]`, found));
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'enum' || key === 'enum_') && Array.isArray(value) && value.some((v) => typeof v !== 'string')) found.push(`${path}.${key}`);
      numericEnums(value, `${path}.${key}`, found);
    }
  }
  return found;
}

describe('every shared tool declares a schema Gemini accepts', () => {
  it('has no non-string enum values', () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const tool of APP_TOOLS) {
      const declaration = (tool as any)._getDeclaration?.();
      if (!declaration) continue;
      scanned++;
      offenders.push(...numericEnums(declaration, declaration.name, []));
    }
    expect(scanned).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
  });

  it('would notice the union-of-number-literals that broke profiles_arbitrate', () => {
    const bad = new FunctionTool({
      name: 'bad',
      description: 'x',
      parameters: z.object({ rounds: z.union([z.literal(1), z.literal(2)]).optional() }),
      execute: async () => ({}),
    });
    expect(numericEnums((bad as any)._getDeclaration(), 'bad', [])).not.toEqual([]);
  });
});
