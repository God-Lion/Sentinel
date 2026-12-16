/**
 * Personas of a profile. A persona (an executive, a security role, a delivery agent, with the SLA targets that role is
 * held to) is data, one `personas/<id>.yaml` file in the profile's folder, like an agent is `agents/<name>.md`. A profile
 * that has no `personas/` folder simply has none: personas are optional, and so is an agent's `persona:` key.
 *
 * `loadPersonas` reads and validates the folder; `PersonaRegistry` is what an application holds and what its agents, its
 * workflows' `sla` steps and the governance screen read. Reads files, so server side only: the browser uses `sla.ts`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { envInt } from '../config/env.js';
import { evaluatePersonaTargets, renderPersonaSystemPrompt } from './sla.js';
import type { EnterprisePersona, PersonaCategory, PersonaComplianceReport } from './types.js';

export const PERSONA_ID_PATTERN = /^[A-Z][A-Z0-9_]{1,39}$/;
/** The largest `personas/<id>.yaml` read (`PIPELINE_MAX_PERSONA_BYTES`). */
const MAX_PERSONA_BYTES = envInt('PIPELINE_MAX_PERSONA_BYTES', 64 * 1024);
/** How many personas one profile may hold (`PIPELINE_MAX_PERSONAS`). */
const MAX_PERSONAS = envInt('PIPELINE_MAX_PERSONAS', 100);

const Text = z.string().trim().min(1).max(1000);
const TextList = z.array(Text).max(30);

export const SlaTargetSchema = z.strictObject({
  metricKey: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/, 'must be snake_case'),
  metricName: Text,
  targetValue: z.number().finite(),
  operator: z.enum(['<=', '>=', '==', '<', '>']),
  unit: z.enum(['percentage', 'seconds', 'minutes', 'hours', 'days', 'count', 'ratio']),
  enforcementLevel: z.enum(['HARD_GATE', 'WARNING', 'MONITORING']),
  remedialAction: Text,
});

/** What a `personas/<id>.yaml` holds. */
export const PersonaSchema = z.strictObject({
  id: z.string().regex(PERSONA_ID_PATTERN, 'must be UPPER_SNAKE_CASE (2-40 chars, starting with a letter)'),
  name: Text,
  title: Text,
  category: z.string().regex(/^[A-Z][A-Z0-9_]{0,39}$/, 'must be UPPER_SNAKE_CASE'),
  roleSummary: Text,
  dailyGoals: TextList,
  painPoints: TextList,
  coreCapabilities: TextList,
  primarySystems: TextList,
  slaTargets: z.array(SlaTargetSchema).max(30),
});

/** The file a persona lives in: `CISO` is `ciso.yaml`, `PARTNER_CTO` is `partner-cto.yaml`. */
export const personaFileName = (id: string): string => `${id.toLowerCase().replace(/_/g, '-')}.yaml`;

export class PersonaRegistry {
  private readonly byId = new Map<string, EnterprisePersona>();

  constructor(personas: Iterable<EnterprisePersona> = []) {
    for (const persona of personas) {
      if (this.byId.has(persona.id)) throw new Error(`Persona "${persona.id}" is defined twice`);
      this.byId.set(persona.id, persona);
    }
  }

  get size(): number {
    return this.byId.size;
  }

  has(id: string): boolean {
    return this.byId.has(id.toUpperCase());
  }

  /** Throws when the profile has no such persona. */
  get(id: string): EnterprisePersona {
    const persona = this.byId.get(id.toUpperCase());
    if (!persona) {
      throw new Error(
        `Persona '${id}' is not defined by this profile (it has: ${[...this.byId.keys()].join(', ') || 'none'}). Add personas/${personaFileName(id.toUpperCase())}.`
      );
    }
    return persona;
  }

  list(): EnterprisePersona[] {
    return [...this.byId.values()];
  }

  byCategory(category: PersonaCategory): EnterprisePersona[] {
    return this.list().filter((p) => p.category === category);
  }

  /** The instruction block that makes an agent act as the persona, with its goals, pain points and exact SLA targets. */
  instruction(id: string, customInstruction?: string): string {
    return renderPersonaSystemPrompt(this.get(id), customInstruction);
  }

  /** Evaluates observed runtime metrics against the persona's SLA guardrails. */
  evaluate(id: string, observedMetrics: Record<string, number>): PersonaComplianceReport {
    return evaluatePersonaTargets(this.get(id), observedMetrics);
  }
}

/** A profile without personas. */
export const NO_PERSONAS: PersonaRegistry = new PersonaRegistry();

/** Reads one persona file. Throws with the file named when it is not valid. */
export function readPersonaFile(file: string): EnterprisePersona {
  const size = statSync(file).size;
  if (size > MAX_PERSONA_BYTES) throw new Error(`${file} is ${size} bytes; the limit is ${MAX_PERSONA_BYTES}`);
  let doc: unknown;
  try {
    doc = parse(readFileSync(file, 'utf8'), { maxAliasCount: 20 });
  } catch (err) {
    throw new Error(`${file} is not valid YAML: ${(err as Error).message}`);
  }
  const parsed = PersonaSchema.safeParse(doc ?? {});
  if (!parsed.success) {
    throw new Error(`${file}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  const expected = personaFileName(parsed.data.id);
  if (!file.replace(/\\/g, '/').endsWith(`/${expected}`)) {
    throw new Error(`${file}: persona "${parsed.data.id}" must live in a file called ${expected}`);
  }
  return parsed.data;
}

/** Loads every `*.yaml` of a folder. No folder (or none given) means no personas. Throws on the first broken file. */
export function loadPersonas(dir: string | undefined): PersonaRegistry {
  if (!dir || !existsSync(dir)) return NO_PERSONAS;
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.yaml') && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
  if (files.length > MAX_PERSONAS) throw new Error(`${dir} holds ${files.length} personas; the limit is ${MAX_PERSONAS}`);
  return new PersonaRegistry(files.map((name) => readPersonaFile(join(dir, name))));
}
