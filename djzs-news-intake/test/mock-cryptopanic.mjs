/**
 * A local stand-in for the CryptoPanic v2 posts endpoint, for test/integration.mjs only.
 *
 * Behaves like the documented API where the Worker depends on it: plan segment in the path, auth_token in
 * the query, 401 on a wrong token, and `next`/`previous` that ECHO THE FULL REQUEST URL, TOKEN INCLUDED.
 * That echo is the reason the Worker redacts every body before storing it, so the mock must reproduce it.
 *
 * Control: POST /__scenario {token, plan, pages: {"1": [...items], "2": [...]}, queue: [{status, body, contentType, retryAfter}]}
 *          GET /__stats → {requests, log}
 */
import http from "node:http";

let state = { token: "", plan: "growth_weekly", pages: {}, queue: [] };
let log = [];

export function startMock(port) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === "POST" && url.pathname === "/__scenario") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const next = JSON.parse(raw);
      state = { ...state, ...next, queue: next.queue ?? [] };
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === "/__stats") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ requests: log.length, log }));
      return;
    }
    const m = /^\/api\/([a-z_]+)\/v2\/posts\/$/.exec(url.pathname);
    log.push({ at: new Date().toISOString(), path: url.pathname, page: url.searchParams.get("page") ?? "1", params: [...url.searchParams.keys()].sort() });
    if (!m || m[1] !== state.plan) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"detail":"Not found."}');
      return;
    }
    if (url.searchParams.get("auth_token") !== state.token) {
      res.writeHead(401, { "content-type": "application/json" }).end('{"detail":"Invalid token."}');
      return;
    }
    const queued = state.queue.shift();
    if (queued) {
      const headers = { "content-type": queued.contentType ?? "application/json" };
      if (queued.retryAfter != null) headers["retry-after"] = String(queued.retryAfter);
      res.writeHead(queued.status, headers).end(queued.body ?? "{}");
      return;
    }
    const page = Number(url.searchParams.get("page") ?? "1");
    const results = state.pages[String(page)] ?? [];
    const self = url.toString();
    const withPage = (p) => {
      const u = new URL(self);
      u.searchParams.set("page", String(p));
      return u.toString();
    };
    const body = { next: results.length ? withPage(page + 1) : null, previous: page > 1 ? withPage(page - 1) : null, results };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}
