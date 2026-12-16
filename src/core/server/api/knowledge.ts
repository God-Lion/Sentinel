/** Knowledge sources shared with the agents (the code graph, memory) and the mnemory artifacts the agents produce. */
import { buildMcpCatalog } from '../../tools/mcp/catalog.js';
import { NEXT, type ApiHandler } from './types.js';

export const knowledgeRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, sendJson, readJson } = rq;
  const { knowledge } = deps;

  // ---- knowledge sources shared with the agents ----
  if (route === 'GET /api/mcp/catalog') return sendJson(res, 200, await buildMcpCatalog());
  if (route === 'GET /api/graphify/stats') return sendJson(res, 200, await knowledge.graphStats());
  if (route === 'POST /api/graphify/query') return sendJson(res, 200, await knowledge.graphQuery(await readJson(req)));
  if (route === 'POST /api/graphify/dependencies') return sendJson(res, 200, await knowledge.graphDependencies(await readJson(req)));
  if (route === 'POST /api/graphify/path') return sendJson(res, 200, await knowledge.graphPath(await readJson(req)));
  if (route === 'GET /api/mnemory/status') return sendJson(res, 200, await knowledge.memoryStatus());
  if (route === 'GET /api/mnemory/health') return sendJson(res, 200, await knowledge.memoryHealth());
  if (route === 'POST /api/mnemory/recall') return sendJson(res, 200, await knowledge.memoryRecall(await readJson(req)));
  if (route === 'POST /api/mnemory/remember') return sendJson(res, 200, await knowledge.memoryRemember(await readJson(req)));
  if (route === 'POST /api/mnemory/reset') return sendJson(res, 200, await knowledge.hardReset(await readJson(req)));
  const memoryMatch = url.pathname.match(/^\/api\/mnemory\/memories\/([^/]+)$/);
  if (req.method === 'DELETE' && memoryMatch) return sendJson(res, 200, await knowledge.memoryDelete(decodeURIComponent(memoryMatch[1])));

  // ---- mnemory artifacts (tier-2 deliverables) ----
  if (route === 'GET /api/mnemory/artifacts') {
    const agentId = url.searchParams.get('agentId') || undefined;
    const tag = url.searchParams.get('tag') || undefined;
    const search = url.searchParams.get('search') || undefined;
    const artifacts = await knowledge.artifactList({ agentId, tag, search });
    return sendJson(res, 200, { artifacts });
  }
  const artifactMatch = url.pathname.match(/^\/api\/mnemory\/artifacts\/([^/]+)$/);
  if (req.method === 'GET' && artifactMatch) {
    const artifact = await knowledge.artifactGet(decodeURIComponent(artifactMatch[1]));
    return sendJson(res, 200, { artifact });
  }
  if (req.method === 'DELETE' && artifactMatch) {
    const del = await knowledge.artifactDelete(decodeURIComponent(artifactMatch[1]));
    return sendJson(res, 200, { deleted: del.ok, artifacts: del.artifacts });
  }
  if (route === 'POST /api/mnemory/artifacts') {
    const stored = await knowledge.artifactStore(await readJson(req));
    return sendJson(res, 200, { status: 'SUCCESS', artifact: stored.artifact, artifacts: stored.artifacts });
  }

  return NEXT;
};
