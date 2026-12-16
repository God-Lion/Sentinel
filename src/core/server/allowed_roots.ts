/**
 * The folders a profile's initiatives may target: `<PREFIX>_ALLOWED_ROOTS`, else `PIPELINE_ALLOWED_ROOTS` (one setting
 * for every profile); a path list (`;` on Windows, `:` elsewhere).
 *
 * Fail-closed: when neither is set the answer is the pipeline workspace (`PIPELINE_WORKSPACE`), never "any folder on
 * this machine". Opening the whole disk to the agents is a deliberate act: set the value to `*`.
 */
import { delimiter, resolve } from 'node:path';
import { WORKSPACE_PATH } from '../config/env.js';

/** The setting value that explicitly allows every folder (an empty list means "no restriction" downstream). */
export const ANY_FOLDER = '*';

export function resolveAllowedRoots(
  env: Record<string, string | undefined>,
  envPrefix: string,
  workspace: string = WORKSPACE_PATH
): string[] {
  const raw = env[`${envPrefix}_ALLOWED_ROOTS`]?.trim() || env.PIPELINE_ALLOWED_ROOTS;
  const entries = (raw ?? '').split(delimiter).map((e) => e.trim()).filter(Boolean);
  if (entries.includes(ANY_FOLDER)) return [];
  return entries.length > 0 ? entries : [resolve(workspace)];
}
