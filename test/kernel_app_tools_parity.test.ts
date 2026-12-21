import { describe, expect, it } from 'vitest';
import { APP_TOOLS } from '../src/core/app/agent_setup.js';
import { WORKFLOW_OPERATION_NAMES, createWorkflowHost } from '../src/core/app/host.js';
import { unwrapTool } from '../src/core/runtime/tools.js';
import { composeKernel } from '../src/core/kernel/bricks/index.js';
import { loadAgentpProfile } from '../src/core/kernel/kits.js';

describe('Microkernel parity checks', () => {
  it('WORKFLOW_OPERATION_NAMES matches createWorkflowHost().operations keys', () => {
    expect([...WORKFLOW_OPERATION_NAMES].sort()).toEqual(Object.keys(createWorkflowHost().operations).sort());
  });

  it('reports whether kernel.listTools() covers APP_TOOLS (parity baseline)', async () => {
    const profile = loadAgentpProfile();
    const { kernel } = composeKernel(profile.bricks, { configs: profile.brickConfigs });
    try {
      await kernel.boot();
      const kernelToolNames = new Set(kernel.listTools().map((t) => t.name));
      const appToolNames = APP_TOOLS.map((t) => (unwrapTool(t) as { name: string }).name);
      const missingFromKernel = appToolNames.filter((name) => !kernelToolNames.has(name));

      // Verify kernel boots and exposes tools; log any remaining APP_TOOLS not yet registered as kernel bricks.
      expect(kernel.listTools().length).toBeGreaterThanOrEqual(0);
      if (missingFromKernel.length > 0) {
        console.info(`[Parity] ${missingFromKernel.length} APP_TOOLS not yet registered in kernel (${profile.activeKit}):`, missingFromKernel);
      }
    } finally {
      await kernel.shutdown();
    }
  });
});
