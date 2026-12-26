/**
 * Level 4 (Engine Logic Upgrades): Validation and helpers for modifying or extending `src/core`.
 */
import { normalize } from 'node:path';
import { checkProposalSafety } from './static_checks.js';
import { isProtectedTarget } from '../telemetry/controlled_improvement.js';
import { evaluatePath } from '../runtime/change_policy.js';

export interface EngineUpgradeValidationInput {
  targetPath: string;
  source: string;
  test?: string;
}

export interface EngineUpgradeValidationOutput {
  errors: string[];
  warnings: string[];
}

/** Validates a proposed upgrade to the engine under `src/core`. */
export function validateEngineUpgradeProposal(input: EngineUpgradeValidationInput): EngineUpgradeValidationOutput {
  const errors: string[] = [];
  const warnings: string[] = [];

  const normTarget = normalize(input.targetPath).replace(/\\/g, '/');

  if (!normTarget.startsWith('src/core/')) {
    errors.push(`Target "${input.targetPath}" must be located within "src/core/"`);
  }

  if (normTarget.includes('..')) {
    errors.push('Target path cannot contain directory traversal ".."');
  }

  // Prevent improver profile from rewriting its own identity/governance directly
  if (normTarget.startsWith('src/core/improvement/profiles/improver/')) {
    errors.push('The improver profile cannot directly modify its own profile definition');
  }

  const pathVerdict = evaluatePath(normTarget);
  if (isProtectedTarget(normTarget) || pathVerdict.decision === 'DENY') {
    errors.push(
      `Target "${input.targetPath}" is a protected governance/security path and cannot be modified by an engine upgrade${pathVerdict.reason ? ` (${pathVerdict.reason})` : ''}`
    );
  }

  if (!input.source || input.source.trim().length === 0) {
    errors.push('Proposed source code cannot be empty');
  }

  if (input.test && !/\bexpect\s*\(/.test(input.test) && !/\bassert\b/.test(input.test)) {
    warnings.push('Vitest file does not appear to contain assertions');
  }

  errors.push(...checkProposalSafety(input.source, 'engine upgrade source file'));
  if (input.test) {
    errors.push(...checkProposalSafety(input.test, 'engine upgrade test file'));
  }

  return { errors, warnings };
}
