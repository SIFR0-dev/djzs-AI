#!/usr/bin/env node
/**
 * Admin client for djzs-news-intake. Every command that reads a key or touches the network is here, in
 * the repo, per tests/q3/SCAN_SPEC.md §10.3: nothing to paste. Node 22, no dependencies.
 * Run from this folder:  node scripts/intake.mjs <command> [flags]
 *
 *   init                          make the admin token; write .intake.env and .secrets.json (both gitignored)
 *   token                         ask for the CryptoPanic API token (hidden) and add it to .secrets.json
 *   push-secrets                  wrangler secret bulk .secrets.json, then delete .secrets.json
 *   health                        config, budget, last run, token present or not
 *   pull                          one run now (the first live call is the access test)
 *   runs [--limit N]              recent runs
 *   calls [--limit N]             recent HTTP calls: status, outcome, excerpt of any error body
 *   derive [--rebuild]            apply the rules to underived posts; --rebuild recomputes all of them
 *   queue [--since ISO] [--all] [--limit N]    stories to read, falsifier wording first
 *   export [--from ISO] [--to ISO] [--csv] [--out FILE]   posts with derived fields (default into exports/)
 *   packet FILE.json              file a candidate claim through the quote gate
 *   packets                       list filed packets
 *   withdraw ID --reason TEXT     withdraw a packet (its row and hash stay)
 *   report [--from ISO] [--to ISO]  the day-7 grade (pre-registered rule, src/report.ts)
 *   verify-pull CALL_ID           re-hash a stored page and compare with its receipt
 *
 * Prints no secret, ever: only that a value is set, and the paths it wrote.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ENV_FILE = process.env.INTAKE_ENV_FILE ?? join(ROOT, ".intake.env"); // override used by test/integration.mjs
const SECRETS_FILE = join(ROOT, ".secrets.json");
const DEFAULT_URL = "https://djzs-news-intake.easy-less-spoil.workers.dev";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(`--${name}`);
const opt = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const die = (msg) => {
  console.error(`intake: ${msg}`);
  process.exit(1);
};
const print = (v) => console.log(JSON.stringify(v, null, 2));

function readEnv() {
  if (!existsSync(ENV_FILE)) die("no .intake.env here. Run: node scripts/intake.mjs init");
  const env = {};
  for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  if (!env.INTAKE_TOKEN) die(".intake.env has no INTAKE_TOKEN");
  return { url: (env.INTAKE_URL || DEFAULT_URL).replace(/\/+$/, ""), token: env.INTAKE_TOKEN };
}

async function api(path, { method = "GET", body } = {}) {
  const { url, token } = readEnv();
  let r;
  try {
    r = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  } catch (e) {
    die(`could not reach ${url} (${e.cause?.code ?? e.message})`);
  }
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
}
const show = (r) => {
  r.json ? print(r.json) : console.log(r.text);
  if (r.status >= 400) process.exit(1);
};
const q = (pairs) => {
  const s = new URLSearchParams(Object.entries(pairs).filter(([, v]) => v != null && v !== false).map(([k, v]) => [k, v === true ? "1" : String(v)])).toString();
  return s ? `?${s}` : "";
};

function readSecrets() {
  return existsSync(SECRETS_FILE) ? JSON.parse(readFileSync(SECRETS_FILE, "utf8")) : {};
}
function writePrivate(path, text) {
  writeFileSync(path, text, { mode: 0o600 });
}

function askHidden(prompt) {
  if (!process.stdin.isTTY) die("run this in a terminal: the token is read from a hidden prompt, never from a pipe or an argument");
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = () => {};
    process.stdout.write(prompt);
    rl.question("", (a) => {
      rl.close();
      process.stdout.write("\n");
      resolve(a);
    });
  });
}

const commands = {
  async init() {
    if (existsSync(ENV_FILE) && !flag("force")) die(".intake.env already exists (use --force to replace it, which also needs a new push-secrets)");
    const token = randomBytes(32).toString("hex");
    writePrivate(ENV_FILE, `INTAKE_URL=${opt("url") ?? DEFAULT_URL}\nINTAKE_TOKEN=${token}\n`);
    writePrivate(SECRETS_FILE, `${JSON.stringify({ ...readSecrets(), INTAKE_TOKEN: token }, null, 2)}\n`);
    console.log(`wrote ${ENV_FILE} and ${SECRETS_FILE} (mode 600, gitignored). Next: node scripts/intake.mjs token`);
  },

  async token() {
    let v = await askHidden("CryptoPanic API token (hidden, press Enter): ");
    v = v.replace(/\x1b\[20[01]~/g, "").trim(); // bracketed-paste markers: the corruption a pasted secret suffered once before
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(v)) die("that does not look like an API token (expected 20-128 letters, digits, - or _); nothing written");
    if (!/^[0-9a-f]{40}$/.test(v)) console.warn("intake: note: not 40 hex characters, the shape CryptoPanic keys have had so far. Kept as entered.");
    writePrivate(SECRETS_FILE, `${JSON.stringify({ ...readSecrets(), CRYPTOPANIC_TOKEN: v }, null, 2)}\n`);
    console.log(`added CRYPTOPANIC_TOKEN to ${SECRETS_FILE}. Next: node scripts/intake.mjs push-secrets`);
  },

  async "push-secrets"() {
    if (!existsSync(SECRETS_FILE)) die("no .secrets.json: run init and/or token first");
    const names = Object.keys(readSecrets());
    console.log(`uploading ${names.join(", ")} with wrangler secret bulk`);
    const r = spawnSync(join(ROOT, "node_modules", ".bin", "wrangler"), ["secret", "bulk", SECRETS_FILE], { cwd: ROOT, stdio: "inherit" });
    if (r.status !== 0) die("wrangler secret bulk failed; .secrets.json kept so you can retry");
    rmSync(SECRETS_FILE);
    console.log("secrets set; .secrets.json deleted. Check: node scripts/intake.mjs health");
  },

  health: async () => show(await api("/api/health")),
  pull: async () => show(await api("/api/pull", { method: "POST" })),
  runs: async () => show(await api(`/api/runs${q({ limit: opt("limit") })}`)),
  calls: async () => show(await api(`/api/calls${q({ limit: opt("limit") })}`)),

  async derive() {
    let r = await api("/api/derive", { method: "POST", body: { rebuild: flag("rebuild"), limit: 500 } });
    show(r);
    while (r.json?.remaining > 0) {
      r = await api("/api/derive", { method: "POST", body: { limit: 500 } });
      show(r);
    }
  },

  queue: async () => show(await api(`/api/queue${q({ since: opt("since"), all: flag("all"), limit: opt("limit") })}`)),

  async export() {
    const csv = flag("csv");
    const r = await api(`/api/export${q({ from: opt("from"), to: opt("to"), format: csv ? "csv" : null })}`);
    if (r.status >= 400) show(r);
    const out = opt("out") ?? join(ROOT, "exports", `posts-${new Date().toISOString().replace(/[:.]/g, "-")}.${csv ? "csv" : "json"}`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, csv ? r.text : `${JSON.stringify(r.json, null, 2)}\n`);
    console.log(`wrote ${out}${r.json ? ` (${r.json.count} posts)` : ""}`);
  },

  async packet() {
    const file = rest.find((a) => !a.startsWith("--"));
    if (!file || !existsSync(file)) die("usage: packet FILE.json");
    show(await api("/api/packets", { method: "POST", body: JSON.parse(readFileSync(file, "utf8")) }));
  },
  packets: async () => show(await api(`/api/packets${q({ limit: opt("limit") })}`)),
  async withdraw() {
    const id = rest.find((a) => /^\d+$/.test(a));
    if (!id || !opt("reason")) die('usage: withdraw ID --reason "why"');
    show(await api(`/api/packets/${id}/withdraw`, { method: "POST", body: { reason: opt("reason") } }));
  },

  async report() {
    const r = await api(`/api/report${q({ from: opt("from"), to: opt("to") })}`);
    if (r.json?.verdict?.plain) console.log(`${r.json.verdict.result}: ${r.json.verdict.plain}\n`);
    else if (r.json?.plain) console.log(`${r.json.plain}\n`);
    show(r);
  },

  async "verify-pull"() {
    const id = rest.find((a) => /^\d+$/.test(a));
    if (!id) die("usage: verify-pull CALL_ID");
    const r = await api(`/api/pulls/${id}`);
    if (r.status !== 200) show(r);
    const got = createHash("sha256").update(r.json.body).digest("hex");
    console.log(got === r.json.sha256 ? `OK  call ${id}: body re-hashes to ${got}` : `MISMATCH  call ${id}: stored ${r.json.sha256}, recomputed ${got}`);
    if (got !== r.json.sha256) process.exit(1);
  },
};

if (!cmd || !commands[cmd]) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(2, 21).map((l) => l.replace(/^ \* ?/, "")).join("\n"));
  process.exit(cmd ? 1 : 0);
}
await commands[cmd]();
