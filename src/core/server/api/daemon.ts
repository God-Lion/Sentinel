/** The persistent background daemon: its health, the event pollers it runs and the GitHub webhook it listens on. */
import { getSharedDaemon } from '../../daemon/index.js';
import { allowUnsignedWebhooks, UNSIGNED_WEBHOOK_MESSAGE } from '../../security/webhook_auth.js';
import { NEXT, type ApiHandler } from './types.js';

export const daemonRoutes: ApiHandler = async (rq) => {
  const { req, res, route, sendJson, readJson, readJsonWithRaw } = rq;

  // ---- persistent background daemon & event pollers ----
  if (route === 'GET /api/daemon/status' || route === 'GET /api/daemon/health') {
    const daemon = getSharedDaemon();
    const health = daemon.getHealth();
    return sendJson(res, 200, health);
  }

  if (route === 'POST /api/daemon/poller/trigger') {
    const body = (await readJson(req)) as { sourceId?: string };
    const daemon = getSharedDaemon();
    const results = await daemon.triggerPoll(body.sourceId);
    return sendJson(res, 200, { ok: true, results });
  }

  if (route === 'POST /api/daemon/github/webhook') {
    const githubListener = getSharedDaemon().getGitHubListener();
    if (!githubListener) {
      return sendJson(res, 404, { error: 'GitHub listener is not enabled on this daemon' });
    }
    // Nothing proves who sent it without a secret, and what it starts is an agent run: refuse rather than accept
    if (!githubListener.hasWebhookSecret() && !allowUnsignedWebhooks()) {
      return sendJson(res, 401, { ok: false, error: UNSIGNED_WEBHOOK_MESSAGE });
    }
    const event = (req.headers['x-github-event'] as string) || 'push';
    const signature = req.headers['x-hub-signature-256'] as string | undefined;
    const { raw, json: payload } = await readJsonWithRaw(req);
    const result = await githubListener.handleWebhook(event, payload, signature, raw);
    return sendJson(res, result.ok ? 200 : /signature/i.test(result.message) ? 401 : 400, result);
  }

  return NEXT;
};
