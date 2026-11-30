/**
 * A local stand-in for the CryptoPanic v2 posts endpoint, for test/integration.mjs only.
 *
 * Behaves like the documented API where the Worker depends on it: plan segment in the path, auth_token in
 * the query, 401 on a wrong token, and `next`/`previous` that ECHO THE FULL REQUEST URL, TOKEN INCLUDED.
 * That echo is the reason the Worker redacts every body before storing it, so the mock must reproduce it.
 *
 * Control: POST /__scenario {token, plan, pages: {"1": [...items], "2": [...]}, queue: [{status, body, contentType, retryAfter}],
 *          kalshi: [tickers that exist], polymarket: [slugs or condition ids with an open market]}
 * Venue lookups (/kalshi/markets/:ticker, /gamma/markets?slug=|condition_ids=) stand in for the public endpoints the
 * packet gate checks a venue_ref against; they are not CryptoPanic requests, so /__stats does not count them.
 *          GET /__stats → {requests, log}
 */
import http from "node:http";

let state = { token: "", plan: "growth_weekly", pages: {}, queue: [], kalshi: [], polymarket: [] };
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
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const km = /^\/kalshi\/markets\/([^/]+)$/.exec(url.pathname);
    if (km) {
      const t = decodeURIComponent(km[1]).toUpperCase();
      const hit = state.kalshi.find((x) => x.toUpperCase() === t);
      return hit ? json(200, { market: { ticker: hit, title: `Synthetic ${hit}`, status: "active" } }) : json(404, { error: { code: "not_found" } });
    }
    if (url.pathname === "/gamma/markets") {
      const id = url.searchParams.get("slug") ?? url.searchParams.get("condition_ids");
      return json(200, state.polymarket.includes(id) ? [{ slug: id, question: `Synthetic ${id}?`, active: true }] : []);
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
