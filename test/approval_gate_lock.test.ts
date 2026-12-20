import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Every profile workflow with a Co-CEO / human approval gate. */
const GATED_WORKFLOWS = [
  'accounting/workflows/reconciliation',
  'architecture/workflows/architecture-review',
  'general-it/workflows/it-service',
  'media-production/workflows/media',
  'project-management/workflows/pm-cycle',
  'research-and-writing/workflows/research',
];

describe('profile workflow approval gates', () => {
  it('never lets Autonomous Delegation waive a high-impact gate', () => {
    for (const workflow of GATED_WORKFLOWS) {
      const text = readFileSync(join('profiles', workflow, 'pipeline.yaml'), 'utf8');
      const line = text.split(/\r?\n/).find((l) => l.trim().startsWith('gateRequired:'));
      expect(line, workflow).toBeDefined();
      // The gate follows impact alone: a delegation flag cannot turn it off.
      expect(line, workflow).toMatch(/!!request\.isHighImpact/);
      expect(line, workflow).not.toMatch(/autonomousDelegation/);
    }
  });
});
