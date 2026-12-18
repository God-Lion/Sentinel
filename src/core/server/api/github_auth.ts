/**
 * GitHub CLI authentication endpoints (`/api/auth/github/*`):
 *   GET  /api/auth/github/status
 *   POST /api/auth/github/device/start
 *   POST /api/auth/github/device/poll
 *   POST /api/auth/github/token
 *   POST /api/auth/github/logout
 *   GET  /api/auth/github/frame   (same-origin sandboxed iframe helper view; never embeds github.com directly)
 */
import { ServiceError } from '../initiative_service.js';
import { sharedGitHubAuthService, type GitHubAuthService } from '../github_auth_service.js';
import { NEXT, type ApiHandler } from './types.js';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeNonce(raw: string | null): string {
  if (!raw) return '';
  return /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : '';
}

function sanitizeUserCode(raw: string | null): string {
  if (!raw) return '';
  return /^[A-Za-z0-9-]{4,24}$/.test(raw) ? raw : '';
}

function sanitizeVerificationUri(raw: string | null): string {
  if (!raw) return 'https://github.com/login/device';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' && parsed.hostname === 'github.com') {
      return parsed.toString();
    }
  } catch {
    // fall through
  }
  return 'https://github.com/login/device';
}

export function renderGithubAuthFrameHtml(opts: {
  nonce: string;
  authenticated: boolean;
  installed: boolean;
  login?: string;
  userCode?: string;
  verificationUri?: string;
}): string {
  const safeNonce = escapeHtml(opts.nonce);
  const safeLogin = opts.login ? escapeHtml(opts.login) : '';
  const safeCode = opts.userCode ? escapeHtml(opts.userCode) : '';
  const safeUri = escapeHtml(opts.verificationUri || 'https://github.com/login/device');
  const statusText = !opts.installed
    ? 'GitHub CLI (gh) not installed on server'
    : opts.authenticated
      ? `Connected${safeLogin ? ` as @${safeLogin}` : ' to github.com'}`
      : safeCode
        ? 'Waiting for GitHub device approval'
        : 'Not connected to GitHub CLI';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GitHub Auth Helper</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b1220;
      color: #f8fafc;
      font-size: 13px;
      line-height: 1.45;
    }
    .card {
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 12px;
      padding: 14px;
      background: rgba(15, 23, 42, 0.85);
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .badge {
      display: inline-flex; align-items: center; gap: 6px;
      font-weight: 600; font-size: 12px;
      padding: 4px 10px; border-radius: 999px;
      background: rgba(148, 163, 184, 0.14); color: #cbd5e1;
    }
    .badge.ok { background: rgba(16, 185, 129, 0.16); color: #34d399; }
    .badge.pending { background: rgba(245, 158, 11, 0.16); color: #fbbf24; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
    .code-box {
      margin-top: 12px;
      padding: 12px;
      border-radius: 10px;
      background: #020617;
      border: 1px dashed rgba(129, 140, 248, 0.5);
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 20px; font-weight: 800; letter-spacing: 0.14em; color: #a5b4fc;
    }
    .hint { margin: 10px 0 0; color: #94a3b8; font-size: 12px; }
    .actions { margin-top: 12px; display: flex; gap: 8px; flex-wrap: wrap; }
    button {
      cursor: pointer;
      border: 1px solid rgba(129, 140, 248, 0.45);
      background: rgba(99, 102, 241, 0.2);
      color: #e0e7ff;
      border-radius: 8px;
      padding: 7px 12px;
      font-size: 12px;
      font-weight: 600;
    }
    button:hover { background: rgba(99, 102, 241, 0.34); }
    button.secondary {
      border-color: rgba(148, 163, 184, 0.3);
      background: rgba(148, 163, 184, 0.1);
      color: #cbd5e1;
    }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="card">
    <div class="row">
      <span id="status-badge" class="badge ${opts.authenticated ? 'ok' : safeCode ? 'pending' : ''}">
        <span class="dot"></span>
        <span id="status-text">${statusText}</span>
      </span>
      <button id="refresh-btn" class="secondary" type="button">Refresh status</button>
    </div>

    <div id="code-box" class="code-box ${safeCode ? '' : 'hidden'}">
      <span id="user-code" class="code">${safeCode}</span>
      <button id="copy-btn" type="button">Copy code</button>
    </div>

    <p id="hint-text" class="hint">
      GitHub blocks embedding <code>github.com/login</code> inside iframes (<code>X-Frame-Options: DENY</code>).
      This same-origin helper coordinates device login while opening GitHub in a top-level popup or tab.
    </p>

    <div class="actions">
      <button id="open-btn" type="button" class="${safeCode ? '' : 'hidden'}">Open ${safeUri} in Popup / Tab</button>
    </div>
  </div>
  <script>
    (function () {
      var NONCE = ${JSON.stringify(safeNonce)};
      var verificationUri = ${JSON.stringify(safeUri)};
      var currentCode = ${JSON.stringify(safeCode)};

      function postToParent(action, extra) {
        if (!window.parent || window.parent === window) return;
        window.parent.postMessage(
          Object.assign({ type: 'github-auth-frame-action', action: action, nonce: NONCE }, extra || {}),
          window.location.origin
        );
      }

      document.getElementById('refresh-btn').addEventListener('click', function () {
        postToParent('refresh-status');
      });

      document.getElementById('copy-btn').addEventListener('click', function () {
        postToParent('copy-code', { userCode: currentCode });
      });

      document.getElementById('open-btn').addEventListener('click', function () {
        postToParent('open-github', { verificationUri: verificationUri });
      });

      window.addEventListener('message', function (event) {
        if (event.origin !== window.location.origin) return;
        var data = event.data;
        if (!data || data.type !== 'github-auth-frame-state') return;
        if (NONCE && data.nonce !== NONCE) return;

        var badge = document.getElementById('status-badge');
        var statusText = document.getElementById('status-text');
        var codeBox = document.getElementById('code-box');
        var codeEl = document.getElementById('user-code');
        var openBtn = document.getElementById('open-btn');

        badge.className = 'badge' + (data.authenticated ? ' ok' : data.userCode ? ' pending' : '');
        statusText.textContent = data.statusText || 'Checking status...';

        if (typeof data.userCode === 'string' && data.userCode) {
          currentCode = data.userCode;
          codeEl.textContent = data.userCode;
          codeBox.classList.remove('hidden');
          openBtn.classList.remove('hidden');
        } else {
          currentCode = '';
          codeBox.classList.add('hidden');
          openBtn.classList.add('hidden');
        }

        if (typeof data.verificationUri === 'string' && data.verificationUri.indexOf('https://github.com') === 0) {
          verificationUri = data.verificationUri;
          openBtn.textContent = 'Open ' + verificationUri + ' in Popup / Tab';
        }
      });

      postToParent('ready');
    })();
  </script>
</body>
</html>`;
}

export function createGithubAuthRoutes(service: GitHubAuthService = sharedGitHubAuthService): ApiHandler {
  return async (rq) => {
    const { req, res, url, route, sendJson, readJson } = rq;

    if (route === 'GET /api/auth/github/status') {
      const status = await service.getStatus();
      return sendJson(res, 200, status);
    }

    if (route === 'POST /api/auth/github/device/start') {
      try {
        const started = await service.startDeviceFlow();
        return sendJson(res, 200, started);
      } catch (err: any) {
        throw new ServiceError(502, err?.message ?? 'Failed to start GitHub device authorization');
      }
    }

    if (route === 'POST /api/auth/github/device/poll') {
      const body = await readJson(req);
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : undefined;
      try {
        const result = await service.pollDeviceFlow(sessionId);
        return sendJson(res, 200, result);
      } catch (err: any) {
        throw new ServiceError(502, err?.message ?? 'Failed to poll GitHub device authorization');
      }
    }

    if (route === 'POST /api/auth/github/token') {
      const body = await readJson(req);
      const token = typeof body?.token === 'string' ? body.token : '';
      if (!token.trim()) {
        throw new ServiceError(400, 'A non-empty GitHub personal access token is required');
      }
      try {
        const auth = await service.authenticateWithToken(token);
        if (!auth.authenticated) {
          throw new ServiceError(401, auth.error || 'GitHub CLI rejected the provided token');
        }
        return sendJson(res, 200, { ok: true, auth });
      } catch (err: any) {
        if (err instanceof ServiceError) throw err;
        throw new ServiceError(400, err?.message ?? 'GitHub token authentication failed');
      }
    }

    if (route === 'POST /api/auth/github/logout') {
      const auth = await service.logout();
      return sendJson(res, 200, { ok: true, auth });
    }

    if (route === 'GET /api/auth/github/frame') {
      const nonce = sanitizeNonce(url.searchParams.get('nonce'));
      const queryCode = sanitizeUserCode(url.searchParams.get('user_code'));
      const queryUri = sanitizeVerificationUri(url.searchParams.get('verification_uri'));
      const status = await service.getStatus();
      const html = renderGithubAuthFrameHtml({
        nonce,
        authenticated: status.authenticated,
        installed: status.installed,
        login: status.login,
        userCode: queryCode || status.pendingDevice?.user_code,
        verificationUri: queryUri || status.pendingDevice?.verification_uri,
      });
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'SAMEORIGIN',
        'content-security-policy':
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      });
      res.end(html);
      return;
    }

    return NEXT;
  };
}

export const githubAuthRoutes: ApiHandler = createGithubAuthRoutes();
