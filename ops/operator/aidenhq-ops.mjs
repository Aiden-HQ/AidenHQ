#!/usr/bin/env node
// The operator's helper for the new AidenHQ core: aiden-msg, tick, approvals, forms and
// owner-alerts behaviour over the owner MCP (POST <board>/mcp), the one machine door the core has. No dependencies.
//
//   aidenhq-ops.mjs login [--url <board url>] [--no-open]   one-time owner sign-in (OAuth, PKCE; paste the redirect URL back on a headless host)
//   aidenhq-ops.mjs msg [<T-n|WOR-n|agent>]  < message      a labelled operator post that wakes the agent
//   aidenhq-ops.mjs tick [<T-n|WOR-n>...]                   the watch summary
//   aidenhq-ops.mjs approvals [<write id>]                  pending approvals, or one write explained
//   aidenhq-ops.mjs forms [days]                            agents' open questions awaiting the owner
//   aidenhq-ops.mjs alerts [minutes]                        what the fleet told the owner, failed work, unhealthy apps
//   aidenhq-ops.mjs attach <T-n|WOR-n> <file>...          attach files (design references) to a task
//   aidenhq-ops.mjs call <tool> [json]                      any owner tool, raw
//
// Credentials: ~/.config/aidenhq-ops/ (AIDENHQ_OPS_DIR), mode 0600: the board URL and the OAuth tokens (1 h access, 30 day
// refresh, rotated on use, so refreshes run under one lock). The URL is also AIDENHQ_URL.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";

const DIR = process.env.AIDENHQ_OPS_DIR || join(homedir(), ".config", "aidenhq-ops");
const FILE = join(DIR, "tokens.json");
const LOCK = join(DIR, "refresh.lock");
// The core labels an owner-MCP post as the operator's in code (core.comments.operator, from the door it came in by), so the post needs
// no marker; the signature is for a person reading the thread.
const SIGNATURE = "(Sent by the owner's operator, an AI assistant, on the owner's behalf.)";

// Output never carries a terminal control: an agent's text could otherwise move the cursor or erase what the watch printed before it.
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;
const clean = (v) => String(v).replace(CONTROLS, "\uFFFD");
const say = (v) => process.stdout.write(`${clean(v)}\n`);
const die = (msg, code = 1) => (process.stderr.write(`${clean(msg)}\n`), process.exit(code));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Strings the core fences as untrusted data are read bare for logic and printed fenced as they came. ---
const FENCED = /^<untrusted-data source="[^"]*">([\s\S]*)<\/untrusted-data>$/;
const plain = (v) => (typeof v === "string" ? v.replace(FENCED, "$1").replace(/&lt;(\/?untrusted-data)/gi, "<$1") : v);
const oneLine = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
// Untrusted text for the page: cut to a line, then fenced again as data (the core's fence, its closing marker neutralised).
const shown = (v, n) => `<untrusted-data source="text">${oneLine(plain(v), n).replace(/<(\/?untrusted-data)/gi, "&lt;$1")}</untrusted-data>`;
const hhmm = (iso) => String(plain(iso) ?? "").slice(11, 16);

// --- Stored credentials ---
function read() {
  try {
    return JSON.parse(readFileSync(FILE, "utf8"));
  } catch {
    return undefined;
  }
}
function write(tokens) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const tmp = `${FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(tokens), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, FILE);
}
async function locked(fn) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try {
      closeSync(openSync(LOCK, "wx"));
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      // A lock older than a refresh could take is a dead process's.
      try {
        if (Date.now() - statSync(LOCK).mtimeMs > 30_000) rmSync(LOCK, { force: true });
      } catch {}
      if (i > 200) die("another aidenhq-ops is refreshing the sign-in and did not finish");
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(LOCK, { force: true });
  }
}
// The owner's bearer and sign-in only travel over HTTPS (plain HTTP to this machine's own loopback excepted), and are never
// forwarded by a redirect.
const secure = (u) => {
  const x = new URL(u);
  if (x.protocol === "https:" || (x.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(x.hostname))) return u;
  throw new Error(`refusing ${x.origin}: the owner's sign-in needs https (http only for 127.0.0.1)`);
};
const get = (u, init = {}) => fetch(secure(u), { redirect: "error", ...init });
const asJson = async (r) => {
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
};

async function refresh(stale) {
  return locked(async () => {
    // Another process may have refreshed while this one waited for the lock.
    const now = read();
    if (!now) throw new Error("not signed in: run aidenhq-ops.mjs login");
    if (now.refresh_token !== stale.refresh_token) return now;
    const r = await get(now.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: now.refresh_token, client_id: now.client_id, resource: now.resource }),
    });
    const j = await asJson(r);
    // Thrown, not exited: the lock is released on the way out, and the caller's handler ends the run.
    if (!r.ok || !j.access_token) throw new Error(`the sign-in could not be refreshed (${r.status} ${j.error ?? ""}): run aidenhq-ops.mjs login again`);
    const next = { ...now, access_token: j.access_token, refresh_token: j.refresh_token ?? now.refresh_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    write(next);
    return next;
  });
}
async function session() {
  let t = read();
  if (!t) die("not signed in: run aidenhq-ops.mjs login --url <board url>");
  secure(t.url);
  if (t.expires_at - 60_000 < Date.now()) t = await refresh(t);
  return t;
}

// --- The owner MCP ---
let rpcId = 0;
async function mcp(tool, args = {}) {
  let t = await session();
  const id = ++rpcId;
  const send = (tok) =>
    get(`${t.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } }),
    });
  let r = await send(t.access_token);
  if (r.status === 401) {
    t = await refresh(t);
    r = await send(t.access_token);
  }
  const j = await asJson(r);
  if (!r.ok) die(`${tool}: ${r.status} ${j.why ?? j.error ?? oneLine(j.raw, 200)}`);
  if (j.error) die(`${tool}: ${j.error.message ?? JSON.stringify(j.error)}`);
  // A reply that is not this call's JSON-RPC answer (a sign-in page behind a proxy, say) never counts as done.
  if (j.jsonrpc !== "2.0" || j.id !== id || !j.result || typeof j.result !== "object" || !Array.isArray(j.result.content)) die(`${tool}: the core's reply was not a tool result (is ${t.url} the board's address?)`);
  const res = j.result;
  if (res.isError) {
    const text = (res.content ?? []).map((c) => c.text ?? "").join(" ");
    const e = new Error(oneLine(text, 400));
    e.refused = true;
    throw e;
  }
  return res.structuredContent ?? {};
}
/** Every page of a list tool (a page stops at 25 items or about 5000 characters). */
async function pages(tool, args, key) {
  const out = [];
  let cursor;
  for (let i = 0; i < 40; i++) {
    const d = await mcp(tool, { ...args, ...(cursor ? { cursor } : {}) });
    out.push(...(d[key] ?? []));
    cursor = plain(d.next_cursor);
    if (!cursor) break;
  }
  return out;
}

// --- login ---
async function login(argv) {
  const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const url = (flag("--url") || process.env.AIDENHQ_URL || read()?.url || "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(url)) die("usage: aidenhq-ops.mjs login --url <the board's address> [--no-open]");
  const challenge = (await get(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).headers.get("www-authenticate") ?? "";
  const metaUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? `${url}/.well-known/oauth-protected-resource`;
  const meta = await (await get(metaUrl)).json();
  const as = await (await get(`${meta.authorization_servers[0].replace(/\/+$/, "")}/.well-known/oauth-authorization-server`)).json();
  const sock = createServer();
  await new Promise((r) => sock.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${sock.address().port}/callback`;
  const reg = await get(as.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_name: "AidenHQ operator scripts" }),
  });
  const client = await asJson(reg);
  if (!client.client_id) die(`registration refused: ${JSON.stringify(client)}`);
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(12).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirect, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state, resource: meta.resource, scope: "offline_access" });
  const link = `${secure(as.authorization_endpoint)}?${q}`;
  secure(as.token_endpoint);
  say(`Open this address, sign in as the owner and approve:\n\n${link}\n`);
  if (!argv.includes("--no-open") && process.platform === "darwin") spawn("open", [link], { stdio: "ignore", detached: true }).unref();
  // The browser lands on the loopback listener (same host) or, on a headless host, the pasted address carries the code.
  const got = await new Promise((resolve) => {
    const take = (u) => {
      const p = new URL(u, redirect).searchParams;
      if (p.get("state") === state && p.get("code")) resolve(p.get("code"));
    };
    sock.on("request", (req, res) => {
      res.end("Signed in. You can close this tab.");
      take(req.url);
    });
    if (process.stdin.isTTY) {
      process.stdout.write("On another machine? Paste the address the browser ended on (it starts with http://127.0.0.1) and press Enter:\n");
      createInterface({ input: process.stdin }).on("line", (l) => l.trim() && take(l.trim()));
    }
    setTimeout(() => resolve(undefined), 600_000).unref();
  });
  sock.close();
  if (!got) die("no sign-in within 10 minutes");
  const r = await get(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: got, redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier, resource: meta.resource }),
  });
  const j = await asJson(r);
  if (!r.ok || !j.access_token) die(`the sign-in was refused (${r.status} ${j.error ?? ""})`);
  write({ url, resource: meta.resource, token_endpoint: as.token_endpoint, client_id: client.client_id, access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 });
  say(`Signed in to ${url}. Credentials are in ${FILE}.`);
  process.exit(0);
}

// --- Task references: WOR-n ids are T-n (each issue keeps its number). ---
const taskRef = (a) => (/^(?:WOR|T)-(\d{1,12})$/i.test(a) ? `T-${/(\d+)$/.exec(a)[1]}` : /^[0-9a-f-]{36}$/i.test(a) ? a : undefined);

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

// aiden-msg: the post is the owner's comment, labelled the operator's by the door it comes through; a comment on a closed chat
// reopens it and queues the agent's input (work/decide.ts).
async function msg(argv) {
  const target = argv[0];
  const text = (await readStdin()).replace(/\s+$/, "");
  if (!text) die("usage: aidenhq-ops.mjs msg [<T-n|WOR-n|agent key>] < message (the message is empty)");
  const body = `${text}\n\n${SIGNATURE}`;
  const ref = target ? taskRef(target) : undefined;
  if (ref) {
    await mcp("update_task", { id: ref, action: "comment", text: body });
    say(`200 ${ref}`);
  } else {
    // No task: the agent's own chat, made on the first message; no name means the team's lead, as the core resolves it.
    const d = await mcp("ask", { ...(target ? { agent: target } : {}), text: body, wait_seconds: 0 });
    say(`200 ${plain(d.chat)}`);
  }
}

const roster = async () => (await mcp("fleet")).roster ?? [];

// approvals: the core's records are writes with a decision.
async function approvals(argv) {
  if (argv[0]) {
    const d = await mcp("approvals", { id: argv[0] }).catch((e) => (e.refused ? undefined : Promise.reject(e)));
    say(JSON.stringify(d?.explanation ?? { error: "no such record" }));
    return;
  }
  for (const r of await pages("approvals", { state: "pending" }, "approvals")) {
    say(JSON.stringify({ id: plain(r.id), decision: plain(r.decision?.id), digest: plain(r.decision?.digest), kind: `${plain(r.connection)}.${plain(r.tool)}`, state: plain(r.state), identifier: plain(r.task?.identifier) ?? null, task: plain(r.task?.id) ?? null, agent: plain(r.agent?.key) ?? null }));
  }
}

// Every needs-you row, Home's newest ten first and then `status needs_from` pages (50 a page) to the end.
async function needsRows() {
  const home = await mcp("status");
  const rows = [...(home.needs?.rows ?? [])];
  let from = rows.length;
  for (let i = 0; i < 400 && from < Number(home.needs?.total ?? 0); i++) {
    const d = await mcp("status", { needs_from: from });
    rows.push(...(d.needs?.rows ?? []));
    if (d.next_offset == null) break;
    from = Number(d.next_offset);
  }
  return { rows, home };
}

// forms: an agent's open question is a needs-you `answer` row (the reply wait it opened), already limited to the unanswered.
async function forms(argv, headersOnly = false) {
  // Every open question, unless the caller names a number of days.
  const days = argv[0] === undefined ? undefined : Number(argv[0]);
  const { rows: all } = await needsRows();
  const rows = all.filter((r) => plain(r.kind) === "answer" && (days === undefined || Date.parse(plain(r.since)) > Date.now() - days * 86_400_000));
  for (const x of rows) {
    say(`== ${plain(x.task.identifier)} (waiting_owner) ${plain(x.since).slice(0, 16)}`);
    if (headersOnly) continue;
    say(shown(x.question?.text, 700));
    for (const q of x.questions ?? []) say(`  Q: ${shown(q.question, 300)}  [${(q.options ?? []).map((o) => shown(o, 120)).join(" | ")}]`);
  }
}

// owner-alerts: what reached the owner, plus failures and unhealthy apps. Host-level checks (the
// generations file, compose logs, the Slack DM read with the bot token) have no API; the updater and the monitoring module own them.
async function alerts(argv) {
  const minutes = Number(argv[0] ?? 30);
  const since = Date.now() - minutes * 60_000;
  const { rows: needs, home } = await needsRows();
  // Home's "since" is the Board's unread digest: what changed since the owner last looked there, not a log of messages sent
  // in a window, so it is listed whole under that name.
  say("== changed since the owner last looked on the Board (the unread digest)");
  for (const i of home.since?.items ?? []) say(`  ${hhmm(i.at)} ${plain(i.agent?.name) ?? "system"} ${plain(i.kind)}: ${shown(i.text?.text ?? i.text, 240)}`);
  say(`== failed work needing the owner`);
  for (const r of needs) if (plain(r.kind) === "failed") say(`  ${plain(r.task.identifier)} ${plain(r.agent?.key)} ${shown(r.why?.text, 200)}`);
  say(`== apps not healthy`);
  const apps = await mcp("apps").catch((e) => (e.refused ? { apps: [], note: e.message } : Promise.reject(e)));
  for (const a of apps.apps ?? []) {
    const name = plain(a.name);
    const live = a.status;
    if (!live) say(`  ${name} no container`);
    else if (live.healthy !== true) say(`  ${name} ${plain(live.state)} (not healthy, restarts ${live.restarts ?? 0})`);
    const last = a.last;
    if (last && plain(last.state) !== "healthy" && Date.parse(plain(last.at)) >= since) say(`  deploy ${name} gen ${last.gen} ${String(plain(last.sha) ?? "").slice(0, 8)} ${plain(last.state)} ${shown(last.detail, 120)} ${hhmm(last.at)}`);
  }
}

// Same preview length as the core's get_task; longer comments point at the exact part to read whole.
const CHAT_PREVIEW = 1500;

// tick
async function tick(argv) {
  const ids = [...new Set([...(process.env.AIDENHQ_TICK_TASKS ?? "").split(/[\s,]+/).filter(Boolean), ...argv].map(taskRef).filter(Boolean))];
  const agents = await roster();
  // The team's lead: the one agent that reports to no one (as `ask` resolves it); several leads means no single chat to show.
  const leads = agents.filter((a) => a.reportsTo == null && a.state !== "paused" && a.internal === false);
  const page = leads.length === 1 ? await mcp("fleet", { agent: plain(leads[0].key) }) : {};
  const chat = plain(page.chatTask);
  if (chat) {
    const t = await mcp("get_task", { id: chat, limit: 3 });
    const id = oneLine(plain(t.task?.identifier ?? chat), 80);
    const cut = new Set((t.cut ?? []).map((x) => plain(x)));
    say(`== Aiden chat ${id} (last 3)`);
    for (const c of t.thread ?? []) {
      const commentId = plain(c.id);
      const body = oneLine(plain(c.body), CHAT_PREVIEW + 1);
      const hint = cut.has(commentId) || body.length > CHAT_PREVIEW ? ` [truncated; read it whole with aidenhq-ops.mjs call get_task '${JSON.stringify({ id, part: oneLine(commentId, 80) })}']` : "";
      say(`${hhmm(c.createdAt)} ${plain(c.author?.kind) === "agent" ? String(plain(c.author?.name) ?? "agent").slice(0, 8) : "owner"} ${shown(body, CHAT_PREVIEW)}${hint}`);
    }
  } else {
    say("== Aiden chat (last 3)");
    say("(no chat yet)");
  }
  say("== tasks");
  for (const id of ids) {
    const t = await mcp("get_task", { id, limit: 1 }).catch((e) => (e.refused ? { task: { identifier: id, status: e.message, title: "" } } : Promise.reject(e)));
    say(`${plain(t.task.identifier)} ${plain(t.task.status)} ${shown(t.task.title, 60)}`);
  }
  say("== live runs");
  for (const a of agents) if (["working", "queued"].includes(plain(a.state))) say(`${plain(a.name)} ${plain(a.state)} (running ${a.running}, queued ${a.queued})`);
  say("== pending approvals");
  await approvals([]);
  say("== open forms (agent questions awaiting the owner)");
  await forms([], true);
  await alerts(["30"]);
}

// maintainer-tick.sh's fleet half
async function find(argv) {
  const rows = await pages("tasks", { text: argv.join(" "), limit: 25 }, "tasks");
  for (const t of rows.slice(0, 6)) say(`  ${plain(t.identifier)} ${plain(t.status)} ${plain(t.updatedAt ?? t.activityAt ?? "").slice(11, 16)} ${shown(t.title, 60)}`);
}

// attach: each file is one attach_file call (25 MB at most).
const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf", txt: "text/plain", md: "text/plain", html: "text/html" };
async function attach(argv) {
  const [target, ...files] = argv;
  const id = target ? taskRef(target) : undefined;
  if (!id || !files.length) die("usage: aidenhq-ops.mjs attach <T-n|WOR-n> <file>...");
  for (const f of files) {
    const name = f.split("/").pop();
    const bytes = readFileSync(f);
    const mime = MIME[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";
    await mcp("attach_file", { id, name, mime, data: bytes.toString("base64") });
    say(`${name} 200`);
  }
}

async function call(argv) {
  const [tool, json] = argv;
  if (!tool) die("usage: aidenhq-ops.mjs call <tool> [json arguments]");
  say(JSON.stringify(await mcp(tool, json ? JSON.parse(json) : {}), null, 2));
}

const [cmd, ...rest] = process.argv.slice(2);
const commands = { login, msg, attach, tick, approvals, forms, alerts, find, call };
if (!commands[cmd]) die(`usage: aidenhq-ops.mjs ${Object.keys(commands).join("|")} ...`, 2);
if (process.env.AIDENHQ_URL && cmd !== "login" && existsSync(FILE)) {
  const t = read();
  if (t && t.url !== process.env.AIDENHQ_URL.replace(/\/+$/, "")) die(`signed in to ${t.url}, not ${process.env.AIDENHQ_URL}: run login --url`);
}
await commands[cmd](rest).catch((e) => die(e.refused ? `refused: ${e.message}` : `${e.message ?? e}`));
