/**
 * Read-only approval diff routes for initiatives and board tasks waiting at a human checkpoint.
 */
import { NEXT, type ApiHandler } from './types.js';

export const approvalDiffRoutes: ApiHandler = async (rq, deps) => {
  const { req, url, pick, sendJson } = rq;
  if (req.method !== 'GET') return NEXT;

  const initMatch = url.pathname.match(/^\/api\/initiatives\/([^/]+)\/diff$/);
  if (initMatch) {
    const id = decodeURIComponent(initMatch[1]);
    const { service } = pick(id);
    return sendJson(resOrThrow(rq), 200, { initiativeId: id, diff: service.getApprovalDiff(id) });
  }

  const taskMatch = url.pathname.match(/^\/api\/board\/tasks\/([^/]+)\/diff$/);
  if (taskMatch) {
    const id = decodeURIComponent(taskMatch[1]);
    const board = deps.needBoard();
    return sendJson(rq.res, 200, { taskId: id, diff: board.getApprovalDiff(id) });
  }

  return NEXT;
};

const resOrThrow = (rq: { res: any }) => rq.res;
