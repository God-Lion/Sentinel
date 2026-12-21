/**
 * Lego Kit Profile Loader (`agentp.profile.json`).
 *
 * Composes one repository into 3 ready-made runtime kits (`lean-colab`,
 * `local-powerstation`, `distributed`) so unplugged bricks consume zero RAM,
 * zero boot time, and zero attack surface.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

export const LegoKitNameSchema = z.enum(['lean-colab', 'local-powerstation', 'distributed']);
export type LegoKitName = z.infer<typeof LegoKitNameSchema>;

export const AgentpProfileSchema = z.object({
  version: z.literal(1).default(1),
  activeKit: LegoKitNameSchema.default('local-powerstation'),
  kits: z.record(
    z.string(),
    z.object({
      description: z.string().optional(),
      bricks: z.array(z.string().min(1)),
    })
  ),
  brickConfigs: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
});

export type AgentpProfile = z.infer<typeof AgentpProfileSchema>;

export const DEFAULT_LEGO_KITS: Record<LegoKitName, string[]> = {
  'lean-colab': [
    'core:runtime',
    'core:config',
    'core:errors',
    'sec:guard',
    'sec:audit',
    'store:sqlite',
    'mem:hybrid',
    'agent:runner',
    'agent:context',
    'agent:decisions',
    'llm:transport',
    'chan:bus',
    'chan:adapter-web',
    'proto:mcp-client',
    'proto:lsp',
    'media:ingest',
    'ops:update',
    'ui:studio',
    'ui:cli',
    'ui:wizard',
  ],
  'local-powerstation': [
    'core:runtime',
    'core:config',
    'core:errors',
    'sec:identity',
    'sec:pairing',
    'sec:guard',
    'sec:audit',
    'sec:vault',
    'sec:egress-proxy',
    'store:sqlite',
    'mem:hybrid',
    'agent:runner',
    'agent:context',
    'agent:decisions',
    'llm:transport',
    'chan:bus',
    'chan:adapter-web',
    'chan:adapter-discord',
    'chan:adapter-whatsapp',
    'chan:adapter-slack',
    'chan:adapter-email',
    'chan:interactive',
    'proto:mcp-client',
    'proto:mcp-server',
    'proto:lsp',
    'media:ingest',
    'web:links',
    'voice:duplex',
    'voice:transcription',
    'proc:supervisor',
    'auto:cron',
    'ops:update',
    'ext:skills',
    'ui:studio',
    'ui:cli',
    'ui:wizard',
  ],
  distributed: [
    'core:runtime',
    'core:config',
    'core:errors',
    'sec:identity',
    'sec:pairing',
    'sec:guard',
    'sec:audit',
    'sec:vault',
    'sec:egress-proxy',
    'store:sqlite',
    'store:postgres',
    'mem:hybrid',
    'agent:runner',
    'agent:context',
    'agent:decisions',
    'llm:transport',
    'chan:bus',
    'chan:adapter-web',
    'chan:adapter-discord',
    'chan:adapter-whatsapp',
    'chan:adapter-slack',
    'chan:adapter-email',
    'chan:interactive',
    'proto:mcp-client',
    'proto:mcp-server',
    'proto:lsp',
    'proto:acp',
    'media:ingest',
    'web:links',
    'voice:duplex',
    'voice:transcription',
    'proc:supervisor',
    'compute:remote',
    'compute:node-host',
    'auto:cron',
    'ops:update',
    'ext:skills',
    'ext:plugins',
    'ui:studio',
    'ui:cli',
    'ui:wizard',
  ],
};

/** Loads and validates `agentp.profile.json` (falling back to built-in default kits if absent). */
export function loadAgentpProfile(
  profilePath: string = resolve(process.cwd(), 'agentp.profile.json'),
  env: NodeJS.ProcessEnv = process.env
): { activeKit: LegoKitName; bricks: string[]; brickConfigs: Record<string, Record<string, unknown>> } {
  const envKit = env.AGENTP_KIT?.trim();

  if (existsSync(profilePath)) {
    const raw = JSON.parse(readFileSync(profilePath, 'utf8'));
    const parsed = AgentpProfileSchema.parse(raw);
    const kitName = (envKit && LegoKitNameSchema.safeParse(envKit).success ? envKit : parsed.activeKit) as LegoKitName;
    const kit = parsed.kits[kitName];
    if (!kit) throw new Error(`Kit "${kitName}" not found in ${profilePath}`);
    return { activeKit: kitName, bricks: [...new Set(kit.bricks)], brickConfigs: parsed.brickConfigs };
  }

  const kitName = (envKit && LegoKitNameSchema.safeParse(envKit).success ? envKit : 'local-powerstation') as LegoKitName;
  return { activeKit: kitName, bricks: [...DEFAULT_LEGO_KITS[kitName]], brickConfigs: {} };
}
