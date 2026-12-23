import { assetResponse } from './assets.js';
import { createRouter, schema } from './routes.js';

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/') || path.startsWith('/media/') || path === '/events') {
      const id = env.WESAL.idFromName('workspace');
      return env.WESAL.get(id).fetch(request);
    }
    return assetResponse(request);
  }
};

export class WesalStore {
  constructor(ctx) {
    this.streams = new Set();
    ctx.storage.sql.exec(schema).toArray();
    this.route = createRouter(ctx.storage.sql, this.streams);
  }
  async fetch(request) {
    if (new URL(request.url).pathname === '/events' && request.method === 'GET') {
      const streams = this.streams;
      const encoder = new TextEncoder();
      let stream, heartbeat;
      const body = new ReadableStream({
        start(controller) {
          stream = { write(text) {
            try { controller.enqueue(encoder.encode(text)); }
            catch { clearInterval(heartbeat); streams.delete(stream); }
          } };
          streams.add(stream);
          stream.write(': connected\n\n');
          heartbeat = setInterval(() => stream.write(': heartbeat\n\n'), 20000);
        },
        cancel() { clearInterval(heartbeat); streams.delete(stream); }
      });
      return new Response(body, { headers: {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache'
      } });
    }
    const req = {
      url: request.url, method: request.method, headers: Object.fromEntries(request.headers),
      async *[Symbol.asyncIterator]() {
        if (!request.body) return;
        const reader = request.body.getReader();
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) return;
            yield part.value;
          }
        } finally { reader.releaseLock(); }
      }
    };
    const res = {
      headersSent: false, status: 200, headers: {}, response: null,
      writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
      end(value = null) { this.response = new Response(value, { status: this.status, headers: this.headers }); }
    };
    await this.route(req, res);
    return res.response || new Response(null, { status: 500 });
  }
}
