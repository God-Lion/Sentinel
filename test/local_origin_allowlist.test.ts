import { describe, expect, it } from 'vitest';
import { isHostAllowed, isOriginAllowed, viteAllowedHostsFromEnv } from '../src/core/server/local_origin.js';

describe('the host and origin allowlists', () => {
  it('always accept this machine, and nothing else by default', () => {
    expect(isHostAllowed('localhost:3000', {})).toBe(true);
    expect(isHostAllowed('evil.example.com', {})).toBe(false);
    expect(isOriginAllowed('http://localhost:5173', {})).toBe(true);
    expect(isOriginAllowed('https://evil.example.com', {})).toBe(false);
  });

  it('match hosts exactly, by subdomain wildcard, or any', () => {
    const env = { PIPELINE_ALLOWED_HOSTS: 'studio.example.com, *.corp.test' };
    expect(isHostAllowed('studio.example.com:8443', env)).toBe(true);
    expect(isHostAllowed('a.corp.test', env)).toBe(true);
    expect(isHostAllowed('example.com', env)).toBe(false);
    expect(isHostAllowed('anything.at.all', { PIPELINE_ALLOWED_HOSTS: '*' })).toBe(true);
  });

  it('use PIPELINE_ALLOWED_ORIGINS for the Origin header when it is set, ALLOWED_HOSTS otherwise', () => {
    const env = { PIPELINE_ALLOWED_ORIGINS: 'ui.example.com' };
    expect(isOriginAllowed('https://ui.example.com', env)).toBe(true);
    expect(isOriginAllowed('https://other.example.com', env)).toBe(false);
    expect(isOriginAllowed('https://studio.example.com', { PIPELINE_ALLOWED_HOSTS: 'studio.example.com' })).toBe(true);
    // The origins list does not widen which Host headers are accepted
    expect(isHostAllowed('ui.example.com', env)).toBe(false);
  });

  it('maps PIPELINE_ALLOWED_HOSTS to Vite server.allowedHosts', () => {
    expect(viteAllowedHostsFromEnv({})).toBeUndefined();
    expect(viteAllowedHostsFromEnv({ PIPELINE_ALLOWED_HOSTS: '   ' })).toBeUndefined();
    expect(viteAllowedHostsFromEnv({ PIPELINE_ALLOWED_HOSTS: '*' })).toBe(true);
    expect(viteAllowedHostsFromEnv({ PIPELINE_ALLOWED_HOSTS: 'true' })).toBe(true);
    expect(
      viteAllowedHostsFromEnv({
        PIPELINE_ALLOWED_HOSTS: 'studio.example.com:8443, *.trycloudflare.com, .colab.googleusercontent.com',
      }),
    ).toEqual(['studio.example.com', '.trycloudflare.com', '.colab.googleusercontent.com']);
  });
});
