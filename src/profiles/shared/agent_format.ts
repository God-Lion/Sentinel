/**
 * The text format of an agent definition (`agents/<name>.md`): a `---` block of single-line `key: value` fields, then the
 * agent's instruction in Markdown. Pure (no file access), so the loader and the profile editor in the browser share one
 * reading of it, and what the editor writes is what the loader reads back.
 */

export interface AgentDefinition {
  /** Kebab-case identifier; also the file name (`<name>.md`). */
  name: string;
  description: string;
  tools: string[];
  /** `inherit` (default) resolves the configured provider model at load time; anything else is used as the model id. */
  model: string;
  /** Optional persona id whose generated instruction block is prepended to the body. */
  persona?: string;
  /** Markdown body: the agent's system instruction. */
  instruction: string;
}

/** Parses `---` delimited single-line `key: value` frontmatter followed by a Markdown body. */
export function parseAgentDefinition(source: string, file: string): AgentDefinition {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!match) throw new Error(`Agent definition ${file} is missing its --- frontmatter block`);

  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const idx = line.indexOf(':');
    if (idx < 1) throw new Error(`Agent definition ${file}: malformed frontmatter line "${line}"`);
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }

  for (const key of ['name', 'description', 'tools']) {
    if (!fields[key]) throw new Error(`Agent definition ${file}: frontmatter is missing "${key}"`);
  }

  return {
    name: fields.name,
    description: fields.description,
    tools: fields.tools.split(',').map((t) => t.trim()).filter(Boolean),
    model: fields.model || 'inherit',
    persona: fields.persona || undefined,
    instruction: match[2].trim(),
  };
}

const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, ' ').trim();

/**
 * Writes a definition in the format `parseAgentDefinition` reads. A field is one line, so line breaks in the description
 * or persona become spaces; an instruction may contain `---` lines, which the parser only looks for at the very start.
 */
export function formatAgentDefinition(def: AgentDefinition): string {
  const lines = [
    '---',
    `name: ${oneLine(def.name)}`,
    `description: ${oneLine(def.description)}`,
    `tools: ${def.tools.map((t) => oneLine(t)).filter(Boolean).join(', ')}`,
    `model: ${oneLine(def.model || 'inherit')}`,
  ];
  if (def.persona) lines.push(`persona: ${oneLine(def.persona)}`);
  lines.push('---', '', def.instruction.trim(), '');
  return lines.join('\n');
}
