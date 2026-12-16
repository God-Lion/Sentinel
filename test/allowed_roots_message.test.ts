import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { serafort } from './support/apps.js';
import { ServiceError } from '../src/core/server/initiative_service.js';

/**
 * A refused folder says whose rule refused it, which setting holds the rule and what it is now, so the person can switch profile or
 * change the setting instead of guessing (the same folder is fine for another profile).
 */
describe('the refusal of a folder outside the allowed roots', () => {
  const allowed = path.resolve('workspace');
  const other = path.resolve('..', 'SomewhereElse', 'core-auth');

  it('names the profile, the setting and its value', async () => {
    const service = serafort.createInitiativeService({ allowedRoots: [allowed], allowedRootsSetting: 'GODLION_ALLOWED_ROOTS' });
    const refused = await service.connect(other).catch((e) => e);
    expect(refused).toBeInstanceOf(ServiceError);
    expect(refused.status).toBe(403);
    // The part older callers match on is kept
    expect(refused.message).toContain('is outside the allowed workspace roots');
    expect(refused.message).toContain(`GODLION_ALLOWED_ROOTS=${allowed}`);
    expect(refused.message).toContain('Switch to a profile that may use it');
  });

  it('still refuses without a setting name, and allowsFolder agrees', async () => {
    const service = serafort.createInitiativeService({ allowedRoots: [allowed] });
    expect(service.allowsFolder(other)).toBe(false);
    expect(service.allowsFolder(path.join(allowed, 'sub'))).toBe(true);
    const refused = await service.connect(other).catch((e) => e);
    expect(refused.message).toContain('is outside the allowed workspace roots');
    expect(refused.message).not.toContain('()');
  });
});
