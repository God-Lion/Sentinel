Decide whether the recent runs or requested capabilities for the "{{profile}}" profile show that a new HTTP server route is needed on the server.

{{runsText}}

Target route name: {{name}}

A server route file has this shape (this one is an example of the format):

-----BEGIN EXAMPLE route FILE (src/core/server/routes/system_summary.ts)-----
import type { ServerRoute } from './registry.js';

export const route: ServerRoute = {
  name: 'system_summary',
  method: 'GET',
  path: '/api/v2/system/summary',
  description: 'Returns operational status and statistics.',
  handler: async (ctx) => {
    ctx.sendJson(ctx.res, 200, {
      ok: true,
      timestamp: Date.now(),
      status: 'operational',
    });
  },
};
-----END EXAMPLE-----

-----BEGIN EXAMPLE test FILE (test/server_route_system_summary.test.ts)-----
import { describe, it, expect } from 'vitest';
import { route } from '../src/core/server/routes/system_summary.js';

describe('system_summary route', () => {
  it('returns operational status', async () => {
    let sentStatus = 0;
    let sentBody: any;
    const mockCtx: any = {
      sendJson: (res: any, status: number, body: any) => {
        sentStatus = status;
        sentBody = body;
      },
      res: {},
      url: new URL('http://localhost/api/v2/system/summary'),
      params: {},
    };
    await route.handler(mockCtx);
    expect(sentStatus).toBe(200);
    expect(sentBody.ok).toBe(true);
  });
});
-----END EXAMPLE-----

Answer `change: false` unless a server route is justified.
