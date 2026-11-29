/**
 * Health check - OWNER: FOUNDATION. Route: GET /health (no /api/v1 prefix).
 *
 * 200 `{ ok: true, db: "up", uptimeSeconds, time }` when the database answers, otherwise
 * 503 `{ ok: false, db: "down" }`. Not rate limited (load balancers poll it).
 */
import type { FastifyPluginAsync } from 'fastify';

import { prisma } from '../../lib/db';

const healthRoutes: FastifyPluginAsync = async (app) => {
  // Friendly landing page so opening the bare API address in a browser shows it is live.
  app.get('/', { config: { rateLimit: false }, logLevel: 'warn' }, async (_req, reply) => {
    let dbUp = true;
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      dbUp = false;
    }
    const links: Array<[string, string]> = [
      ['/health', 'Health check'],
      ['/api/v1/meta/config', 'App configuration & payment methods'],
      ['/api/v1/catalog/categories', 'Categories'],
      ['/api/v1/home', 'Home feed'],
      ['/api/v1/catalog/products', 'Products'],
      ['/api/v1/locations/cities', 'Cities & areas'],
    ];
    const items = links.map(([href, label]) => `<li><a href="${href}">${label}</a> <code>${href}</code></li>`).join('');
    const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Poday Wala API</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;background:#F6F1E7;color:#1F201C;margin:0;padding:40px 20px}main{max-width:640px;margin:auto}
h1{font-family:Georgia,serif;color:#1F3A2C;margin:0 0 4px}.s{display:inline-block;padding:4px 12px;border-radius:99px;font-weight:600;margin:12px 0 24px}
.ok{background:#DCE8DD;color:#2F6444}.bad{background:#F2DCD8;color:#8E3B31}ul{padding:0;list-style:none}li{padding:10px 0;border-bottom:1px solid #DED8CB}
a{color:#1F3A2C;font-weight:600}code{color:#6C6D66;font-size:13px;margin-left:8px}p{color:#6C6D66}</style></head>
<body><main><h1>Poday Wala API</h1><span class="s ${dbUp ? 'ok' : 'bad'}">${dbUp ? 'Live · database connected' : 'Running · database unreachable'}</span>
<p>This is the backend server for the Poday Wala app. Public data endpoints you can open in a browser:</p><ul>${items}</ul>
<p>Account, order, project and admin endpoints require signing in through the app.</p></main></body></html>`;
    return reply.type('text/html; charset=utf-8').send(page);
  });

  app.get('/health', { config: { rateLimit: false }, logLevel: 'warn' }, async (req, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { ok: true, db: 'up', uptimeSeconds: Math.round(process.uptime()), time: new Date().toISOString() };
    } catch (error) {
      req.log.error({ err: error }, 'Health check: database unreachable');
      return reply.code(503).send({ ok: false, db: 'down' });
    }
  });
};

export default healthRoutes;
