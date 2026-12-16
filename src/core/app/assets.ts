/**
 * Where an application's definitions live: `agents/*.md`, `workflows/<id>/pipeline.yaml`, `nodes/<pack>.yaml` and, optionally, `personas/*.yaml`.
 * They sit next to the application's own module, so they are `src/<app>/...` in dev and `dist/<app>/...` after the
 * build. The engine holds no directories of its own; `createApplication` loads from the ones it is given.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AppAssets {
  AGENTS_DIR: string;
  WORKFLOWS_DIR: string;
  NODE_PACKS_DIR: string;
  /** `personas/*.yaml`. Absent when the profile has no personas folder: personas are optional. */
  PERSONAS_DIR?: string;
}

/** The definition directories beside `moduleUrl` (pass the application's `import.meta.url`). */
export function defineAssets(moduleUrl: string): AppAssets {
  const here = dirname(fileURLToPath(moduleUrl));
  const assets: AppAssets = {
    AGENTS_DIR: join(here, 'agents'),
    WORKFLOWS_DIR: join(here, 'workflows'),
    NODE_PACKS_DIR: join(here, 'nodes'),
    PERSONAS_DIR: join(here, 'personas'),
  };
  return assets;
}
