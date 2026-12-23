/** The server itself: which applications it hosts, health, the catalog, connecting a folder, idle-time work and the messaging channels. */
import { listBriefs } from '../../runtime/idle_board.js';
import { getSlmScheduler } from '../../models/slm_lanes.js';
import { refreshSlmTelemetryHealth } from '../../channels/slm_dispatcher.js';
import { ServiceError, describeLlm } from '../initiative_service.js';
import { mnemoryClient } from '../../memory/mnemory/client.js';
import { sharedGitHubAuthMonitor } from '../../daemon/github_auth_guard.js';
import { getDbDir } from '../../utils/sqlite_file.js';
import { inspectSqliteStorageDirectory } from '../../utils/storage_gate.js';
import { NEXT, type ApiHandler } from './types.js';

export const systemRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, pick, sendJson, readJson } = rq;
  const { directory, board, workspaces, idleWork, idleStore } = deps;

  if (route === 'GET /api/apps') return sendJson(res, 200, { default: directory.defaultName(), apps: directory.names() });

  if (route === 'GET /api/idle-work/briefs') {
    if (!idleWork || !idleStore) return sendJson(res, 404, { error: 'Idle-time work is turned off on this server (set PIPELINE_IDLE_WORK=1)' });
    const briefs = listBriefs(idleStore, board?.tasks() ?? [], 200);
    const taskId = url.searchParams.get('taskId');
    return sendJson(res, 200, { briefs: taskId ? briefs.filter((b) => b.taskId === taskId) : briefs });
  }

  // Who holds each local model right now, what is waiting for it, and normalized dual-model telemetry
  if (route === 'GET /api/slm-lanes') {
    const scheduler = getSlmScheduler();
    if (!process.env.VITEST) {
      await refreshSlmTelemetryHealth();
    }
    return sendJson(res, 200, { ...scheduler.snapshot(), ...scheduler.modelTelemetry() });
  }

  if (route === 'GET /api/idle-work') {
    if (!idleWork) return sendJson(res, 404, { error: 'Idle-time work is turned off on this server (set PIPELINE_IDLE_WORK=1)' });
    return sendJson(res, 200, idleWork.status());
  }

  if (route === 'GET /api/health') {
    const llm = describeLlm();
    const storageVerdict = inspectSqliteStorageDirectory(getDbDir());
    return sendJson(res, 200, {
      ok: true,
      running: directory.runningCount(),
      ...llm,
      keys: {
        gemini: !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY),
        deepseek: !!process.env.DEEPSEEK_API_KEY,
        anthropic: !!process.env.ANTHROPIC_API_KEY,
      },
      claudeCode: process.env.ANTHROPIC_API_KEY && process.env.MOCK_CLAUDE_CODE !== 'true' ? 'configured' : 'simulated',
      // Whether what the agents remember outlives a restart, and what is held (the Mnemory server is probed, never written to)
      memory: mnemoryClient.status(),
      storage: {
        engine: storageVerdict.engine,
        decision: storageVerdict.decision,
        dbCount: storageVerdict.snapshot.dbCount,
        maxWalSizeMb: storageVerdict.snapshot.maxWalSizeMb,
      },
      ...(sharedGitHubAuthMonitor.getStatus() ? { githubAuth: sharedGitHubAuthMonitor.getStatus() } : {}),
    });
  }

  if (route === 'GET /api/catalog') {
    const app = pick();
    if (!app.catalog) throw new ServiceError(404, 'This server does not publish a catalog');
    return sendJson(res, 200, { ...app.catalog(), llm: describeLlm() });
  }

  if (route === 'POST /api/connect') {
    const body = await readJson(req);
    const connected = await pick().service.connect(body.folder);
    // The folder is now a workspace with an identity of its own (the same one every time it is connected)
    const workspace = workspaces?.connect({
      projectPath: connected.projectPath,
      projectName: connected.projectName,
      isNodeProject: connected.isNodeProject,
      hasGit: connected.hasGit,
      entries: connected.detectedEntries.length,
    });
    return sendJson(res, 200, workspace ? { ...connected, workspace } : connected);
  }

  return NEXT;
};
