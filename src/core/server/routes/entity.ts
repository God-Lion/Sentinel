/**
 * Pluggable Server Routes for the Living Entity.
 *
 * Exposes:
 *   GET  /api/entity/vitals        (metabolism, neural coherence, consciousness state, routines)
 *   GET  /api/entity/thoughts      (recent cognitive monologue history)
 *   GET  /api/entity/stream        (live SSE streaming of thoughts)
 *   POST /api/entity/routine/:name (trigger dream, patrol, or reflect manually)
 *   POST /api/entity/reset         (acknowledge earlier failures: health is judged afresh from now on; history is kept)
 *   POST /api/entity/think         (inject an internal thought or deliberation)
 */
import { getEntity } from '../../entity/entity.js';
import type { ServerRoute } from './registry.js';

export const routes: ServerRoute[] = [
  {
    name: 'entity-vitals',
    method: 'GET',
    path: '/api/entity/vitals',
    description: 'Retrieves current physiological and cognitive vitals of the living entity',
    handler: (ctx) => {
      const vitals = getEntity().getVitals();
      ctx.sendJson(ctx.res, 200, { vitals });
      return true;
    },
  },
  {
    name: 'entity-thoughts',
    method: 'GET',
    path: '/api/entity/thoughts',
    description: 'Retrieves recent first-person thoughts from the entity monologue',
    handler: (ctx) => {
      const limit = Number(ctx.url.searchParams.get('limit')) || 50;
      const after = ctx.url.searchParams.get('after') || undefined;
      const thoughts = getEntity().monologue.recent(limit, after);
      ctx.sendJson(ctx.res, 200, { thoughts });
      return true;
    },
  },
  {
    name: 'entity-stream',
    method: 'GET',
    path: '/api/entity/stream',
    description: 'Server-Sent Events (SSE) live stream of cognitive thoughts and vital pulses',
    handler: (ctx) => {
      const after = ctx.url.searchParams.get('after') || (ctx.req.headers['last-event-id'] as string | undefined);
      getEntity().monologue.subscribe(ctx.res, after);
      return true;
    },
  },
  {
    name: 'entity-routine-trigger',
    method: 'POST',
    path: '/api/entity/routine/:name',
    description: 'Manually triggers an autonomic routine: dream, patrol, or reflect',
    handler: async (ctx) => {
      const routineName = ctx.params.name;
      const entity = getEntity();

      if (routineName === 'dream') {
        await entity.dream();
      } else if (routineName === 'patrol') {
        await entity.patrol();
      } else if (routineName === 'reflect') {
        await entity.reflect();
      } else if (routineName === 'ideate') {
        await entity.ideate();
      } else if (routineName === 'orient') {
        await entity.orient();
      } else {
        ctx.sendJson(ctx.res, 400, { error: `Unknown routine "${routineName}". Expected dream, patrol, reflect, ideate, or orient.` });
        return true;
      }

      ctx.sendJson(ctx.res, 200, { ok: true, vitals: entity.getVitals() });
      return true;
    },
  },
  {
    name: 'entity-reset',
    method: 'POST',
    path: '/api/entity/reset',
    description: 'Acknowledges the failures so far so the entity judges its health afresh; the run history is kept',
    handler: (ctx) => {
      const entity = getEntity();
      const { acknowledged } = entity.resetCoherence();
      ctx.sendJson(ctx.res, 200, { ok: true, acknowledged, vitals: entity.getVitals() });
      return true;
    },
  },
  {
    name: 'entity-deliberate',
    method: 'POST',
    path: '/api/entity/think',
    description: 'Injects a cognitive deliberation or observation into the monologue stream',
    handler: async (ctx) => {
      const body = (await ctx.readJson(ctx.req)) as { text?: string; tone?: any };
      if (!body.text || typeof body.text !== 'string') {
        ctx.sendJson(ctx.res, 400, { error: 'Missing required field: text' });
        return true;
      }
      const thought = getEntity().deliberate(body.text, body.tone || 'deliberate');
      ctx.sendJson(ctx.res, 201, { thought });
      return true;
    },
  },
];
