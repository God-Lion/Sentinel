/** Visual teaching and the macro compiler: templates, natural-language parsing, compiling and recording a demonstration. */
import { getTaskTemplates, getSharedNlWorkflowParser, getSharedWorkflowCompiler, getSharedTeachingRecorder } from '../../teaching/index.js';
import { NEXT, type ApiHandler } from './types.js';

export const teachingRoutes: ApiHandler = async (rq) => {
  const { req, res, url, route, sendJson, readJson } = rq;

  // ---- visual teaching & macro compiler ----
  if (route === 'GET /api/teaching/templates') {
    return sendJson(res, 200, { templates: getTaskTemplates() });
  }

  if (route === 'POST /api/teaching/parse-nl') {
    const body = (await readJson(req)) as { instruction?: string };
    const result = getSharedNlWorkflowParser().parse(body.instruction || '');
    return sendJson(res, 200, result);
  }

  if (route === 'POST /api/teaching/compile') {
    const body = (await readJson(req)) as {
      name?: string;
      description?: string;
      steps?: any[];
      options?: any;
    };
    const compiler = getSharedWorkflowCompiler();
    const compiled = compiler.compile(
      body.name || 'custom_task',
      body.description || '',
      body.steps || [],
      body.options || {}
    );
    return sendJson(res, 200, compiled);
  }

  if (route === 'POST /api/teaching/record/start') {
    const body = (await readJson(req)) as { name?: string; url?: string };
    const recorder = getSharedTeachingRecorder();
    const session = recorder.startSession(body.name || 'New Demonstration', body.url);
    return sendJson(res, 201, session);
  }

  if (route === 'POST /api/teaching/record/stop') {
    const body = (await readJson(req)) as { sessionId?: string };
    if (!body.sessionId) return sendJson(res, 400, { error: 'Missing sessionId' });
    const recorder = getSharedTeachingRecorder();
    const session = recorder.stopSession(body.sessionId);
    return sendJson(res, 200, session);
  }

  const teachingRecordMatch = url.pathname.match(/^\/api\/teaching\/record\/([^/]+)(\/step)?$/);
  if (teachingRecordMatch) {
    const sessionId = decodeURIComponent(teachingRecordMatch[1]);
    const isStep = teachingRecordMatch[2] === '/step';
    const recorder = getSharedTeachingRecorder();

    if (req.method === 'GET' && !isStep) {
      const session = recorder.getSession(sessionId);
      if (!session) return sendJson(res, 404, { error: `Session "${sessionId}" not found` });
      return sendJson(res, 200, session);
    }

    if (req.method === 'POST' && isStep) {
      const body = (await readJson(req)) as { step: any };
      if (!body.step) return sendJson(res, 400, { error: 'Missing step in request body' });
      const recorded = recorder.recordStep(sessionId, body.step);
      return sendJson(res, 201, recorded);
    }
  }

  return NEXT;
};
