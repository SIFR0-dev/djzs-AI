# Readiness audit

The tool behind the Readiness audit on djzs.ai/build. It reads a product's public surfaces the way search engines, AI assistants and agents do, and writes a ranked report with the evidence for each finding.

Public surfaces only. No keys, no logins, no JavaScript. Node 22 or newer, no dependencies.

## Run

```
node tools/readiness-audit/audit.mjs https://example.com --out report.md
node tools/readiness-audit/audit.mjs https://example.com --mcp https://mcp.example.com/mcp --out report.md
```

Options: `--mcp <url>` probes an MCP endpoint and its host's agent files; `--pages <n>` caps the pages read from the sitemap (default 12); `--out <file>` writes the report instead of printing it.

A run takes 5 to 40 seconds. The Bazaar scan reads the whole CDP discovery list (about 94,000 resources at 1,000 a page) and stops at the first match.

## What it checks

| Area | Checks |
| --- | --- |
| Crawler access | Home page and llms.txt fetched as Googlebot, Bingbot, GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot, a browser and a bare Python client |
| robots.txt | Root Disallow for the main search and AI crawlers; Sitemap line |
| Sitemap | Present, per-page lastmod, all-same-date, oldest date |
| Pages | Status, title and description (presence and length), canonical (presence and domain), Open Graph and image, h1, lang, noindex, visible word count |
| Structured data | JSON-LD types per page, parse errors |
| llms.txt | Presence, size, link count, share of off-site links; llms-full.txt |
| Agent files | /.well-known/x402.json (version, resources), A2A agent-card.json vs the old agent.json path and the 1.0 shape, OpenAPI, sifr0.json, security.txt |
| x402 routes | Each declared paid route answers 402, declares the Bazaar discovery extension |
| MCP | Stateless tools/list answers, tool count, thin descriptions, outputSchema |
| Listings | Official MCP Registry, CDP x402 Bazaar index per route; manual list for x402scan, Glama, Smithery, PulseMCP, skill hubs, MPP directory |
| Consistency | Starting-price disagreement across pages, duplicate titles, version strings seen |

## Report

Markdown. Top: the audit block and "Do these first" (the top five of FIX NOW and FIX SOON). Then the crawler table, the pages table, every finding with its evidence and fix, and the method and limits. Severity: FIX NOW, FIX SOON, MINOR, PASS, NOTE.

## Limits

Pages are read as served. A site that builds its text in the browser shows fewer words than a visitor sees. Directory checks cover the two public APIs; the rest are listed for a manual check. Consistency checks are a light pass on prices, titles and version strings, not a full content review; that part of the paid audit is done by hand.

`samples/` holds a real run against djzs.ai.
