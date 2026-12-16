import { type ServerRoute } from './registry.js';
import { sendJson } from '../index.js';
import { chatMetricsSummary, chatTierSummary } from '../../channels/chat_metrics.js';

/** GET /api/chat/metrics: p50/p95 latency of each stage of the chat path, and of the three speeds of an answer, since the server started. */
export const route: ServerRoute = {
  name: 'web_chat_metrics',
  method: 'GET',
  path: '/api/chat/metrics',
  handler: (ctx) => {
    (ctx.sendJson ?? sendJson)(ctx.res, 200, { tiers: chatTierSummary(), stages: chatMetricsSummary() });
    return true;
  },
};
