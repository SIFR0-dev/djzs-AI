#!/usr/bin/env node
// DJZS readiness audit. Public surfaces only: no keys, no logins.
// Usage: node audit.mjs https://example.com [--mcp https://mcp.example.com/mcp] [--out report.md] [--pages 12]
// Node 22+. No dependencies.

const args = process.argv.slice(2);
if (!args[0] || args[0].startsWith("-")) {
  console.error("usage: node audit.mjs <site-url> [--mcp <mcp-url>] [--out <file.md>] [--pages <n>]");
  process.exit(2);
}
const opt = (k, d) => { const i = args.indexOf(k); return i > -1 && args[i + 1] ? args[i + 1] : d; };
const SITE = new URL(args[0].startsWith("http") ? args[0] : "https://" + args[0]);
const ORIGIN = SITE.origin;
const HOST = SITE.hostname;
const MCP = opt("--mcp", null);
const OUT = opt("--out", null);
const MAX_PAGES = Number(opt("--pages", 12));
const TODAY = new Date().toISOString().slice(0, 10) + " (UTC)";
const TIMEOUT_MS = 20000;

const UAS = {
  browser: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Googlebot: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  Bingbot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0 Safari/537.36",
  GPTBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot",
  "OAI-SearchBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
  ClaudeBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  PerplexityBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
  "Python-urllib": "Python-urllib/3.12",
};

// ---------- findings ----------
const findings = [];
const SEV = { high: 0, medium: 1, low: 2, pass: 3, info: 4 };
function add(sev, area, title, evidence, fix, effort = "small") {
  findings.push({ sev, area, title, evidence: [].concat(evidence).filter(Boolean), fix, effort });
}

// ---------- fetch helpers ----------
async function get(url, ua = UAS.browser, init = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(url, { redirect: "manual", headers: { "user-agent": ua, accept: "*/*", ...(init.headers || {}) }, method: init.method || "GET", body: init.body, signal: ctl.signal });
    const chain = [];
    let r = res, hops = 0, cur = url;
    while ([301, 302, 303, 307, 308].includes(r.status) && hops < 5) {
      const loc = r.headers.get("location");
      if (!loc) break;
      chain.push({ from: cur, status: r.status, to: loc });
      cur = new URL(loc, cur).href;
      r = await fetch(cur, { redirect: "manual", headers: { "user-agent": ua, accept: "*/*" }, signal: ctl.signal });
      hops++;
    }
    const text = await r.text().catch(() => "");
    return { ok: r.ok, status: r.status, url: cur, chain, headers: Object.fromEntries(r.headers.entries()), text, ms: Date.now() - started, ctype: r.headers.get("content-type") || "" };
  } catch (e) {
    return { ok: false, status: 0, url, chain: [], headers: {}, text: "", ms: Date.now() - started, error: String(e && e.message || e), ctype: "" };
  } finally { clearTimeout(t); }
}
const json = (t) => { try { return JSON.parse(t); } catch { return null; } };
const strip = (h) => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i")); return m ? (m[2] ?? m[3] ?? m[4]) : null; };
const tags = (html, re) => [...html.matchAll(re)].map((m) => m[0]);
const daysSince = (d) => Math.round((Date.now() - new Date(d).getTime()) / 86400000);

// ---------- 1. crawler access ----------
const crawl = {};
async function crawlerAccess() {
  const targets = [ORIGIN + "/", ORIGIN + "/llms.txt"];
  for (const [name, ua] of Object.entries(UAS)) {
    crawl[name] = {};
    for (const u of targets) {
      const r = await get(u, ua);
      crawl[name][u] = r.status;
    }
  }
  const home = ORIGIN + "/";
  const blocked = Object.entries(crawl).filter(([n, m]) => n !== "Python-urllib" && (m[home] === 0 || m[home] >= 400)).map(([n, m]) => `${n}: HTTP ${m[home]}`);
  if (blocked.length) add("high", "Crawler access", "Some search or AI crawlers cannot fetch the home page", blocked, "Allow these user agents at the CDN or bot-protection layer; an assistant that cannot fetch the page cannot cite it.", "small");
  else add("pass", "Crawler access", "Googlebot, Bingbot, GPTBot, OAI-SearchBot, ClaudeBot and PerplexityBot all fetch the home page", Object.entries(crawl).map(([n, m]) => `${n}: HTTP ${m[home]}`), "", "");
  if (crawl["Python-urllib"][home] >= 400 || crawl["Python-urllib"][home] === 0) add("low", "Crawler access", "A bare Python client is refused", [`Python-urllib: HTTP ${crawl["Python-urllib"][home]}`], "Fine for a human site; for an API meant for agents, allow plain HTTP clients on the API host or document the required user agent.", "small");
}

// ---------- 2. robots.txt ----------
async function robots() {
  const r = await get(ORIGIN + "/robots.txt");
  if (!r.ok) { add("medium", "robots.txt", "No robots.txt", [`GET /robots.txt: HTTP ${r.status}`], "Serve a robots.txt that allows crawling and names the sitemap.", "small"); return; }
  const txt = r.text;
  const groups = []; let cur = null;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim(); if (!line) continue;
    const [k, ...rest] = line.split(":"); const v = rest.join(":").trim(); const key = k.trim().toLowerCase();
    if (key === "user-agent") { if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); } cur.agents.push(v.toLowerCase()); }
    else if ((key === "disallow" || key === "allow") && cur) cur.rules.push({ key, v });
  }
  const sitemaps = [...txt.matchAll(/^sitemap:\s*(\S+)/gim)].map((m) => m[1]);
  const bots = ["googlebot", "bingbot", "gptbot", "oai-searchbot", "claudebot", "perplexitybot", "ccbot", "google-extended", "anthropic-ai"];
  const blocked = [];
  for (const b of bots) {
    const g = groups.find((g) => g.agents.includes(b)) || groups.find((g) => g.agents.includes("*"));
    if (g && g.rules.some((x) => x.key === "disallow" && (x.v === "/" ))) blocked.push(b);
  }
  if (blocked.length) add("high", "robots.txt", "robots.txt blocks crawlers at the root", blocked.map((b) => `Disallow: / applies to ${b}`), "Remove the root Disallow for the crawlers you want citing you. Blocking GPTBot or ClaudeBot keeps the site out of those assistants' answers.", "small");
  else add("pass", "robots.txt", "robots.txt does not block the main search or AI crawlers", [`${groups.length} user-agent group(s)`], "", "");
  if (!sitemaps.length) add("low", "robots.txt", "robots.txt names no sitemap", ["No Sitemap: line"], "Add `Sitemap: " + ORIGIN + "/sitemap.xml`.", "small");
  return sitemaps;
}

// ---------- 3. sitemap ----------
let pages = [];
async function sitemap(fromRobots) {
  const cands = [...new Set([...(fromRobots || []), ORIGIN + "/sitemap.xml"])];
  let found = null;
  for (const u of cands) { const r = await get(u); if (r.ok && /<urlset|<sitemapindex/i.test(r.text)) { found = { url: u, text: r.text }; break; } }
  if (!found) { add("medium", "Sitemap", "No sitemap.xml", cands.map((u) => `${u}: not a sitemap`), "Publish a sitemap listing every public page with a real lastmod date.", "small"); pages = [ORIGIN + "/"]; return; }
  let entries = [...found.text.matchAll(/<url>([\s\S]*?)<\/url>/gi)].map((m) => ({ loc: (m[1].match(/<loc>\s*([^<\s]+)/i) || [])[1], lastmod: (m[1].match(/<lastmod>\s*([^<\s]+)/i) || [])[1] })).filter((e) => e.loc);
  if (!entries.length && /<sitemapindex/i.test(found.text)) {
    const subs = [...found.text.matchAll(/<loc>\s*([^<\s]+)/gi)].map((m) => m[1]).slice(0, 3);
    for (const s of subs) { const r = await get(s); entries.push(...[...r.text.matchAll(/<url>([\s\S]*?)<\/url>/gi)].map((m) => ({ loc: (m[1].match(/<loc>\s*([^<\s]+)/i) || [])[1], lastmod: (m[1].match(/<lastmod>\s*([^<\s]+)/i) || [])[1] })).filter((e) => e.loc)); }
  }
  pages = entries.map((e) => e.loc);
  const noDate = entries.filter((e) => !e.lastmod).length;
  const dates = entries.filter((e) => e.lastmod).map((e) => e.lastmod.slice(0, 10));
  const uniq = new Set(dates);
  const oldest = dates.length ? dates.slice().sort()[0] : null;
  const ev = [`${found.url}: ${entries.length} URLs`, noDate ? `${noDate} without lastmod` : null, oldest ? `oldest lastmod ${oldest} (${daysSince(oldest)} days ago)` : null, uniq.size === 1 && entries.length > 2 ? `every page carries the same date ${[...uniq][0]}` : null];
  if (noDate === entries.length) add("low", "Sitemap", "Sitemap has no lastmod dates", ev, "Add lastmod from the page's real last change; crawlers use it to decide what to refetch.", "small");
  else if (uniq.size === 1 && entries.length > 2) add("medium", "Sitemap", "Every sitemap entry has the same date", ev, "Set lastmod per page from the real change date (git log works). One shared date reads as generated and gets ignored.", "small");
  else if (oldest && daysSince(oldest) > 120) add("low", "Sitemap", "Some sitemap dates are older than four months", ev, "Confirm those pages are current, or refresh them and their dates.", "small");
  else add("pass", "Sitemap", "Sitemap present with per-page dates", ev, "", "");
}

// ---------- 4. per-page metadata ----------
const pageFacts = [];
async function pageMeta() {
  const list = [...new Set([ORIGIN + "/", ...pages])].slice(0, MAX_PAGES);
  for (const u of list) {
    const r = await get(u);
    const h = r.text || "";
    const title = (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]?.trim() || "";
    const metas = tags(h, /<meta\b[^>]*>/gi);
    const meta = (n) => { const t = metas.find((m) => (attr(m, "name") || "").toLowerCase() === n || (attr(m, "property") || "").toLowerCase() === n); return t ? attr(t, "content") : null; };
    const links = tags(h, /<link\b[^>]*>/gi);
    const canonical = (() => { const t = links.find((l) => (attr(l, "rel") || "").toLowerCase() === "canonical"); return t ? attr(t, "href") : null; })();
    const ld = [...h.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => json(m[1]));
    const ldTypes = ld.flatMap((j) => { const out = []; const walk = (o) => { if (Array.isArray(o)) return o.forEach(walk); if (o && typeof o === "object") { if (o["@type"]) out.push([].concat(o["@type"]).join("/")); Object.values(o).forEach(walk); } }; walk(j); return out; });
    const h1 = tags(h, /<h1\b[^>]*>[\s\S]*?<\/h1>/gi).map(strip);
    const words = strip(h).split(/\s+/).filter(Boolean).length;
    const f = { url: u, status: r.status, title, desc: meta("description"), canonical, robots: meta("robots"), og: !!meta("og:title"), ogImage: meta("og:image"), twitter: !!meta("twitter:card"), ldTypes, ldBad: ld.some((j) => j === null), h1, words, lang: !!(h.match(/<html[^>]*\blang=/i)), viewport: !!meta("viewport"), html: h };
    pageFacts.push(f);
  }
  for (const f of pageFacts) {
    const p = new URL(f.url).pathname;
    const miss = [];
    if (f.status !== 200) { add("high", "Pages", `${p} does not return 200`, [`HTTP ${f.status}`], "Fix or remove it from the sitemap.", "small"); continue; }
    if (!f.title) miss.push("title");
    if (!f.desc) miss.push("meta description");
    if (!f.canonical) miss.push("canonical");
    if (!f.og) miss.push("Open Graph");
    if (!f.h1.length) miss.push("h1");
    if (!f.lang) miss.push("html lang");
    if (miss.length) add(miss.includes("title") || miss.includes("meta description") ? "medium" : "low", "Pages", `${p} is missing ${miss.join(", ")}`, [`title: ${f.title || "(none)"}`, `description: ${f.desc ? f.desc.slice(0, 120) : "(none)"}`], "Add the missing tags. Title and description are what search results and link previews show; canonical stops duplicate credit.", "small");
    if (f.title && f.title.length > 70) add("low", "Pages", `${p} title is ${f.title.length} characters`, [f.title], "Keep titles under about 60 characters so they are not cut in results.", "small");
    if (f.desc && f.desc.length > 160) add("low", "Pages", `${p} description is ${f.desc.length} characters`, [f.desc.slice(0, 160) + "..."], "Keep descriptions under about 155 characters.", "small");
    if (f.robots && /noindex/i.test(f.robots)) add("high", "Pages", `${p} is set to noindex`, [`meta robots: ${f.robots}`], "Remove noindex if the page should be found.", "small");
    if (f.canonical && !f.canonical.startsWith(ORIGIN)) add("medium", "Pages", `${p} canonical points off-site`, [`canonical: ${f.canonical}`], "Credit for this page goes to the other domain. Point the canonical here unless that is intended.", "small");
    if (f.ldBad) add("medium", "Pages", `${p} has structured data that does not parse`, ["JSON-LD block failed to parse"], "Fix the JSON so search engines can read it.", "small");
    if (f.words < 80 && f.status === 200) add("info", "Pages", `${p} has very little visible text (${f.words} words)`, [], "If this is a tool page that is intended; otherwise assistants have little to quote. A plain-language answers or FAQ page elsewhere covers it.", "");
  }
  const withLd = pageFacts.filter((f) => f.ldTypes.length);
  if (!withLd.length) add("medium", "Structured data", "No page carries structured data (JSON-LD)", pageFacts.map((f) => new URL(f.url).pathname), "Add Organization or WebSite on the home page, FAQPage on any Q&A page, Service or Product on offer pages. This is what answer engines lift directly.", "medium");
  else add(withLd.length < pageFacts.length ? "low" : "pass", "Structured data", `${withLd.length} of ${pageFacts.length} pages carry structured data`, withLd.map((f) => `${new URL(f.url).pathname}: ${[...new Set(f.ldTypes)].join(", ")}`), withLd.length < pageFacts.length ? "Add FAQPage, Service or Product markup to the pages that answer buyer questions or sell something." : "", withLd.length < pageFacts.length ? "small" : "");
  const noOgImg = pageFacts.filter((f) => f.status === 200 && f.og && !f.ogImage);
  if (noOgImg.length) add("low", "Pages", `${noOgImg.length} page(s) have Open Graph tags but no image`, noOgImg.map((f) => new URL(f.url).pathname), "Add og:image so links unfurl with a card on X, Slack, iMessage and Farcaster.", "small");
}

// ---------- 5. llms.txt ----------
async function llms() {
  const a = await get(ORIGIN + "/llms.txt");
  const b = await get(ORIGIN + "/llms-full.txt");
  if (!a.ok || !/^#\s/m.test(a.text)) add("medium", "llms.txt", "No llms.txt", [`GET /llms.txt: HTTP ${a.status}`], "Publish /llms.txt: an H1, one paragraph on what the product does, then links to the pages an assistant should read. It is the file AI crawlers read first.", "small");
  else {
    const links = (a.text.match(/https?:\/\/[^\s)>\]]+/g) || []).length;
    add("pass", "llms.txt", "llms.txt present", [`${a.text.length} bytes, ${links} links`, b.ok ? "llms-full.txt also present" : "no llms-full.txt (optional)"], "", "");
    const hostLinks = (a.text.match(/https?:\/\/[^\s)]+/g) || []).map((u) => { try { return new URL(u).hostname; } catch { return null; } }).filter(Boolean);
    const offsite = hostLinks.filter((h) => !h.endsWith(HOST.replace(/^www\./, "")));
    if (offsite.length > hostLinks.length / 2 && hostLinks.length > 3) add("low", "llms.txt", "Most llms.txt links point off-site", [...new Set(offsite)].slice(0, 6), "Assistants credit the domain they read. Keep the key answers on this domain and link out only for sources.", "small");
  }
}

// ---------- 6. agent files ----------
const agentFacts = {};
async function agentFiles() {
  const hosts = [ORIGIN];
  if (MCP) { try { hosts.push(new URL(MCP).origin); } catch {} }
  for (const o of [...new Set(hosts)]) {
    const x = await get(o + "/.well-known/x402.json");
    const xj = x.ok ? json(x.text) : null;
    agentFacts[o] = agentFacts[o] || {};
    agentFacts[o].x402 = xj;
    if (xj) {
      const v = xj.x402Version ?? xj.version;
      const res = xj.resources || xj.accepts || [];
      const ev = [`${o}/.well-known/x402.json: x402Version ${v ?? "(missing)"}, ${Array.isArray(res) ? res.length : 0} resource(s)`];
      if (v !== 2 && v !== "2") add("medium", "Agent files", `x402.json on ${new URL(o).host} does not declare x402Version 2`, ev, "Bazaar and current clients read v2; set x402Version: 2 and the v2 accepts shape.", "small");
      else add("pass", "Agent files", `x402.json on ${new URL(o).host} is v2`, ev, "", "");
    } else if (x.status === 200) add("medium", "Agent files", `x402.json on ${new URL(o).host} is not valid JSON`, [`HTTP 200, ${x.ctype}`], "Fix the file.", "small");
    const card = await get(o + "/.well-known/agent-card.json");
    const legacy = await get(o + "/.well-known/agent.json");
    const cj = card.ok ? json(card.text) : null;
    const lj = legacy.ok ? json(legacy.text) : null;
    agentFacts[o].a2a = cj || lj;
    if (cj) {
      const ev = [`${o}/.well-known/agent-card.json: name "${cj.name || ""}", protocolVersion ${cj.protocolVersion || "(missing)"}`, cj.supportedInterfaces ? `supportedInterfaces: ${cj.supportedInterfaces.length}` : (cj.url ? "uses top-level url (pre-1.0 shape)" : "no url or supportedInterfaces")];
      if (!cj.supportedInterfaces) add("low", "Agent files", `A2A card on ${new URL(o).host} uses the pre-1.0 shape`, ev, "A2A 1.0 lists endpoints under supportedInterfaces; keep url for older clients and add the array.", "small");
      else add("pass", "Agent files", `A2A agent card served at the current path on ${new URL(o).host}`, ev, "", "");
      if (!lj && legacy.status !== 308 && legacy.status !== 301) add("info", "Agent files", `No /.well-known/agent.json alias on ${new URL(o).host}`, [], "Optional: 308-redirect the old path to agent-card.json for pre-0.3 clients.", "");
    } else if (lj) add("medium", "Agent files", `A2A card on ${new URL(o).host} is only at the old path /.well-known/agent.json`, [`agent.json: HTTP ${legacy.status}; agent-card.json: HTTP ${card.status}`], "A2A renamed the file to agent-card.json in v0.3.0 (July 2025) and 1.0 keeps that name. Serve it there and redirect the old path.", "small");
    const oa = await Promise.all(["/openapi.json", "/openapi.yaml", "/.well-known/openapi.json"].map((p) => get(o + p)));
    const oaHit = oa.find((r) => r.ok && (/"openapi"|^openapi:/m.test(r.text)));
    agentFacts[o].openapi = !!oaHit;
    const sifr = await get(o + "/.well-known/sifr0.json");
    agentFacts[o].sifr0 = sifr.ok && !!json(sifr.text);
    const sec = await get(o + "/.well-known/security.txt");
    agentFacts[o].security = sec.ok;
  }
  const any = Object.values(agentFacts).some((f) => f.x402 || f.a2a || f.openapi);
  if (!any) add("medium", "Agent files", "No agent discovery files found", ["/.well-known/x402.json, /.well-known/agent-card.json, /openapi.json: none served"], "If agents are meant to call this product: publish an OpenAPI file, an A2A agent card, and x402.json if any route is paid. If the product is for people only, llms.txt and structured data are enough.", "medium");
  const oaMissing = Object.entries(agentFacts).filter(([, f]) => (f.x402 || f.a2a) && !f.openapi).map(([o]) => o);
  if (oaMissing.length) add("low", "Agent files", "Agent files present but no OpenAPI document", oaMissing, "Publish /openapi.json; it is the file most agent frameworks read to build a tool.", "small");
  const sec = Object.entries(agentFacts).filter(([, f]) => !f.security).map(([o]) => o);
  if (sec.length === Object.keys(agentFacts).length) add("info", "Agent files", "No security.txt", [], "Optional: /.well-known/security.txt with a contact; some buyers check it before integrating.", "");
}

// ---------- 7. MCP probe ----------
async function mcpProbe() {
  if (!MCP) return;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const r = await get(MCP, UAS.browser, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body });
  let tools = null;
  const j = json(r.text) || (r.text.includes("data:") ? json((r.text.split("data:")[1] || "").split("\n")[0].trim()) : null);
  if (j && j.result && Array.isArray(j.result.tools)) tools = j.result.tools;
  if (tools) {
    const thin = tools.filter((t) => !t.description || t.description.length < 60).map((t) => t.name);
    const noOut = tools.filter((t) => !t.outputSchema).map((t) => t.name);
    add("pass", "MCP", `MCP server answers tools/list without a session (${tools.length} tools)`, tools.map((t) => `${t.name}: ${(t.description || "").slice(0, 90)}`), "", "");
    if (thin.length) add("low", "MCP", "Some tool descriptions are thin", thin, "Say when to call the tool, give one example input, and name the output fields. Clients pick tools by description.", "small");
    if (noOut.length === tools.length) add("low", "MCP", "No tool declares an outputSchema", [], "Add outputSchema so clients can rely on the result shape.", "small");
  } else if (r.status === 0) add("high", "MCP", "MCP endpoint did not answer", [`${MCP}: ${r.error}`], "Check the host is up and reachable without a session header.", "small");
  else add("medium", "MCP", "MCP endpoint did not return a tools list to a stateless POST", [`${MCP}: HTTP ${r.status}, ${r.ctype}`, (r.text || "").slice(0, 160)], "The 2026-07-28 MCP spec is stateless: a bare tools/list POST should answer. If the server requires initialize or a session id, current clients may fail.", "medium");
}

// ---------- 8. listings ----------
async function listings() {
  const q = HOST.replace(/^www\./, "").split(".")[0];
  const reg = await get(`https://registry.modelcontextprotocol.io/v0/servers?search=${encodeURIComponent(q)}&limit=20`);
  const rj = reg.ok ? json(reg.text) : null;
  const hits = rj && rj.servers ? rj.servers.filter((s) => JSON.stringify(s).includes(HOST.replace(/^www\./, ""))) : [];
  const anyAgent = Object.values(agentFacts).some((f) => f.x402 || f.a2a || f.openapi) || !!MCP;
  if (hits.length) add("pass", "Listings", "Listed in the official MCP Registry", hits.map((s) => `${s.server?.name} v${s.server?.version} (${s._meta?.["io.modelcontextprotocol.registry/official"]?.status})`), "", "");
  else if (anyAgent) add("medium", "Listings", "Not found in the official MCP Registry", [`search "${q}": ${rj ? (rj.servers || []).length : "no answer"} results, none for ${HOST}`], "Publish a server.json with mcp-publisher. The registry feeds Glama, MCPExplorer and most client directories.", "small");
  const hasX402 = Object.values(agentFacts).some((f) => f.x402);
  const hostsToFind = [HOST.replace(/^www\./, ""), MCP ? new URL(MCP).hostname : null].filter(Boolean);
  const B = "https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources";
  const first = await get(`${B}?limit=1000&offset=0`);
  const fj = first.ok ? json(first.text) : null;
  if (!fj) add("info", "Listings", "CDP Bazaar discovery list not readable from here", [`HTTP ${first.status}`], "Check manually: GET " + B, "");
  else {
    const total = fj.pagination?.total || (fj.items || []).length;
    const mine = []; globalThis.mineGlobal = mine;
    const scanPage = (items) => { for (const it of items || []) { const r = String(it.resource || it.url || ""); if (hostsToFind.some((h) => r.includes(h))) mine.push(it); } };
    scanPage(fj.items);
    const offsets = []; for (let o = 1000; o < total; o += 1000) offsets.push(o);
    let scanned = (fj.items || []).length;
    for (let i = 0; i < offsets.length && !mine.length; i += 6) {
      const batch = await Promise.all(offsets.slice(i, i + 6).map((o) => get(`${B}?limit=1000&offset=${o}`)));
      for (const r of batch) { const j = r.ok ? json(r.text) : null; if (j) { scanPage(j.items); scanned += (j.items || []).length; } }
    }
    if (mine.length) add("pass", "Listings", "Indexed in the CDP x402 Bazaar", mine.map((it) => `${it.resource} · updated ${it.lastUpdated || ""} · ${it.accepts?.[0]?.amount || "?"} base units`), "", "");
    else if (hasX402) add("medium", "Listings", "Paid x402 routes are not in the CDP Bazaar", [`${scanned} of ${total} listed resources scanned, none on ${hostsToFind.join(" or ")}`], "Bazaar lists a route only after a settlement through the CDP facilitator on a 402 that declares the bazaar discovery extension. Settle one paid call per route, then re-check. Routes idle for 30 days drop out.", "small");
  }
  // Does each declared paid route's 402 carry the bazaar extension? (the precondition for indexing)
  const declaredUrls = [...new Set(Object.values(agentFacts).flatMap((f) => ((f.x402 && (f.x402.resources || f.x402.accepts)) || []).map((r) => typeof r === "string" ? r : (r.resource || r.url))).filter((u) => u && /^https?:/.test(u)))].slice(0, 6);
  const indexedUrls = new Set((typeof mineGlobal !== "undefined" ? mineGlobal : []).map((it) => String(it.resource || it.url || "")));
  for (const url of declaredUrls) {
    {
      const r = await get(url, UAS.browser, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const j = json(r.text);
      const declared = !!(j && JSON.stringify(j).includes('"bazaar"'));
      const v = j && j.x402Version;
      if (r.status === 402 || (j && j.accepts)) add(declared ? "pass" : "medium", "Agent files", `${new URL(url).pathname} on ${new URL(url).host}: 402 ${declared ? "declares" : "does not declare"} the Bazaar discovery extension`, [`POST ${url}: HTTP ${r.status}, x402Version ${v ?? "?"}, accepts ${j && j.accepts ? j.accepts.length : 0}`], declared ? "" : "Add extensions.bazaar (input and output schema) to the 402 so a settlement gets the route indexed.", declared ? "" : "small");
      else add("medium", "Agent files", `${url} listed in x402.json does not answer with a 402 challenge`, [`POST: HTTP ${r.status}`], "A paid route should return 402 with payment requirements to an unpaid request.", "small");
      if (indexedUrls.size && !indexedUrls.has(url) && declared) add("medium", "Listings", `${new URL(url).pathname} is declared and Bazaar-ready but not in the Bazaar index`, [`not among the indexed resources for ${new URL(url).host}`], "Settle one paid call on this route through the CDP facilitator so Bazaar indexes it; routes idle for 30 days drop out.", "small");
    }
  }
  add("info", "Listings", "Directories to check by hand", ["x402scan.com (register at /resources/register)", "Glama (claim the listing, get the quality grade)", "Smithery, PulseMCP, MCPExplorer", "Binance Skills Hub and Coinbase agentic-wallet-skills, if the product is a skill for trading agents", "MPP payments directory at mpp.dev, if MPP is supported"], "Submit the origin to each; most take one form. Keep the same one-line description everywhere.", "small");
}

// ---------- 9. contradictions ----------
function contradictions() {
  const prices = new Map();
  const versions = new Map();
  for (const f of pageFacts) {
    if (f.status !== 200) continue;
    const t = strip(f.html);
    for (const m of t.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)) { const k = "$" + m[1]; if (!prices.has(k)) prices.set(k, new Set()); prices.get(k).add(new URL(f.url).pathname); }
    for (const m of t.matchAll(/\b(\d+(?:\.\d+)?)\s?USDC\b/gi)) { const k = m[1] + " USDC"; if (!prices.has(k)) prices.set(k, new Set()); prices.get(k).add(new URL(f.url).pathname); }
    for (const m of t.matchAll(/\b(v\d+\.\d+(?:\.\d+)?)\b/gi)) { const k = m[1].toLowerCase(); if (!versions.has(k)) versions.set(k, new Set()); versions.get(k).add(new URL(f.url).pathname); }
  }
  const from = pageFacts.map((f) => { const m = strip(f.html).match(/\bfrom \$\s?(\d[\d,]*)/i); return m ? { p: new URL(f.url).pathname, v: m[1] } : null; }).filter(Boolean);
  const fromVals = [...new Set(from.map((x) => x.v))];
  if (fromVals.length > 1) add("medium", "Consistency", "Pages disagree on the starting price", from.map((x) => `${x.p}: from $${x.v}`), "Pick one and fix the others, including meta descriptions and structured data.", "small");
  const titles = pageFacts.filter((f) => f.status === 200).map((f) => f.title);
  const dup = titles.filter((t, i) => t && titles.indexOf(t) !== i);
  if (dup.length) add("low", "Consistency", "Duplicate page titles", [...new Set(dup)], "Give each page its own title; duplicates compete with each other in results.", "small");
  if (versions.size) add("info", "Consistency", "Version strings seen on the pages (check they match the docs and the repo)", [...versions.entries()].map(([k, s]) => `${k}: ${[...s].join(", ")}`), "", "");
}

// ---------- report ----------
function report() {
  const order = findings.slice().sort((a, b) => SEV[a.sev] - SEV[b.sev]);
  const count = (s) => findings.filter((f) => f.sev === s).length;
  const doFirst = order.filter((f) => f.sev === "high" || f.sev === "medium").slice(0, 5);
  const L = [];
  L.push(`# Readiness audit: ${HOST}`);
  L.push("");
  L.push(`Run ${TODAY} against public surfaces only. Site: ${ORIGIN}${MCP ? ` · MCP: ${MCP}` : ""}. Pages read: ${pageFacts.length}.`);
  L.push("");
  L.push("```");
  L.push(`// SYS_ID    : djzs-mainnet-01`);
  L.push(`// AUDIT     : readiness · ${HOST}`);
  L.push(`// FINDINGS  : ${count("high")} to fix now · ${count("medium")} to fix soon · ${count("low")} minor · ${count("pass")} passing`);
  L.push(`// SCOPE     : crawler access, robots, sitemap, page metadata, structured data, llms.txt, agent files${MCP ? ", MCP" : ""}, listings, consistency`);
  L.push(`// STATUS    : evidence attached to every finding · nothing here is trading or legal advice`);
  L.push("```");
  L.push("");
  L.push("## Do these first");
  L.push("");
  if (!doFirst.length) L.push("Nothing urgent. Everything that needs fixing is minor; see below.");
  doFirst.forEach((f, i) => L.push(`${i + 1}. **${f.title}.** ${f.fix} (${f.effort})`));
  L.push("");
  L.push("## Crawler access");
  L.push("");
  L.push("| Client | Home page | llms.txt |");
  L.push("| --- | --- | --- |");
  for (const [n, m] of Object.entries(crawl)) L.push(`| ${n} | ${m[ORIGIN + "/"]} | ${m[ORIGIN + "/llms.txt"]} |`);
  L.push("");
  L.push("## Pages read");
  L.push("");
  L.push("| Page | Status | Title | Description | Canonical | Structured data | Words |");
  L.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const f of pageFacts) L.push(`| ${new URL(f.url).pathname} | ${f.status} | ${f.title ? "yes" : "no"} | ${f.desc ? "yes" : "no"} | ${f.canonical ? "yes" : "no"} | ${[...new Set(f.ldTypes)].join(", ") || "none"} | ${f.words} |`);
  L.push("");
  L.push("## Findings");
  L.push("");
  const label = { high: "FIX NOW", medium: "FIX SOON", low: "MINOR", pass: "PASS", info: "NOTE" };
  for (const f of order) {
    L.push(`### ${label[f.sev]} · ${f.area}: ${f.title}`);
    L.push("");
    if (f.evidence.length) { L.push("Evidence:"); for (const e of f.evidence) L.push(`- ${e}`); L.push(""); }
    if (f.fix) { L.push(`Fix${f.effort ? ` (${f.effort})` : ""}: ${f.fix}`); L.push(""); }
  }
  L.push("## Method and limits");
  L.push("");
  L.push(`Every request was made on ${TODAY} from a plain HTTP client with the user agents named above, no cookies, no JavaScript. Pages are read as served, so a site that builds its text in the browser shows fewer words here than a visitor sees. Listings are checked against the public APIs of the official MCP Registry and the CDP x402 Bazaar; other directories are listed for a manual check. Nothing private was accessed and no account was needed.`);
  L.push("");
  L.push("Readiness audit by DJZS AI, LLC · djzs.ai/build");
  L.push("");
  L.push("END_TRANSMISSION. //");
  return L.join("\n");
}

(async () => {
  console.error(`auditing ${ORIGIN}${MCP ? " + " + MCP : ""} ...`);
  await crawlerAccess();
  const sm = await robots();
  await sitemap(sm);
  await pageMeta();
  await llms();
  await agentFiles();
  await mcpProbe();
  await listings();
  contradictions();
  const md = report();
  if (OUT) { await import("node:fs").then((fs) => fs.writeFileSync(OUT, md)); console.error(`wrote ${OUT}`); }
  else process.stdout.write(md);
})();
