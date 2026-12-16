/** Peer delegation and threaded multi-agent routines. */
import { getSharedThreadManager, getSharedDelegationManager, getSharedRoutineExecutor, type ThreadedRoutine } from '../../delegation/index.js';
import { NEXT, type ApiHandler } from './types.js';

export const delegationRoutes: ApiHandler = async (rq) => {
  const { req, res, url, route, sendJson, readJson } = rq;

  // ---- peer delegation & threaded multi-agent routines ----
  if (route === 'GET /api/delegation/threads') {
    const status = url.searchParams.get('status') as any;
    const participant = url.searchParams.get('participant') || undefined;
    const threads = getSharedThreadManager().listThreads({ status, participant });
    return sendJson(res, 200, { threads });
  }

  if (route === 'POST /api/delegation/threads') {
    const body = (await readJson(req)) as {
      title?: string;
      participants?: string[];
      initialContext?: Record<string, unknown>;
      parentTaskId?: string;
    };
    if (!body.participants || !Array.isArray(body.participants) || body.participants.length === 0) {
      return sendJson(res, 400, { error: 'Missing or empty participants array' });
    }
    const thread = getSharedThreadManager().createThread({
      title: body.title,
      participants: body.participants,
      initialContext: body.initialContext,
      parentTaskId: body.parentTaskId,
    });
    return sendJson(res, 201, thread);
  }

  if (route === 'POST /api/delegation/delegate') {
    const body = (await readJson(req)) as {
      fromAgent?: string;
      toAgent?: string;
      task?: string;
      input?: Record<string, unknown>;
      threadId?: string;
      timeoutMs?: number;
    };
    if (!body.fromAgent || !body.toAgent || !body.task) {
      return sendJson(res, 400, { error: 'Missing required fields: fromAgent, toAgent, task' });
    }
    const result = await getSharedDelegationManager().delegateTask({
      fromAgent: body.fromAgent,
      toAgent: body.toAgent,
      task: body.task,
      input: body.input,
      threadId: body.threadId,
      timeoutMs: body.timeoutMs,
    });
    return sendJson(res, result.success ? 200 : 400, result);
  }

  if (route === 'POST /api/delegation/routines/execute') {
    const body = (await readJson(req)) as {
      routine: ThreadedRoutine;
      initialContext?: Record<string, unknown>;
    };
    if (!body.routine || !body.routine.id || !Array.isArray(body.routine.steps)) {
      return sendJson(res, 400, { error: 'Invalid routine definition: missing id or steps' });
    }
    const executor = getSharedRoutineExecutor();
    const result = await executor.executeRoutine(body.routine, body.initialContext);
    return sendJson(res, result.success ? 200 : 500, result);
  }

  const delegationThreadMatch = url.pathname.match(/^\/api\/delegation\/threads\/([^/]+)(\/(messages|resolve|escalate))?$/);
  if (delegationThreadMatch) {
    const threadId = decodeURIComponent(delegationThreadMatch[1]);
    const subAction = delegationThreadMatch[3];
    const threadManager = getSharedThreadManager();

    if (req.method === 'GET' && !subAction) {
      const thread = threadManager.getThread(threadId);
      if (!thread) return sendJson(res, 404, { error: `Thread "${threadId}" not found` });
      return sendJson(res, 200, thread);
    }

    if (req.method === 'POST' && subAction === 'messages') {
      const body = (await readJson(req)) as {
        sender?: string;
        recipient?: string;
        kind?: any;
        content?: string;
        payload?: Record<string, unknown>;
      };
      if (!body.sender || !body.content) {
        return sendJson(res, 400, { error: 'Missing required message fields: sender, content' });
      }
      try {
        const message = threadManager.postMessage(threadId, {
          sender: body.sender,
          recipient: body.recipient,
          kind: body.kind || 'request',
          content: body.content,
          payload: body.payload,
        });
        return sendJson(res, 201, message);
      } catch (err: any) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && subAction === 'resolve') {
      const body = (await readJson(req)) as { summary?: string };
      try {
        const resolved = threadManager.resolveThread(threadId, body.summary);
        return sendJson(res, 200, resolved);
      } catch (err: any) {
        return sendJson(res, 404, { error: err.message });
      }
    }

    if (req.method === 'POST' && subAction === 'escalate') {
      const body = (await readJson(req)) as { reason?: string };
      try {
        const escalated = threadManager.escalateToHuman(threadId, body.reason || 'Escalated by user request');
        return sendJson(res, 200, escalated);
      } catch (err: any) {
        return sendJson(res, 404, { error: err.message });
      }
    }
  }

  return NEXT;
};
