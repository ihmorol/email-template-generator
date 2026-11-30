// Vercel Function: the V2 server at /v2 (vercel.json sends every /v2 request here).
import { createHandler, servicesFromEnv } from '../v2/server.mjs';

let handler = null; // built once per instance and reused while the instance is warm

export default async function v2(req, res) {
  // The visitor's own path normally reaches the function; restore it if the platform shows this file's path.
  if (req.url === '/api/v2' || req.url.startsWith('/api/v2/') || req.url.startsWith('/api/v2?')) req.url = '/v2' + req.url.slice(7);
  try {
    handler ??= servicesFromEnv(process.env).then(createHandler);
    return await (await handler)(req, res);
  } catch (error) {
    handler = null; // a bad setting or a database outage: try again on the next request
    console.error('V2 could not start:', error.message);
    if (!res.headersSent) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    res.end(JSON.stringify({ error: 'Class mail is not available right now. Check the server settings.' }));
  }
}
