import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLogger, defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteAllowedHostsFromEnv } from './src/core/server/local_origin.js';

const PLATFORM_ROOT = resolve(import.meta.dirname, '../SeraFort/serafort-platform-app');
const PLATFORM_PKGS = resolve(PLATFORM_ROOT, 'packages');

try {
  if (typeof process.loadEnvFile === 'function') process.loadEnvFile('.env');
} catch {
  // no .env file: rely on the real environment
}

// The dev server listens on this machine only. It used to listen on every network interface (`host: true`), and its /api proxy
// rewrites the Host header, which defeated the backend's loopback check: anyone on the network could start agent runs through it.
// PIPELINE_UI_HOST=0.0.0.0 exposes it on purpose; the API token is then NOT added to proxied requests (a person must send their own).
const uiHost = process.env.PIPELINE_UI_HOST?.trim() || '127.0.0.1';
const parsedUiPort = Number(process.env.PIPELINE_UI_PORT?.trim());
const uiPort = Number.isInteger(parsedUiPort) && parsedUiPort > 0 && parsedUiPort <= 65535 ? parsedUiPort : 5173;
const allowedHosts = viteAllowedHostsFromEnv();
const isLoopback = /^(127\.0\.0\.1|localhost|\[?::1\]?)$/.test(uiHost);

let cachedTokenFile = '';
let cachedTokenMtimeMs = -1;
let cachedTokenSize = -1;
let cachedTokenValue: string | undefined = undefined;
let cachedTokenCheckedAt = 0;

/** The API's shared token (see src/core/server/api_auth.ts), cached in memory with mtime/size invalidation so it is picked up when the API starts after the UI without disk reads on every request. */
function apiToken(): string | undefined {
  if (/^(off|0|false|no|disabled?)$/i.test(process.env.PIPELINE_API_AUTH?.trim() ?? '')) return undefined;
  const given = process.env.PIPELINE_API_TOKEN?.trim();
  if (given) return given;
  const tokenFile = process.env.PIPELINE_API_TOKEN_FILE?.trim() || join(process.env.PIPELINE_DB_DIR?.trim() || 'db', 'api-token');
  const now = Date.now();
  if (tokenFile === cachedTokenFile && now - cachedTokenCheckedAt < 1_000) {
    return cachedTokenValue;
  }
  cachedTokenCheckedAt = now;
  try {
    const stat = statSync(tokenFile);
    if (tokenFile === cachedTokenFile && stat.mtimeMs === cachedTokenMtimeMs && stat.size === cachedTokenSize) {
      return cachedTokenValue;
    }
    const value = readFileSync(tokenFile, 'utf8').trim() || undefined;
    cachedTokenFile = tokenFile;
    cachedTokenMtimeMs = stat.mtimeMs;
    cachedTokenSize = stat.size;
    cachedTokenValue = value;
    return value;
  } catch {
    cachedTokenFile = tokenFile;
    cachedTokenMtimeMs = -1;
    cachedTokenSize = -1;
    cachedTokenValue = undefined;
    return undefined;
  }
}

// A browser tab that closes or reloads drops its WebSocket without the closing handshake (the presence feed and the voice channel are
// both proxied), and Vite logs each one as a "ws proxy error" with a stack trace: ECONNRESET, ECONNABORTED or EPIPE, depending on the
// system. It is the browser going away, not the API failing, so those lines are left out; a ws proxy error with any other cause still shows.
const logger = createLogger();
const logError = logger.error.bind(logger);
let lastConnRefusedAt = 0;
logger.error = (message, options) => {
  if (/ws proxy (?:socket )?error/.test(message) && /(?:ECONNRESET|ECONNABORTED|EPIPE)/.test(message)) return;
  if (/(?:http|ws) proxy error/.test(message) && /ECONNREFUSED/.test(message)) {
    const now = Date.now();
    if (now - lastConnRefusedAt < 10_000) return;
    lastConnRefusedAt = now;
  }
  logError(message, options);
};

export default defineConfig({
  customLogger: logger,
  plugins: [react()],
  resolve: {
    alias: {
      '@serafort/ui-tokens/css': resolve(PLATFORM_PKGS, 'theme/dist/tokens.css'),
      '@serafort/ui-tokens/tokens': resolve(PLATFORM_PKGS, 'theme/dist/tokens.js'),
      '@serafort/ui-tokens': resolve(PLATFORM_PKGS, 'theme/dist/index.js'),
      '@serafort/ui-shell': resolve(PLATFORM_PKGS, 'layout/dist/shell.js'),
      '@serafort/theme': resolve(PLATFORM_PKGS, 'theme/dist/index.js'),
      '@serafort/platform-store': resolve(PLATFORM_PKGS, 'platform-store/src/index.ts'),
      '@serafort/shared-types': resolve(PLATFORM_PKGS, 'shared-types/dist/index.js'),
      immer: resolve(PLATFORM_ROOT, 'node_modules/immer'),
    },
    dedupe: [
      'react',
      'react-dom',
      'react-router-dom',
      '@mui/material',
      '@mui/icons-material',
      '@emotion/react',
      '@emotion/styled',
      'zustand',
    ],
  },
  define: {
    'process.env': {
      NODE_ENV: JSON.stringify(process.env.NODE_ENV || 'development'),
      MOCK_CLAUDE_CODE: JSON.stringify('true'),
    },
    global: 'globalThis',
  },
  server: {
    port: uiPort,
    host: uiHost,
    fs: {
      allow: [resolve(import.meta.dirname, '..')],
    },
    ...(allowedHosts !== undefined && { allowedHosts }),
    watch: {
      // Ephemeral worktrees, sqlite databases, logs, and native binaries aren't source files;
      // watching them risks uncaught EBUSY crashes or redundant browser reloads during agent runs.
      ignored: [
        '**/.pipeline/**',
        '**/db/**',
        '**/logs/**',
        '**/*.dll',
        '**/*.dylib',
        '**/*.so',
      ],
    },
    proxy: {
      // Real pipeline backend (live LLM, sandboxed fs); start it with `pnpm run server`
      '/api': {
        target: `http://127.0.0.1:${process.env.SERVER_PORT || 8787}`,
        changeOrigin: true,
        // The live channel (/api/presence/ws) is a WebSocket; a browser cannot send the token on one, so it is added here as well
        ws: true,
        configure: (proxy) => {
          const addToken = (proxyReq: { setHeader(name: string, value: string): void }) => {
            const token = isLoopback ? apiToken() : undefined;
            if (token) proxyReq.setHeader('x-pipeline-token', token);
          };
          proxy.on('proxyReq', addToken);
          proxy.on('proxyReqWs', addToken);
          // Surface clean 503 Retry-After during brief API drain/respawn windows instead of raw ECONNREFUSED storms.
          proxy.on('error', (err: NodeJS.ErrnoException, _req, res) => {
            const code = err?.code ?? '';
            if (code !== 'ECONNREFUSED' && code !== 'ECONNRESET' && code !== 'EPIPE') return;
            if (res && 'writeHead' in res && typeof res.writeHead === 'function' && !res.headersSent) {
              res.writeHead(503, {
                'content-type': 'application/json',
                'cache-control': 'no-store',
                'retry-after': '2',
                'x-server-draining': '1',
              });
              res.end(
                JSON.stringify({
                  error: 'API server is restarting; retry shortly.',
                  code: 'SERVER_DRAINING',
                  retryAfterSeconds: 2,
                })
              );
            } else if (res && typeof (res as any).write === 'function' && !(res as any).destroyed) {
              // WebSocket upgrade proxy error during API respawn: return clean 503 Retry-After instead of abrupt reset
              try {
                (res as any).write(
                  'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nX-Server-Draining: 1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
                );
                (res as any).end();
              } catch {}
            }
          });
        },
      },
    },
  },
});
