# Readiness audit: djzs.ai

Run 2026-12-08 (UTC) against public surfaces only. Site: https://djzs.ai · MCP: https://mcp.djzs.ai/mcp. Pages read: 8.

```
// SYS_ID    : djzs-mainnet-01
// AUDIT     : readiness · djzs.ai
// FINDINGS  : 0 to fix now · 0 to fix soon · 8 minor · 11 passing
// SCOPE     : crawler access, robots, sitemap, page metadata, structured data, llms.txt, agent files, MCP, listings, consistency
// STATUS    : evidence attached to every finding · nothing here is trading or legal advice
```

## Do these first

Nothing urgent. Everything that needs fixing is minor; see below.

## Crawler access

| Client | Home page | llms.txt |
| --- | --- | --- |
| browser | 200 | 200 |
| Googlebot | 200 | 200 |
| Bingbot | 200 | 200 |
| GPTBot | 200 | 200 |
| OAI-SearchBot | 200 | 200 |
| ClaudeBot | 200 | 200 |
| PerplexityBot | 200 | 200 |
| Python-urllib | 403 | 403 |

## Pages read

| Page | Status | Title | Description | Canonical | Structured data | Words |
| --- | --- | --- | --- | --- | --- | --- |
| / | 200 | yes | yes | yes | SoftwareApplication, Offer, Organization | 551 |
| /answers | 200 | yes | yes | yes | FAQPage, Question, Answer | 775 |
| /verify | 200 | yes | yes | yes | WebApplication, Offer, Organization | 246 |
| /ruleset | 200 | yes | yes | yes | FAQPage, Question, Answer | 282 |
| /builders | 200 | yes | yes | yes | none | 430 |
| /build | 200 | yes | yes | yes | Service, Organization, AggregateOffer | 896 |
| /legal | 200 | yes | yes | yes | none | 809 |
| /terms | 200 | yes | yes | yes | none | 933 |

## Findings

### MINOR · Crawler access: A bare Python client is refused

Evidence:
- Python-urllib: HTTP 403

Fix (small): Fine for a human site; for an API meant for agents, allow plain HTTP clients on the API host or document the required user agent.

### MINOR · Pages: / description is 187 characters

Evidence:
- Narratives move markets. Paste your thesis for a prediction-market bet or a perp trade and get PASS, WAIT or FAIL with the reasons in plain words. Free, no wall...

Fix (small): Keep descriptions under about 155 characters.

### MINOR · Pages: /answers description is 164 characters

Evidence:
- Plain answers about the DJZS check: what PASS, WAIT and FAIL mean, what it looks for in a prediction-market or perp thesis, what it costs, and what is not measu...

Fix (small): Keep descriptions under about 155 characters.

### MINOR · Pages: /builders description is 197 characters

Evidence:
- Your agent is about to move money. DJZS checks the reasoning before the order goes out and answers PASS, WAIT or FAIL, with a public record anyone can check. 2....

Fix (small): Keep descriptions under about 155 characters.

### MINOR · Pages: /build description is 162 characters

Evidence:
- Fixed scope, fixed price. I make your API something AI agents can find, call and pay for, with a public receipt on every paid call. You hold every key. From $25...

Fix (small): Keep descriptions under about 155 characters.

### MINOR · Structured data: 5 of 8 pages carry structured data

Evidence:
- /: SoftwareApplication, Offer, Organization
- /answers: FAQPage, Question, Answer
- /verify: WebApplication, Offer, Organization
- /ruleset: FAQPage, Question, Answer
- /build: Service, Organization, AggregateOffer

Fix (small): Add FAQPage, Service or Product markup to the pages that answer buyer questions or sell something.

### MINOR · Agent files: A2A card on mcp.djzs.ai uses the pre-1.0 shape

Evidence:
- https://mcp.djzs.ai/.well-known/agent-card.json: name "DJZS Audit Gate", protocolVersion (missing)
- uses top-level url (pre-1.0 shape)

Fix (small): A2A 1.0 lists endpoints under supportedInterfaces; keep url for older clients and add the array.

### MINOR · Agent files: Agent files present but no OpenAPI document

Evidence:
- https://djzs.ai

Fix (small): Publish /openapi.json; it is the file most agent frameworks read to build a tool.

### PASS · Crawler access: Googlebot, Bingbot, GPTBot, OAI-SearchBot, ClaudeBot and PerplexityBot all fetch the home page

Evidence:
- browser: HTTP 200
- Googlebot: HTTP 200
- Bingbot: HTTP 200
- GPTBot: HTTP 200
- OAI-SearchBot: HTTP 200
- ClaudeBot: HTTP 200
- PerplexityBot: HTTP 200
- Python-urllib: HTTP 403

### PASS · robots.txt: robots.txt does not block the main search or AI crawlers

Evidence:
- 1 user-agent group(s)

### PASS · Sitemap: Sitemap present with per-page dates

Evidence:
- https://djzs.ai/sitemap.xml: 8 URLs
- oldest lastmod 2026-11-22 (17 days ago)

### PASS · llms.txt: llms.txt present

Evidence:
- 10164 bytes, 33 links
- no llms-full.txt (optional)

### PASS · Agent files: x402.json on djzs.ai is v2

Evidence:
- https://djzs.ai/.well-known/x402.json: x402Version 2, 2 resource(s)

### PASS · Agent files: x402.json on mcp.djzs.ai is v2

Evidence:
- https://mcp.djzs.ai/.well-known/x402.json: x402Version 2, 2 resource(s)

### PASS · MCP: MCP server answers tools/list without a session (5 tools)

Evidence:
- query_pol_certificates: Query immutable ProofOfLogic certificates stored on Irys Datachain by DJZS Protocol. USE T
- query_agent_trust: Query an agent's DJZS trust score, aggregated on-chain (Base mainnet) from its audit histo
- check_thesis: FREE check of a trade thesis, no wallet and no payment. Send the thesis in the user's own 
- verify_pm_trade: Deterministic pre-execution audit of a prediction-market trade thesis, run before capital 
- verify_perp_trade: Deterministic pre-execution audit of a perpetual or spot TRADE thesis (direction, size, le

### PASS · Listings: Listed in the official MCP Registry

Evidence:
- ai.djzs/trust-mcp v1.0.0 (active)

### PASS · Listings: Indexed in the CDP x402 Bazaar

Evidence:
- https://mcp.djzs.ai/x402/verify_perp_trade · updated 2026-11-24T00:23:58.272Z · 2000000 base units
- https://mcp.djzs.ai/x402/verify_pm_trade · updated 2026-11-21T03:01:26.597Z · 2000000 base units

### PASS · Agent files: /x402/verify_pm_trade on mcp.djzs.ai: 402 declares the Bazaar discovery extension

Evidence:
- POST https://mcp.djzs.ai/x402/verify_pm_trade: HTTP 402, x402Version 2, accepts 1

### PASS · Agent files: /x402/verify_perp_trade on mcp.djzs.ai: 402 declares the Bazaar discovery extension

Evidence:
- POST https://mcp.djzs.ai/x402/verify_perp_trade: HTTP 402, x402Version 2, accepts 1

### NOTE · Agent files: No security.txt

Fix: Optional: /.well-known/security.txt with a contact; some buyers check it before integrating.

### NOTE · Listings: Directories to check by hand

Evidence:
- x402scan.com (register at /resources/register)
- Glama (claim the listing, get the quality grade)
- Smithery, PulseMCP, MCPExplorer
- Binance Skills Hub and Coinbase agentic-wallet-skills, if the product is a skill for trading agents
- MPP payments directory at mpp.dev, if MPP is supported

Fix (small): Submit the origin to each; most take one form. Keep the same one-line description everywhere.

### NOTE · Consistency: Version strings seen on the pages (check they match the docs and the repo)

Evidence:
- v1.0: /ruleset

## Method and limits

Every request was made on 2026-12-08 (UTC) from a plain HTTP client with the user agents named above, no cookies, no JavaScript. Pages are read as served, so a site that builds its text in the browser shows fewer words here than a visitor sees. Listings are checked against the public APIs of the official MCP Registry and the CDP x402 Bazaar; other directories are listed for a manual check. Nothing private was accessed and no account was needed.

Readiness audit by DJZS AI, LLC · djzs.ai/build

END_TRANSMISSION. //