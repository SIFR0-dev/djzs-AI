#!/usr/bin/env node
/**
 * Regression for DJZS-NEWS-TRIAL-v1.1: the inputs that graded v1.0 PASS must not grade PASS now.
 *
 * Under v1.0 this exact scenario returned "PASS: 7 counted claims (need 7) and median ingest lag 0 min
 * (max 10). Move to the monthly Growth plan.": one headline carried by seven outlets, packets whose
 * misses were bare booleans dated 2020, a venue string nothing checked, the seventh packet filed after
 * the window closed, and a lag median carried by zero-lag rows while every timestamped post took 45
 * minutes. Here the same Worker, in workerd, against the same mock, must refuse those packets at filing,
 * count the evidenced echoes once, read latency from timestamped rows only, and stay INCOMPLETE until
 * filing closes. (A packet filed after filing closed needs a 24-hour wait end to end, so that case is
 * pinned by the pure grader in test/unit.test.ts.)
 *
 * Random test tokens only; no network beyond 127.0.0.1; runs from a temporary copy like integration.mjs.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock-cryptopanic.mjs";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const MOCK_PORT = 8798;
const DEV_PORT = 8797;
const CP_TOKEN = randomBytes(20).toString("hex");
const INTAKE = randomBytes(24).toString("hex");
const W = `http://127.0.0.1:${DEV_PORT}`;
const M = `http://127.0.0.1:${MOCK_PORT}`;
const childEnv = { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", WRANGLER_SEND_METRICS: "false" };

let passed = 0;
const failures = [];
const check = (name, cond, detail = "") => (cond ? passed++ : failures.push(`${name}${detail ? `: ${detail}` : ""}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const work = mkdtempSync(join(tmpdir(), "djzs-news-intake-regression-"));
const state = join(work, "state");
for (const f of ["src", "migrations", "node_modules", "package.json"]) symlinkSync(join(HERE, f), join(work, f));
writeFileSync(join(work, "wrangler.toml"), readFileSync(join(HERE, "wrangler.toml"), "utf8").replace(/\n\[build\][\s\S]*$/, "\n"));
writeFileSync(join(work, ".dev.vars"), `CRYPTOPANIC_TOKEN=${CP_TOKEN}\nINTAKE_TOKEN=${INTAKE}\n`);
const wrangler = join(HERE, "node_modules", ".bin", "wrangler");
const mig = spawnSync(wrangler, ["d1", "migrations", "apply", "djzs-news-intake", "--local", "--persist-to", state], { cwd: work, env: { ...childEnv, CI: "1" }, encoding: "utf8" });
if (mig.status !== 0) {
  console.error(mig.stdout, mig.stderr);
  process.exit(1);
}

const mock = await startMock(MOCK_PORT);
let devLog = "";
const dev = spawn(
  wrangler,
  ["dev", "--local", "--test-scheduled", "--ip", "127.0.0.1", "--port", String(DEV_PORT), "--persist-to", state, "--show-interactive-dev-session=false",
    "--var", `CP_BASE:${M}/api`, "--var", `KALSHI_BASE:${M}/kalshi`, "--var", `POLYMARKET_BASE:${M}/gamma`, "--var", "PAGE_DELAY_MS:0", "--var", "COMPARE_SOURCES:surf_news,youtube_intake"],
  { cwd: work, env: childEnv },
);
dev.stdout.on("data", (d) => (devLog += d));
dev.stderr.on("data", (d) => (devLog += d));

const api = async (path, { method = "GET", body } = {}) => {
  const r = await fetch(`${W}${path}`, { method, headers: { authorization: `Bearer ${INTAKE}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
};

try {
  for (let i = 0; i < 300; i++) {
    const r = await fetch(`${W}/api/health`).catch(() => null);
    if (r && r.status === 401) break;
    if (i === 299) throw new Error(`wrangler dev did not come up:\n${devLog.slice(-2000)}`);
    await sleep(300);
  }

  // One page of 20. Posts 201-207: seven outlets, one headline claim. Twelve rows stamped created_at ==
  // published_at (no publish time of their own); the other eight took 45 minutes to be listed.
  const now = Date.now();
  const outlets = ["Wire A", "Wire B", "Wire C", "Wire D", "Wire E", "Wire F", "Wire G"];
  const results = [];
  for (let k = 0; k < 20; k++) {
    const id = 220 - k;
    const pub = new Date(now - (60 + k) * 60_000);
    const echo = id >= 201 && id <= 207;
    results.push({
      id,
      slug: `p${id}`,
      title: echo ? `${outlets[id - 201]}: analyst says Bitcoin will reclaim $70K by Friday` : `Filler headline ${id} about q${(id * 7919).toString(36)} and z${(id * 104729).toString(36)}`,
      description: null,
      published_at: pub.toISOString(),
      created_at: new Date(pub.getTime() + (k < 12 ? 0 : 45 * 60_000)).toISOString(),
      kind: "news",
      source: { title: echo ? outlets[id - 201] : `Filler ${id}`, domain: `src${id}.example`, type: "feed", region: "en" },
      original_url: `https://src${id}.example/${id}`,
      url: `https://cryptopanic.com/news/${id}/synthetic`,
      instruments: [{ code: "BTC", title: "Bitcoin", slug: "bitcoin" }],
      votes: {},
      panic_score: null,
    });
  }
  await fetch(`${M}/__scenario`, { method: "POST", body: JSON.stringify({ token: CP_TOKEN, plan: "growth_weekly", pages: { 1: results } }) });
  const windowFrom = new Date(Date.now() - 1000).toISOString();
  await fetch(`${W}/__scheduled?cron=${encodeURIComponent("7,27,47 * * * *")}`);
  for (let i = 0; i < 100; i++) {
    const r = (await api("/api/runs?limit=1")).json?.runs?.[0];
    if (r?.finished_at) break;
    await sleep(100);
  }
  check("seed: 20 posts stored and derived", (await api("/api/health")).json.posts_total === 20 && (await api("/api/health")).json.posts_underived === 0);

  const claim = "Bitcoin will reclaim $70K by Friday";
  const venue = "series:coinbase:BTC-USD:daily-close";

  // 1. The v1.0 packets, exactly: bare booleans, no query, dated 2020. Refused at filing now.
  const v10Checks = [{ source: "surf_news", found: false, checked_at: "2020-01-01T00:00:00Z" }, { source: "youtube_intake", found: false, checked_at: "2020-01-01T00:00:00Z" }];
  const v10 = [];
  for (const id of [201, 202, 203, 204, 205, 206, 207]) v10.push(await api("/api/packets", { method: "POST", body: { post_id: id, claim_quote: claim, venue_ref: venue, checks: v10Checks } }));
  check("v1.0's packets (bare booleans, no query) are refused at filing", v10.every((r) => r.status === 400 && /query/.test(r.text)), v10.map((r) => r.status).join(","));

  // 2. A query and a record do not rescue a check dated before the post existed.
  const dated = [
    { source: "surf_news", found: false, query: "btc 70k reclaim friday", ref: "tests/q3/tape/ledger/2020-01-01.json@2020-01-01T00:00:00.000Z", checked_at: "2020-01-01T00:00:00Z" },
    { source: "youtube_intake", found: false, query: "scan channel list", ref: "uploads before the post", checked_at: "2020-01-01T00:00:00Z" },
  ];
  const old = await api("/api/packets", { method: "POST", body: { post_id: 201, claim_quote: claim, venue_ref: venue, checks: dated } });
  check("a check dated before this intake saw the post is refused", old.status === 422 && /older than/.test(old.text), old.text);

  // 2b. PKT-v1.2: a time left out is refused, not stamped with the filing time, and a stated time must agree
  // with the ledger row it points to. (Under PKT-v1.1 the omitted time defaulted to now and counted.)
  const before = "2020-01-01T00:00:00.000Z";
  const omitted = await api("/api/packets", { method: "POST", body: { post_id: 201, claim_quote: claim, venue_ref: venue, checks: [{ source: "surf_news", found: false, query: "btc 70k reclaim friday", ref: `tests/q3/tape/ledger/2020-01-01.json@${before}` }, dated[1]] } });
  check("a check with no time is refused, not given the filing time", omitted.status === 400 && /checked_at is required/.test(omitted.text), omitted.text);
  const relabeled = await api("/api/packets", { method: "POST", body: { post_id: 201, claim_quote: claim, venue_ref: venue, checks: [{ source: "surf_news", found: false, query: "btc 70k reclaim friday", ref: `tests/q3/tape/ledger/2020-01-01.json@${before}`, checked_at: new Date().toISOString() }, dated[1]] } });
  check("a check time that disagrees with its ledger row is refused", relabeled.status === 400 && /ref says the search ran at/.test(relabeled.text), relabeled.text);

  // 3. Evidenced misses on all seven echoes: each packet qualifies, the story counts once.
  const searchedAt = new Date().toISOString();
  const evidenced = [
    { source: "surf_news", found: false, query: "btc 70k reclaim friday", ref: `tests/q3/tape/ledger/synthetic.json@${searchedAt}`, checked_at: searchedAt },
    { source: "youtube_intake", found: false, query: "scan channel list, last 24h", ref: "uploads since the post, scan channel list", checked_at: searchedAt },
  ];
  const filed = [];
  for (const id of [201, 202, 203, 204, 205, 206, 207]) filed.push((await api("/api/packets", { method: "POST", body: { post_id: id, claim_quote: claim, venue_ref: venue, checks: evidenced } })).json);
  check("evidenced packets on the seven echoes are each filed VENUE_TIED", filed.every((p) => p?.state === "VENUE_TIED" && p.counted === true), JSON.stringify(filed.map((p) => p?.state)));

  // 4. The report request that graded v1.0 PASS: the window closed just now.
  const windowTo = new Date().toISOString();
  const rep = (await api(`/api/report?from=${encodeURIComponent(windowFrom)}&to=${encodeURIComponent(windowTo)}`)).json;
  check("seven packets qualify and count as one claim", rep.packets.qualifying_packets === 7 && rep.verdict.claims.counted === 1 && rep.verdict.claims.pass === false, JSON.stringify(rep.packets));
  check("the lag median reads the eight timestamped rows: 45 min, over the bar", rep.verdict.latency.median_minutes === 45 && rep.verdict.latency.pass === false && rep.verdict.latency.rows_used === 8 && rep.verdict.latency.rows_left_out === 12, JSON.stringify(rep.verdict.latency));
  check("the zero-lag artifact is still reported, not graded", rep.latency_minutes.ingest_lag.median === 0 && rep.latency_minutes.ingest_lag.share_exactly_zero === 0.6, JSON.stringify(rep.latency_minutes.ingest_lag));
  check("the grade stays INCOMPLETE until filing closes 24 hours after the window", rep.verdict.result === "INCOMPLETE" && rep.window.complete === false && Date.parse(rep.window.filing_closes) - Date.parse(windowTo) === 24 * 3_600_000, JSON.stringify(rep.window));
  check("no part of the verdict passes", rep.verdict.result !== "PASS" && !rep.verdict.claims.pass && !rep.verdict.latency.pass);
} catch (e) {
  failures.push(`exception: ${e.stack ?? e}`);
} finally {
  dev.kill("SIGTERM");
  await sleep(1500);
  mock.close();
}

check("token absent from the wrangler dev log", !devLog.includes(CP_TOKEN) && devLog.length > 0);
rmSync(work, { recursive: true, force: true });
console.log(`regression: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
