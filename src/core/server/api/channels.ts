/**
 * Focused HTTP route handler for messaging channels, webhook ingress, and delivery receipts.
 * Extracted from `system.ts` to keep channel hot paths isolated and under the complexity budget.
 */
import type { ChannelId } from '../../channels/types.js';
import { NEXT, type ApiHandler } from './types.js';

export const channelRoutes: ApiHandler = async (rq, deps) => {
  const { req, res, url, route, sendJson, readJsonWithRaw, isChannelWebhook } = rq;
  const { channelsGateway } = deps;

  if (route === 'GET /api/channels') {
    if (!channelsGateway) return sendJson(res, 404, { error: 'Channel gateway is turned off on this server' });
    return sendJson(res, 200, channelsGateway.getOverview());
  }

  if (route === 'GET /api/channels/receipt') {
    if (!channelsGateway) return sendJson(res, 404, { error: 'Channel gateway is turned off on this server' });
    const channel = url.searchParams.get('channel') as ChannelId | null;
    const threadId = url.searchParams.get('threadId');
    if (!channel || !threadId) {
      return sendJson(res, 400, { error: 'Query parameters "channel" and "threadId" are required' });
    }
    const receipt = channelsGateway.getLastDeliveryReceipt(channel, threadId);
    if (!receipt) return sendJson(res, 404, { error: 'No delivery receipt found for that channel/thread' });
    return sendJson(res, 200, { receipt });
  }

  if (isChannelWebhook) {
    if (!channelsGateway) return sendJson(res, 404, { error: 'Channel gateway is turned off on this server' });
    const channelId = url.pathname.slice('/api/channels/webhook/'.length) as ChannelId;
    const { raw, json: payload } = await readJsonWithRaw(req);
    const result = await channelsGateway.handleWebhook(
      channelId,
      payload,
      req.headers as Record<string, string | string[] | undefined>,
      raw
    );
    return sendJson(res, result.status ?? (result.ok ? 200 : 400), result);
  }

  return NEXT;
};
