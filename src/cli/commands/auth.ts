/**
 * Zero-trust auth inspection commands (never prints raw tokens or secrets):
 *   agentp auth status [--json]
 *   agentp auth token [--check] [--json]
 *   agentp auth gh [--status] [--json]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { apiAuthDisabled, jwtOptionsFromEnv, resolveApiTokenFile } from '../../core/server/api_auth.js';
import { resolveCliToken } from '../client.js';
import { EXIT_CODE, type CommandHandler } from '../contracts.js';

function inspectTokenPosture(env: NodeJS.ProcessEnv, tokenFile?: string) {
  const disabled = apiAuthDisabled(env);
  if (disabled) {
    return {
      enabled: false,
      source: 'disabled' as const,
      valid: true,
      tokenLength: 0,
      fileModeOctal: undefined as string | undefined,
    };
  }

  try {
    const resolved = resolveCliToken({ tokenFile, env });
    let fileModeOctal: string | undefined;
    if (resolved.tokenFilePath && existsSync(resolved.tokenFilePath)) {
      const mode = statSync(resolved.tokenFilePath).mode & 0o777;
      fileModeOctal = `0${mode.toString(8)}`;
    }
    const tokenLength = resolved.token?.length ?? 0;
    return {
      enabled: true,
      source: resolved.source,
      valid: tokenLength >= 16,
      tokenLength,
      tokenFilePath: resolved.tokenFilePath,
      fileModeOctal,
    };
  } catch (err) {
    return {
      enabled: true,
      source: 'missing' as const,
      valid: false,
      tokenLength: 0,
      tokenFilePath: tokenFile ?? resolveApiTokenFile(env),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export const cmdAuthToken: CommandHandler = async (ctx) => {
  const posture = inspectTokenPosture(ctx.io.env, ctx.flags.tokenFile);
  const ok = posture.valid;
  const human = posture.enabled
    ? ok
      ? `✔ API token ready (source=${posture.source}, length=${posture.tokenLength}${posture.fileModeOctal ? `, mode=${posture.fileModeOctal}` : ''})`
      : `✖ API token missing or too short (source=${posture.source}${posture.tokenFilePath ? `, file=${posture.tokenFilePath}` : ''})`
    : '⚠ API auth is disabled (PIPELINE_API_AUTH=off)';

  return {
    data: posture,
    mode: 'local',
    exitCode: ok ? EXIT_CODE.OK : EXIT_CODE.AUTH_OR_POLICY,
    human,
  };
};

export const cmdAuthGh: CommandHandler = async (ctx) => {
  const hasEnvToken = Boolean(ctx.io.env.PIPELINE_GH_TOKEN?.trim() || ctx.io.env.GH_TOKEN?.trim() || ctx.io.env.GITHUB_TOKEN?.trim());
  const ghCheck = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8', timeout: 5_000 });
  const ghCliAvailable = ghCheck.error == null;
  const ghLoggedIn = ghCliAvailable && ghCheck.status === 0;

  const ok = ghLoggedIn || hasEnvToken;
  const data = {
    ghCliAvailable,
    ghLoggedIn,
    hasEnvToken,
    ok,
  };
  const human = ok
    ? `✔ GitHub auth configured (ghCli=${ghLoggedIn ? 'logged-in' : ghCliAvailable ? 'logged-out' : 'missing'}, envToken=${hasEnvToken ? 'present' : 'absent'})`
    : `⚠ GitHub auth not configured (ghCli=${ghCliAvailable ? 'logged-out' : 'missing'}, envToken=absent)`;

  return {
    data,
    mode: 'local',
    exitCode: ok ? EXIT_CODE.OK : EXIT_CODE.AUTH_OR_POLICY,
    human,
  };
};

export const cmdAuthStatus: CommandHandler = async (ctx) => {
  const token = inspectTokenPosture(ctx.io.env, ctx.flags.tokenFile);
  let jwtConfigured = false;
  let jwtError: string | undefined;
  try {
    jwtConfigured = Boolean(jwtOptionsFromEnv(ctx.io.env));
  } catch (err) {
    jwtError = err instanceof Error ? err.message : String(err);
  }
  const hasGhEnvToken = Boolean(ctx.io.env.PIPELINE_GH_TOKEN?.trim() || ctx.io.env.GH_TOKEN?.trim() || ctx.io.env.GITHUB_TOKEN?.trim());

  const ok = token.valid && !jwtError;
  const data = {
    apiToken: token,
    jwt: { configured: jwtConfigured, ...(jwtError ? { error: jwtError } : {}) },
    github: { envTokenPresent: hasGhEnvToken },
  };
  const lines = [
    token.enabled
      ? `${token.valid ? '✔' : '✖'} API token: source=${token.source} (len=${token.tokenLength})`
      : '⚠ API token: auth disabled (PIPELINE_API_AUTH=off)',
    `  JWT auth : ${jwtError ? `invalid (${jwtError})` : jwtConfigured ? 'configured' : 'not configured'}`,
    `  GitHub   : env token ${hasGhEnvToken ? 'present' : 'absent'}`,
  ];

  return {
    data,
    mode: 'local',
    exitCode: ok ? EXIT_CODE.OK : EXIT_CODE.AUTH_OR_POLICY,
    human: lines.join('\n'),
  };
};
