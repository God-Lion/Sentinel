import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { envInt, PIPELINE_DEFAULT_TENANT_ID, ZSP_CREDENTIAL_TTL_SECONDS, CLAUDE_DEFAULT_ALLOWED_TOOLS, CLAUDE_DEFAULT_MAX_TURNS, CLAUDE_DEFAULT_TIMEOUT_MS, WORKSPACE_PATH } from '../src/core/config/env.js';
import { ENGINEERING_LIMITS } from '../src/core/app/engineering.js';
import { ScopedDatabasePool, sampleTenantRecords } from '../src/core/tenancy/tenant_context.js';
import { PROFILE_ID_MAX_LENGTH, PROFILE_ID_PATTERN } from '../src/core/app/profile.js';
import { DEFAULT_PORT } from '../src/core/server/index.js';
import { MAX_WORKSPACE_FILE_SIZE } from '../src/core/runtime/tools.js';
import { InitiativeSchema } from '../src/core/app/schemas.js';

const NAME = 'PIPELINE_TEST_SETTING';
afterEach(() => {
  delete process.env[NAME];
});

describe('numeric settings from the environment', () => {
  it('uses the default when the variable is not set', () => {
    expect(envInt(NAME, 42)).toBe(42);
  });

  it('uses the variable when it is a whole number', () => {
    process.env[NAME] = '7';
    expect(envInt(NAME, 42)).toBe(7);
  });

  it.each(['lots', '', ' ', '3.5', '-4', '0', 'NaN', '1e3x', 'Infinity'])('ignores %j, so a typo can never turn a limit into NaN or zero', (value) => {
    process.env[NAME] = value;
    expect(envInt(NAME, 42)).toBe(42);
  });

  it('lets a setting that may be zero say so', () => {
    process.env[NAME] = '0';
    expect(envInt(NAME, 42, 0)).toBe(0);
  });
});

describe('the defaults that used to be written into the code', () => {
  // The suites run with none of these set, so these are the defaults a fresh checkout gets
  it('are the documented ones', () => {
    expect(PIPELINE_DEFAULT_TENANT_ID).toBe('enterprise-root');
    expect(ZSP_CREDENTIAL_TTL_SECONDS).toBe(300);
    expect([CLAUDE_DEFAULT_ALLOWED_TOOLS, CLAUDE_DEFAULT_MAX_TURNS, CLAUDE_DEFAULT_TIMEOUT_MS]).toEqual(['Bash,Read,Edit', 5, 120_000]);
    expect(DEFAULT_PORT).toBe(8787);
    expect(MAX_WORKSPACE_FILE_SIZE).toBe(5 * 1024 * 1024);
    expect(WORKSPACE_PATH).toBe('./workspace');
    expect(ENGINEERING_LIMITS).toEqual({
      summaryChars: 400,
      attemptFiles: 50,
      findingChars: 400,
      attemptOutputChars: 500,
      attemptSummaryChars: 600,
      outputTailChars: 1500,
    });
  });

  it('keep profile ids at 2 to 40 characters', () => {
    expect(PROFILE_ID_MAX_LENGTH).toBe(40);
    expect(PROFILE_ID_PATTERN.test('ab')).toBe(true);
    expect(PROFILE_ID_PATTERN.test('a'.repeat(40))).toBe(true);
    expect(PROFILE_ID_PATTERN.test('a'.repeat(41))).toBe(false);
    expect(PROFILE_ID_PATTERN.test('a')).toBe(false);
    expect(PROFILE_ID_PATTERN.test('1abc')).toBe(false);
  });
});

describe('sample tenant data', () => {
  const before = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = before;
  });

  it('is there for demos and tests, with two tenants to show isolation between', async () => {
    const pool = new ScopedDatabasePool();
    const alpha = await pool.withTenantTransaction('tenant-alpha', (session) => session.queryTenantRecords());
    const beta = await pool.withTenantTransaction('tenant-beta', (session) => session.queryTenantRecords());
    expect(alpha).toHaveLength(2);
    expect(beta).toHaveLength(1);
    expect(alpha.every((r) => r.tenantId === 'tenant-alpha')).toBe(true);
  });

  it('is absent from a production process, which starts with nothing', async () => {
    process.env.NODE_ENV = 'production';
    expect(sampleTenantRecords()).toEqual({});
    const pool = new ScopedDatabasePool();
    expect(await pool.withTenantTransaction('tenant-alpha', (session) => session.queryTenantRecords())).toEqual([]);
  });

  it('can be replaced, and the pool keeps its own copy', async () => {
    const seed = { acme: [{ id: 'r1', tenantId: 'acme', data: 'Quarterly plan', deletedAt: null }] };
    const pool = new ScopedDatabasePool(seed);
    seed.acme[0].deletedAt = 'someday';
    expect(await pool.withTenantTransaction('acme', (session) => session.queryTenantRecords())).toHaveLength(1);
    expect(await pool.withTenantTransaction('tenant-alpha', (session) => session.queryTenantRecords())).toEqual([]);
  });

  it('holds nothing that reads like a credential, which the change policy would flag in a file', () => {
    expect(JSON.stringify(sampleTenantRecords())).not.toMatch(/passkey|credential|secret|password/i);
  });
});

describe('the demo', () => {
  it('has data that is a valid initiative, kept in a file rather than in the code', () => {
    const fixture = JSON.parse(readFileSync(join(__dirname, '..', 'scripts', 'demo-initiative.json'), 'utf8'));
    expect(InitiativeSchema.safeParse(fixture).success).toBe(true);
    expect(fixture.isHighImpact).toBe(true);
  });
});

describe('literals that are settings now', () => {
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|tsx)$/.test(entry) ? [path] : [];
    });
  const root = join(__dirname, '..', 'src');
  const find = (needle: RegExp) =>
    sourceFiles(root)
      .filter((file) => needle.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file).replace(/\\/g, '/'));

  it('keeps the default tenant in one place', () => {
    expect(find(/enterprise-root/)).toEqual(['core/config/env_defaults.ts']);
  });

  it('keeps the ZSP credential lifetime out of the code that evaluates it', () => {
    expect(find(/credentialTtlSeconds:\s*\d/)).toEqual([]);
  });

  it('keeps the Claude Code defaults in one place', () => {
    expect(find(/allowedTools\s*=\s*'Bash/)).toEqual([]);
    expect(find(/default\('Bash,Read,Edit'\)/)).toEqual([]);
  });

  it('leaves no demo script inside the shipped source', () => {
    expect(find(/DEMO|Demonstration script/)).toEqual([]);
  });
});
