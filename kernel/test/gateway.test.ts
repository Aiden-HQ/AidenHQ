// End to end against a fake OpenRouter and a fake control plane: attribution, billed cost in the ledger, the task cap → 402
// with the delegator told once, the daily reset of a chat task, the install's day and month limits on every caller, and no
// way to switch them off (G10).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usageTap } from "../src/gateway/lib.ts";
import { classifyError, marksCache } from "../../modules/models-openrouter/src/adapter.ts";
import { gateway } from "./gateway-rig.ts";
import { createGateway } from "../src/gateway/lib.ts";
import { ProviderError, type ProviderState } from "../sdk/src/provider.ts";
import { errorKind } from "../sdk/src/responses.ts";
import { mintToken } from "../src/gateway/token.ts";
import { modelsList } from "./models-list.ts";

const serve = (handler) => new Promise((r) => { const s = http.createServer(handler).listen(0, "127.0.0.1", () => r({ s, url: `http://127.0.0.1:${s.address().port}` })); });
const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
// OpenRouter's models list as these tests stub it (USD per million tokens): a call reserves about $0.004, well under what the
// fake upstream bills ($0.03).
const price = { in: 1, cached_in: 0.1, out: 1, max_output: 4096 };
const LIST = await modelsList({ "~deepseek/deepseek-flash-latest": price, breaks: price, m: price, "anthropic/claude-haiku-5.5": price });
const modelsUrl = LIST.url;
// A token signed by hand (`ahqj_<payload>.<hmac>`): a fast lane's turn token as the chat lane signs it, or a forged kind.
const signed = (secret, p, now) => { const body = Buffer.from(JSON.stringify({ i: null, c: null, x: now + 3600_000, ...p })).toString("base64url"); return `ahqj_${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`; };

test("gateway: attribution, billed cost, the task cap, the delegator told once, daily reset, no off switch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  const secrets = { openrouter_key: "sk-real", gateway_job_secret: "job-secret", gateway_lane_secret: "lane-secret", gateway_board_key: "gw-board", gateway_source_key: "src-key", paperclip_board_key: "pc-board", board_internal_token: "internal" };
  const grantsFile = join(dir, "grants.json");
  writeFileSync(grantsFile, JSON.stringify({ agents: { ag1: { key: "aiden", rev: "abc123" }, ag2: { key: "eng" } } }));
  const settingsFile = join(dir, "gateway.json");
  writeFileSync(settingsFile, JSON.stringify({ task_usd: 0.08 }));
  let cost = 0.03;
  const seen = [];
  const asked = [];
  const upstream = await serve((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const body = JSON.parse(b);
      seen.push({ auth: req.headers.authorization, zdr: body.provider?.zdr, url: req.url });
      asked.push(body.models ? [body.model, body.models] : body.model);
      const id = `gen-${seen.length}`;
      if (body.model === "breaks") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(`data: {"id":"${id}"}\n\n`); return setTimeout(() => res.destroy(), 20); }
      if (req.url.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id, model: "deepseek/v4", choices: [{ delta: { content: "hi" } }], usage: null })}\n\n`);
        res.end(`data: ${JSON.stringify({ id, model: "deepseek/v4", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 }, cost } })}\n\ndata: [DONE]\n\n`);
      } else json(res, 200, { id, model: "deepseek/v4", output: [], usage: { input_tokens: 10, output_tokens: 5, cost } });
    });
  });
  const issues = { iss1: { labels: [] }, chat1: { labels: [{ name: "chat" }] } };
  const runs = { run1: "iss1", run2: "iss1", h1: "iss1", c1: "chat1", c2: "chat1", c3: "chat1" };
  const paperclip = await serve((req, res) => {
    const auth = String(req.headers.authorization).slice(7);
    if (auth !== "pc-board") return json(res, 403, {});
    const m = /^\/api\/issues\/(\w+)$/.exec(req.url);
    if (m && issues[m[1]]) return json(res, 200, issues[m[1]]);
    json(res, 404, {});
  });
  // What the task's delegator was told (main.ts: a wake notice on the parent, else the owner).
  const told = [];
  let now = Date.parse("2026-11-13T10:00:00Z");
  // A kernel job of `agent` on its run's task: one token per job (its hash is the run key), expiring at `exp` (seconds) if given.
  const T0 = now, minted = new Map();
  const jobToken = (agent, job, exp) => {
    const k = `${agent}/${job}/${exp}`;
    if (!minted.has(k)) minted.set(k, mintToken("job-secret", { kind: "job", job, agentId: agent, issueId: runs[job] ?? null, ttlMs: exp ? exp * 1000 - T0 : 365 * 864e5 }, T0));
    return minted.get(k);
  };
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile, settingsFile, secret: (n) => secrets[n] ?? "", upstream: upstream.url, modelsUrl, paperclipUrl: paperclip.url, tellDelegator: async (task, text) => void told.push([task, text]), jobLive: () => true, now: () => now });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { for (const x of [upstream, paperclip, front]) x.s.close(); gw.close(); });

  const call = async (cred, { path = "/api/v1/chat/completions", model = "~deepseek/deepseek-flash-latest", models } = {}) => {
    const res = await fetch(front.url + path, { method: "POST", headers: { authorization: `Bearer ${cred}`, "content-type": "application/json" }, body: JSON.stringify({ model, models, stream: true, messages: [] }) });
    return { status: res.status, text: await res.text() };
  };
  // The ledger's settled and cut-off calls, oldest first (in-flight reservations aside).
  const usage = async () => gw.db.prepare("SELECT key, at, agent_id AS agentId, component, model, input, cached, output, cost_usd AS costUsd, run_key AS runKey, run_id AS runId, issue_id AS issueId, rev, kind, ms, status FROM calls WHERE status != 'reserved' ORDER BY at, key").all();

  // A kernel job: billed, attributed to its agent, run (the job) and task, with the rev; the real key goes upstream, ZDR forced.
  const r1 = await call(jobToken("ag1", "run1"));
  assert.equal(r1.status, 200);
  assert.match(r1.text, /\[DONE\]/);
  assert.deepEqual(seen[0], { auth: "Bearer sk-real", zdr: true, url: "/chat/completions" });
  let rows = await usage();
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], runKey: rows[0].runKey.length }, { key: "gen-1", at: rows[0].at, agentId: "ag1", component: "agent", model: "deepseek/v4", input: 60, cached: 40, output: 20, costUsd: 0.03, runKey: 64, runId: "run1", issueId: "iss1", rev: "abc123", kind: "agent", ms: 0, status: "ok" });

  // Unknown credentials are refused, and so is the old agent-kind token under the job secret (only a lane signs that kind).
  assert.equal((await call("sk-guess")).status, 401);
  assert.equal((await call(mintToken("wrong", { kind: "reviewer" }, now))).status, 401);
  assert.equal((await call(signed("job-secret", { k: "agent", a: "ag2", i: "iss9" }, now), { path: "/api/v1/responses" })).status, 401);

  // A fast chat lane's turn token: an agent call, attributed to the lane; the lane secret never mints a system kind.
  assert.equal((await call(signed("lane-secret", { k: "agent", a: "ag2", c: "Aria" }, now))).status, 200);
  assert.equal((await call(mintToken("lane-secret", { kind: "reviewer" }, now))).status, 401);
  rows = await usage();
  assert.deepEqual([rows[1].agentId, rows[1].component, rows[1].kind], ["ag2", "Fast lane: Aria", "agent"]);

  // The board's side chat (its own key): a call of its own kind, with no agent behind it.
  assert.equal((await call("gw-board")).status, 200);
  rows = await usage();
  assert.deepEqual([rows[2].agentId, rows[2].component, rows[2].kind], [null, "Board side chat", "aside"]);

  // Task cap $0.08 (settings.task_usd): the agent's calls on iss1, from any of its runs, go ahead while the task's spend is
  // below it ($0.03, $0.06, then $0.09); the next is refused, and whoever asked for the task is told once.
  assert.equal((await call(jobToken("ag1", "run1"))).status, 200);
  assert.equal((await call(jobToken("ag1", "run2"))).status, 200);
  const refused = await call(jobToken("ag1", "run2"));
  assert.equal(refused.status, 402);
  const err = JSON.parse(refused.text).error;
  assert.equal(err.type, "cap_reached");
  assert.match(err.message, /^task spend cap reached: this task's \$0\.09 of \$0\.08 \(settings\.task_usd\); this task stops here; whoever asked for it has been told$/);
  for (let i = 0; i < 5; i++) assert.equal((await call(jobToken("ag1", "run1"))).status, 402); // Codex retries a 402 five times
  assert.deepEqual(told.map(([task]) => task), ["iss1"]);
  assert.match(told[0][1], /^Task spend cap reached: .*\$0\.09 of \$0\.08/);
  assert.equal((await usage()).filter((r) => r.status === "cap_reached").length, 2); // one per run key
  assert.deepEqual(gw.exhausted("ag1", "iss1").map((o) => o.scope), ["task"]);
  // The refusals are on the run's ledger key, as the limits they named: what the kernel reads to end a judged run at a spend
  // limit even when the eval it ran is too old to report one.
  const run1 = createHash("sha256").update(jobToken("ag1", "run1")).digest("hex");
  assert.deepEqual(gw.refusedByKey(run1), ["task"]);
  assert.deepEqual(gw.refusedByKey(createHash("sha256").update("no such token").digest("hex")), []);
  // Handed to another agent, the task keeps what it spent.
  assert.equal((await call(jobToken("ag2", "h1"))).status, 402);
  assert.deepEqual(gw.exhausted("ag2", "iss1").map((o) => o.scope), ["task"]);
  // The owner raises the task's limit (settings.task_usd): a later call on the same run key goes through, and the refusal
  // stays on that key. A case the limit cut was never judged, and a call settling after it doesn't un-cut it: a concurrent
  // eval's in-flight calls are exactly that, so an older harness must not be able to credit the cut case.
  writeFileSync(settingsFile, JSON.stringify({ task_usd: 0.16 }));
  assert.equal((await call(jobToken("ag1", "run1"))).status, 200);
  assert.deepEqual(gw.refusedByKey(run1), ["task"], "the refusal is never cleared by a later settled call");
  writeFileSync(settingsFile, JSON.stringify({ task_usd: 0.08 }));

  // The monitoring module's metrics (a textfile gateway.ts writes; no route): agent keys as labels.
  assert.equal((await fetch(`${front.url}/metrics`)).status, 404);
  const text = gw.metricsText();
  assert.match(text, /^aidenhq_gateway_cap_refusals_today\{agent="aiden",kind="agent"\} 2$/m);
  assert.match(text, /^aidenhq_gateway_spend_usd_today\{agent="eng",kind="agent"\} 0\.03$/m); // its fast lane turn
  assert.doesNotMatch(text, /ag1|sk-real/); // ids and secrets never ride along
  for (const l of text.trim().split("\n")) assert.match(l, /^(# (HELP|TYPE) \w+ .+|[a-z_]+(\{[^}]*\})? -?\d+(\.\d+)?)$/);

  // An expired job token is refused even once its run key is settled.
  const exp = Math.floor(now / 1000) + 60;
  assert.equal((await call(jobToken("ag1", "run3", exp))).status, 200);
  now += 120_000;
  assert.equal((await call(jobToken("ag1", "run3", exp))).status, 401);

  // OpenRouter's stream breaks mid-body: the call still lands in the ledger as `unsettled` until OpenRouter's record of its
  // generation trues it up, charged what is known used (the input's estimate and the text streamed: none here), not its reservation.
  await call(jobToken("ag1", "run4"));
  await call(jobToken("ag1", "run4"), { model: "breaks" }).catch(() => {});
  const aborted = (await usage()).filter((r) => r.status === "unsettled");
  assert.deepEqual(aborted.map((r) => r.runId), ["run4"]);
  assert.ok(aborted[0].costUsd > 0 && aborted[0].costUsd < 0.004096, String(aborted[0].costUsd));

  // A chat task's cap counts the UTC day: refused at $0.09 today, open again tomorrow.
  for (const r of ["c1", "c2", "c3"]) await call(jobToken("ag1", r));
  const chatRefused = await call(jobToken("ag1", "c3"));
  assert.equal(chatRefused.status, 402);
  assert.equal(told.at(-1)[0], "chat1");
  assert.deepEqual(gw.exhausted("ag1", "chat1").map((o) => o.scope), ["task"], "admission reads a chat task's cap by the day too");
  now += 864e5;
  assert.equal((await call(jobToken("ag1", "c3"))).status, 200);
  for (const r of [refused, chatRefused]) assert.doesNotMatch(JSON.parse(r.text).error.message, /usage limit|rate[- ]?limit|try again|quota|capacity|429|service unavailable|temporary|spawn|ENOENT|\d{4}-\d{2}-\d{2}|\d+:\d\d/i);

  // A grader token names the agent it is billed to.
  assert.equal((await call(mintToken("job-secret", { kind: "grader", agentId: "ag2", issueId: "g2", component: "Grader" }, now))).status, 200);
  assert.equal((await usage()).filter((r) => r.kind === "grader" && r.status === "ok").at(-1).agentId, "ag2");

  // A call with no agent has no task cap. The old kill switch is gone: a stale enforce_caps: false still refuses (G10).
  const reviewer = mintToken("job-secret", { kind: "reviewer", issueId: "iss1" }, now);
  cost = 5;
  assert.equal((await call(reviewer)).status, 200);
  assert.equal((await call(reviewer)).status, 200);
  assert.equal((await call("src-key")).status, 200);
  writeFileSync(settingsFile, JSON.stringify({ task_usd: 0.08, enforce_caps: false }));
  assert.equal((await call(jobToken("ag1", "run1"))).status, 402);
  rows = await usage();
  assert.deepEqual(rows.filter((r) => r.kind === "reviewer").map((r) => r.component), ["AI reviewer", "AI reviewer"]);
  assert.equal(rows.filter((r) => r.kind === "source").length, 1);

  // An advisor call is counted against the caller's run as kind advisor.
  assert.equal((await call(mintToken("job-secret", { kind: "job", job: "j-adv", agentId: "ag2", issueId: "iss9" }, now), { path: "/advisor/api/v1/chat/completions" })).status, 200);
  const last = (await usage()).at(-1);
  assert.deepEqual([last.kind, last.agentId, last.issueId], ["advisor", "ag2", "iss9"]);
});

test("gateway: a Paperclip run JWT, a launcher run token and the old harness key are no credentials", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), JSON.stringify({ agents: {} }));
  writeFileSync(join(dir, "gateway.json"), "{}");
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => (n === "gateway_harness_key" ? "harness-key" : "") });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { front.s.close(); gw.close(); });
  for (const cred of ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZzEifQ.sig", "ahqc_x", "harness-key"]) {
    const res = await fetch(`${front.url}/api/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${cred}`, "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [] }) });
    assert.equal(res.status, 401, cred);
  }
});

test("gateway: a charge for spend made with no hold settles in the ledger and counts against the day's limit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  const secrets = { openrouter_key: "sk-real", gateway_job_secret: "job-secret", gateway_board_key: "gw-board" };
  const grantsFile = join(dir, "grants.json");
  writeFileSync(grantsFile, JSON.stringify({ agents: { ag1: { key: "aiden" } } }));
  const settingsFile = join(dir, "gateway.json");
  writeFileSync(settingsFile, JSON.stringify({ install_day_usd: 1 }));
  const now = Date.parse("2026-11-18T10:00:00Z");
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile, settingsFile, secret: (n) => secrets[n] ?? "", jobLive: () => true, now: () => now });
  t.after(() => gw.close());
  const runKey = createHash("sha256").update("holdless").digest("hex");
  // Spend whose hold the cap refused: charged settled, never held, and it counts as an agent's spend on the day.
  gw.charge({ runKey, agentId: "ag1", runId: "j-0123456789abcdef", issueId: "iss1", perpetual: true }, { input: 10, cached: 0, output: 5, costUsd: 0.03, model: "m", key: "charge:h1" });
  // A retry under the same key (a crash before the hold was cleared) records nothing twice.
  gw.charge({ runKey, agentId: "ag1", runId: "j-0123456789abcdef", issueId: "iss1", perpetual: true }, { input: 10, cached: 0, output: 5, costUsd: 0.03, model: "m", key: "charge:h1" });
  assert.equal(gw.spentByKey(runKey), 0.03, "the charge is a settled call against the run's key, recorded once");
  const rows = gw.db.prepare("SELECT status, cost_usd FROM calls WHERE run_key = ?").all(runKey) as { status: string; cost_usd: number }[];
  assert.deepEqual(rows.map((r) => [r.status, r.cost_usd]), [["ok", 0.03]], "settled, not reserved");
});

test("gateway: the install's day and month limits count every call, every caller; the owner is told once per limit; the spend summary", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  const secrets = { openrouter_key: "sk-real", gateway_job_secret: "job-secret", gateway_board_key: "gw-board", gateway_source_key: "src-key" };
  const grantsFile = join(dir, "grants.json");
  writeFileSync(grantsFile, JSON.stringify({ agents: { ag1: { key: "aiden" } } }));
  const settingsFile = join(dir, "gateway.json");
  writeFileSync(settingsFile, JSON.stringify({ install_day_usd: 0.05, install_month_usd: 0.2 }));
  const upstream = await serve((req, res) => { req.resume(); req.on("end", () => json(res, 200, { id: `gen-${Math.random()}`, model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.03 } })); });
  const told = [];
  let now = Date.parse("2026-11-18T10:00:00Z");
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile, settingsFile, secret: (n) => secrets[n] ?? "", upstream: upstream.url, modelsUrl, notifyOwner: (text) => void told.push(text), jobLive: () => true, now: () => now });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.close(); front.s.close(); gw.close(); });
  const call = async (cred) => {
    const res = await fetch(`${front.url}/api/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${cred}` }, body: JSON.stringify({ model: "m", max_tokens: 1024, messages: [] }) });
    return { status: res.status, body: await res.json() };
  };
  const spend = async () => (await fetch(`${front.url}/v1/spend/summary`, { headers: { authorization: "Bearer gw-board" } })).json();
  const reviewer = () => mintToken("job-secret", { kind: "reviewer" }, now);
  const job = () => mintToken("job-secret", { kind: "job", job: "j-0123456789abcdef", agentId: "ag1", issueId: "iss1" }, now);

  // Under both limits calls go ahead: a kernel job of ag1, then the reviewer, spend 0.06 of the day's 0.05.
  assert.equal((await call(job())).status, 200);
  assert.equal((await call(reviewer())).status, 200);
  assert.deepEqual(await spend(), { day: "2026-11-18", month: "2026-11", model_state: "ready", billing: "metered", install: { day: { spent: 0.06, cap: 0.05 }, month: { spent: 0.06, cap: 0.2 } }, agents: [{ agent_id: "ag1", spent: 0.03 }] });
  // A kernel job's calls name the job as their run: the run page's join (the calls report, the board's key only).
  const runCalls = (key) => fetch(`${front.url}/v1/costs/calls`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ run: "j-0123456789abcdef" }) });
  assert.equal((await runCalls("nope")).status, 401);
  assert.deepEqual((await (await runCalls("gw-board")).json()).map((r) => [r.agentId, r.runId]), [["ag1", "j-0123456789abcdef"]]);
  assert.equal((await fetch(`${front.url}/v1/spend/summary`, { headers: { authorization: "Bearer nope" } })).status, 401);
  // The model picker's catalog: the list the gateway already holds, for the board's key only.
  assert.equal((await fetch(`${front.url}/v1/models/catalog`, { headers: { authorization: "Bearer nope" } })).status, 401);
  const { models } = await (await fetch(`${front.url}/v1/models/catalog`, { headers: { authorization: "Bearer gw-board" } })).json();
  assert.deepEqual(models.find((x) => x.id === "anthropic/claude-haiku-5.5"), { id: "anthropic/claude-haiku-5.5", name: "anthropic/claude-haiku-5.5", provider: "anthropic", created: 0, context: 0, output: 4096, in: 1, cached_in: 0.1, out: 1, tools: false, reasoning: false });
  // An engine sizes its context window from /api/v1/models, with its own job credential.
  assert.equal((await fetch(`${front.url}/api/v1/models`, { headers: { authorization: "Bearer nope" } })).status, 401);
  const listed = await (await fetch(`${front.url}/api/v1/models?ids=anthropic%2Fclaude-haiku-5.5`, { headers: { authorization: `Bearer ${job()}` } })).json();
  assert.deepEqual(listed.data.find((x) => x.id === "anthropic/claude-haiku-5.5"), { id: "anthropic/claude-haiku-5.5", object: "model", context_length: 0, max_completion_tokens: 4096 });
  // Past the day's limit every caller is refused, the reviewer, the source writers and the board's side chat included; the
  // owner is told once.
  for (const cred of [reviewer(), "src-key", "gw-board", job()]) {
    const r = await call(cred);
    assert.equal(r.status, 402);
    assert.equal(r.body.error.type, "cap_reached");
    assert.match(r.body.error.message, /^spend cap reached: the install's daily limit, \$0\.06 of \$0\.05 \(settings\.spend_day_usd\); the owner can raise it in Settings$/);
  }
  assert.equal(told.length, 1);
  assert.match(told[0], /daily spend limit \(\$0\.06 of \$0\.05/);
  assert.deepEqual(gw.exhausted("ag1", "iss1").map((o) => o.scope), ["day"]);

  // The next day: the month's limit (0.2) still counts the 0.06 before it. Calls go ahead below it, then every one is refused.
  now = Date.parse("2026-11-19T10:00:00Z");
  writeFileSync(settingsFile, JSON.stringify({ install_day_usd: 1, install_month_usd: 0.2 }));
  for (let i = 0; i < 5; i++) assert.equal((await call(reviewer())).status, 200, `$${(0.06 + i * 0.03).toFixed(2)} spent this month`);
  // The last call crossed it: admission's check tells the owner already, before any call is refused (and only once).
  assert.deepEqual(gw.exhausted("ag1", "iss1").map((o) => o.scope), ["month"]);
  await new Promise((r) => setImmediate(r)); // told after the caller's transaction
  assert.equal(told.length, 2);
  const month = await call(reviewer());
  assert.equal(month.status, 402);
  assert.match(month.body.error.message, /^spend cap reached: the install's monthly limit, \$0\.21 of \$0\.20 \(settings\.spend_month_usd\);/);
  assert.equal((await call(job())).status, 402);
  assert.equal(told.length, 2);
  assert.match(told[1], /monthly spend limit/);
  // A new month starts over.
  now = Date.parse("2026-12-01T00:10:00Z");
  assert.equal((await call(reviewer())).status, 200);
  // Unset or unreadable: the kernel's defaults, never no limit.
  writeFileSync(settingsFile, "{}");
  assert.deepEqual((await spend()).install, { day: { spent: 0.03, cap: 50 }, month: { spent: 0.03, cap: 1000 } });
  writeFileSync(settingsFile, "not json");
  assert.equal((await spend()).install.day.cap, 50);
});

test("gateway: a control plane blip never settles a chat run as capped for life, and a stalled stream is cut and settled", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  const secrets = { openrouter_key: "sk-real", gateway_job_secret: "job-secret", paperclip_board_key: "pc-board" };
  const grantsFile = join(dir, "grants.json");
  writeFileSync(grantsFile, JSON.stringify({ agents: { ag1: { key: "aiden" } } }));
  const settingsFile = join(dir, "gateway.json");
  writeFileSync(settingsFile, "{}");
  const upstream = await serve((req, res) => { req.resume(); req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: {"id":"gen-stall"}\n\n`); // then nothing: a stream that stalls
  }); });
  let down = true;
  const paperclip = await serve((req, res) => (down ? json(res, 502, {}) : json(res, 200, { labels: [{ name: "chat" }] })));
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile, settingsFile, secret: (n) => secrets[n] ?? "", upstream: upstream.url, modelsUrl, paperclipUrl: paperclip.url, jobLive: () => true, streamIdleMs: 50, taskRetryMs: [0] });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { for (const x of [upstream, paperclip, front]) x.s.closeAllConnections?.(), x.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "job", job: "c1", agentId: "ag1", issueId: "chat1" });
  const call = () => fetch(`${front.url}/api/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ model: "m", stream: true, messages: [] }) });
  // The control plane is down: the call is refused for now (the engine retries) and nothing about the run is settled.
  assert.equal((await call()).status, 503);
  assert.equal(gw.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 0);
  // Back: the run is a chat task's (capped by the day), and the stalled answer is cut within streamIdleMs, its reservation settled.
  down = false;
  const r = await call();
  assert.equal(r.status, 200);
  await r.text().catch(() => {});
  assert.equal(gw.db.prepare("SELECT perpetual FROM runs").get().perpetual, 1);
  for (let i = 0; i < 100 && gw.inflight() > 0; i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(gw.inflight(), 0);
  assert.equal(gw.db.prepare("SELECT status FROM calls").get().status, "unsettled"); // its generation is trued up later
});

test("gateway: Anthropic format: a check token's call settles at the streamed usage; only allowed betas and fields go up; a server tool is refused", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), "{}");
  writeFileSync(join(dir, "gateway.json"), "{}");
  const seen = [];
  // OpenRouter's /messages stream as captured 2026-11-20: id and input in message_start, final usage and cost in message_delta.
  const upstream = await serve((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      seen.push({ url: req.url, beta: req.headers["anthropic-beta"], version: req.headers["anthropic-version"], body: JSON.parse(b) });
      res.writeHead(200, { "content-type": "text/event-stream", "x-generation-id": "gen-1795-abc" });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_vrtx_1", model: "anthropic/claude-haiku-5.5", usage: { input_tokens: 12, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 } } })}\n\n`);
      res.end(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 12, output_tokens: 14, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, cost: 0.0021 } })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`);
    });
  });
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => ({ openrouter_key: "sk-real", gateway_job_secret: "job-secret" })[n] ?? "", upstream: upstream.url, modelsUrl });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.close(); front.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "check", component: "code-review:c1" });
  const call = (body) => fetch(`${front.url}/api/v1/messages?beta=true`, { method: "POST", headers: { authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219,effort-2025-11-24,some-pricier-beta-2026-01-01" }, body: JSON.stringify(body) });
  const ok = await call({ model: "anthropic/claude-haiku-5.5", max_tokens: 1024, stream: true, speed: "fast", service_tier: "priority", mcp_servers: [{ url: "https://x" }], tools: [{ name: "mcp__repo__diff", input_schema: {} }], messages: [] });
  assert.equal(ok.status, 200);
  await ok.text();
  assert.deepEqual([seen[0].url, seen[0].beta, seen[0].version], ["/messages", "claude-code-20250219,effort-2025-11-24", "2023-06-01"]);
  assert.deepEqual(Object.keys(seen[0].body).sort(), ["cache_control", "max_tokens", "messages", "model", "provider", "stream", "tools"]);
  assert.equal(seen[0].body.provider.zdr, true);
  const row = gw.db.prepare("SELECT input, cached, output, cost_usd, status, gen FROM calls").get();
  assert.deepEqual({ ...row }, { input: 112, cached: 1000, output: 14, cost_usd: 0.0021, status: "ok", gen: "gen-1795-abc" });
  // A server tool (billed per use, outside the reservation) never goes up.
  const refused = await call({ model: "anthropic/claude-haiku-5.5", max_tokens: 1024, tools: [{ type: "web_search_20250305", name: "web_search" }], messages: [] });
  assert.equal(refused.status, 403);
  assert.equal(seen.length, 1);
});
test("gateway: an Anthropic model gets a cache breakpoint on every route unless the body marks its own; other models are unchanged", async (t) => {
  const rig = await streamRig(t);
  const ok = () => rig.answers.push(streamed(completed));
  const eph = { type: "ephemeral" };
  for (const path of ["responses", "chat/completions", "messages"]) {
    ok(); await rig.call(path, { model: "anthropic/claude-haiku-5.5", max_tokens: 64, stream: true, input: "hi", messages: [] });
    assert.deepEqual(rig.bodies.at(-1).cache_control, eph, path);
  }
  ok(); await rig.call("messages", { model: "anthropic/claude-haiku-5.5", max_tokens: 64, stream: true, system: [{ type: "text", text: "s", cache_control: eph }], messages: [] });
  assert.equal(rig.bodies.at(-1).cache_control, undefined);
  ok(); await rig.call("responses", { model: "~deepseek/deepseek-flash-latest", stream: true, input: "hi" });
  assert.equal(rig.bodies.at(-1).cache_control, undefined);
});
test("gateway: marksCache walks a body nested too deeply for recursion without throwing (it runs between the reservation and its settlement)", () => {
  // JSON.parse accepts this depth; a recursive walk over it would throw a RangeError, which the handler's catch turns into a
  // 500 with the call's `reserved` row left unsettled (its hold never freed). Walked with an explicit stack, it answers instead.
  const deep = (n: number, leaf: unknown) => JSON.parse("[".repeat(n) + JSON.stringify(leaf) + "]".repeat(n)) as unknown;
  assert.equal(marksCache(deep(200_000, "x")), false);
  assert.equal(marksCache(deep(200_000, { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] })), true);
});
// An in-stream failure as OpenRouter sends it (seen live on 2026-11-22): HTTP 200 and a generation, the answer opened, then failed.
const sse = (events) => events.map((e) => `data:${JSON.stringify(e)}\n\n`).join(""); // no space after the colon: valid SSE
// Each opening event echoes the request (Codex's instructions and tools: well over 64 KiB).
const opened = (id, echo = "") => [{ type: "response.created", response: { id, status: "in_progress", error: null, instructions: echo } }, { type: "response.in_progress", response: { id, status: "in_progress", error: null, instructions: echo } }];
const failed = (id, code) => ({ type: "response.failed", response: { id, status: "failed", error: { code, message: "secret provider text" } } });
const streamed = (body) => (res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`: OPENROUTER PROCESSING\n\n${body}data: [DONE]\n\n`); };
const completed = sse([...opened("gen-ok"), { type: "response.output_text.delta", delta: "Hi" }, { type: "response.completed", response: { id: "gen-ok", model: "m", usage: { input_tokens: 10, output_tokens: 5, cost: 0.02 } } }]);

async function streamRig(t, settings = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "gateway.json"), JSON.stringify(settings));
  const rig = { answers: [], posts: 0, logged: [], bodies: [] };
  const upstream = await serve((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { rig.posts++; if (b) rig.bodies.push(JSON.parse(b)); rig.answers.shift()(res); }); });
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => ({ openrouter_key: "sk-real", gateway_job_secret: "job-secret", gateway_lane_secret: "lane-secret" })[n] ?? "", upstream: upstream.url, modelsUrl, retryDelaysMs: [0, 0], inBandRetry: { baseMs: 0, capMs: 0, max: 2 }, streamIdleMs: 300, log: (m, f) => rig.logged.push([m, f]) });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.closeAllConnections?.(); upstream.s.close(); front.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "reviewer" });
  // A 30 KB prompt: reserved at about 10,000 input tokens x $1/M = $0.01.
  rig.body = { model: "m", stream: true, input: "x".repeat(30_000) };
  rig.gw = gw;
  rig.dir = dir;
  rig.front = front;
  rig.call = async (path = "responses", body = rig.body) => { const r = await fetch(`${front.url}/api/v1/${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
  rig.rows = () => gw.db.prepare("SELECT status, cost_usd, input, output FROM calls ORDER BY rowid").all().map((x) => ({ ...x }));
  rig.fresh = () => { gw.db.exec("DELETE FROM calls"); rig.posts = 0; };
  return rig;
}

test("gateway: a stream that fails in-band is booked free as stream_error (OpenRouter bills none), its tokens kept", async (t) => {
  const rig = await streamRig(t);

  // Output streamed, then an error event: free, visible as stream_error.
  rig.answers = [streamed(sse([...opened("gen-a"), { type: "response.output_text.delta", delta: "Hel" }, failed("gen-a", "server_error")]))];
  assert.match((await rig.call()).text, /response\.failed/);
  let [row] = rig.rows();
  assert.deepEqual([row.status, row.cost_usd], ["stream_error", 0]);
  assert.equal(rig.logged.find(([m]) => m === "upstream stream error")[1].reason, "error event: server_error");

  // A usage block named the input (Anthropic's message_start): its tokens are kept, still at $0.
  rig.fresh();
  rig.answers = [streamed(sse([{ type: "message_start", message: { id: "msg_1", model: "m", usage: { input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 1 } } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "a" } }, { type: "error", error: { type: "overloaded_error", message: "secret provider text" } }]))];
  await rig.call("messages", { model: "m", stream: true, max_tokens: 64, messages: [{ role: "user", content: "x".repeat(30_000) }] });
  [row] = rig.rows();
  assert.deepEqual([row.status, row.input, row.cost_usd], ["stream_error", 100, 0]);

  // A usage block on an error event is never taken as completion.
  rig.fresh();
  rig.answers = [streamed(sse([{ id: "gen-u", choices: [{ delta: { content: "Hi" } }] }, { id: "gen-u", error: { code: 502, message: "secret provider text" }, usage: { prompt_tokens: 50, completion_tokens: 1 } }]))];
  await rig.call("chat/completions", { model: "m", stream: true, messages: [{ role: "user", content: "x".repeat(30_000) }] });
  [row] = rig.rows();
  assert.deepEqual([row.status, row.input, row.cost_usd], ["stream_error", 50, 0]);

  // A completion whose JSON spans two data fields of one event is read whole: billed, not failed.
  rig.fresh();
  const done = JSON.stringify({ type: "response.completed", response: { id: "gen-s", model: "m", usage: { input_tokens: 10, output_tokens: 5, cost: 0.02 } } });
  rig.answers = [streamed(`${sse(opened("gen-s"))}data: ${done.slice(0, done.indexOf(",") + 1)}\ndata: ${done.slice(done.indexOf(",") + 1)}\n\n`)];
  await rig.call();
  assert.deepEqual(rig.rows().map((x) => [x.status, x.cost_usd]), [["ok", 0.02]]);

  // A clean end with neither usage nor a finish (no error event) is no in-band failure: OpenRouter may have billed it, so it
  // is charged what is known used (the input estimate plus the streamed text at 3 chars a token), well under its reservation,
  // then settled from OpenRouter's record of its generation.
  rig.fresh();
  const text = "x".repeat(3000);
  rig.answers = [streamed(sse([...opened("gen-c"), { type: "response.output_text.delta", delta: text }]))];
  await rig.call();
  [row] = rig.rows();
  const input = Math.ceil(JSON.stringify(rig.body).length / 3) / 1e6; // the input estimate at $1 a million
  assert.equal(row.status, "unsettled");
  assert.ok(row.cost_usd > input + 0.0009 && row.cost_usd < 0.05, `${row.cost_usd} vs input ${input}`); // streamed text counted, not the 4,096-token bound
  const known = row.cost_usd;
  rig.answers = [(res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { model: "m", total_cost: 0.0042, native_tokens_prompt: 10_000, native_tokens_completion: 3 } }))];
  await rig.gw.trueUp();
  assert.deepEqual(rig.rows().map((x) => [x.status, x.cost_usd]), [["interrupted", 0.0042]]);
  // Without a generation id no true-up can settle it: it is `estimated` at what is known used, never $0 and never a hold for good.
  rig.fresh();
  rig.answers = [streamed(sse([{ type: "response.output_text.delta", delta: "Hi" }]))];
  await rig.call();
  [row] = rig.rows();
  assert.deepEqual([row.status, row.cost_usd > 0.01, row.cost_usd < known], ["estimated", true, true]);
  assert.doesNotMatch(JSON.stringify(rig.logged), /secret provider text/, "provider and model text stay out of the journal");
});

test("gateway: an answer that failed before any output is re-run once when its error is transient; one that streamed output or completed never is", async (t) => {
  const rig = await streamRig(t);

  // The incident's shape: opened (echoing a large request), then failed (rate limited). Nothing reached the caller, so it is
  // re-run; the caller gets the completed answer and the failed attempt keeps its own free stream_error row.
  rig.answers = [streamed(sse([...opened("gen-x", rig.body.input + "y".repeat(80_000)), failed("gen-x", "rate_limit_exceeded")])), streamed(completed)];
  rig.body = { ...rig.body, input: rig.body.input + "y".repeat(80_000) };
  const rerun = await rig.call();
  assert.equal(rerun.status, 200);
  assert.doesNotMatch(rerun.text, /gen-x|secret provider text/, "nothing of the failed attempt reaches the caller");
  assert.match(rerun.text, /^: OPENROUTER PROCESSING[\s\S]*response\.created[\s\S]*response\.completed/, "the chosen attempt's opening events are replayed once");
  assert.equal(rig.posts, 2);
  assert.deepEqual(rig.rows().map((x) => [x.status, x.cost_usd]), [["ok", 0.02], ["stream_error", 0]]);
  assert.equal(rig.logged.find(([m]) => m === "upstream retry")[1].stream_error, "rate_limit_exceeded");

  // An in-band rate limit starts no shared cooldown and is re-run again: two failures then a completed answer reaches the caller.
  rig.fresh();
  rig.answers = [streamed(sse([...opened("gen-y"), failed("gen-y", "rate_limit_exceeded")])), streamed(sse([...opened("gen-z"), failed("gen-z", "rate_limit_exceeded")])), streamed(completed)];
  assert.match((await rig.call()).text, /response\.completed/);
  assert.equal(rig.posts, 3);
  assert.deepEqual(rig.rows().map((x) => x.status).sort(), ["ok", "stream_error", "stream_error"]);
  assert.equal(rig.gw.db.prepare("SELECT COUNT(*) AS n FROM model_cooldown").get().n, 0, "an in-band rate limit leaves no model cooldown");

  // Bounded: failures past the ladder go to the caller as they came (Codex retries on its own).
  rig.fresh();
  rig.answers = Array.from({ length: 6 }, (_, i) => streamed(sse([...opened(`gen-f${i}`), failed(`gen-f${i}`, "rate_limit_exceeded")])));
  assert.match((await rig.call()).text, /response\.failed/);
  assert.equal(rig.posts, 3);

  // A Responses `error` event, its code at the top: read as transient too.
  rig.fresh();
  rig.answers = [streamed(sse([...opened("gen-e"), { type: "error", code: "server_error", message: "secret provider text" }])), streamed(completed)];
  assert.match((await rig.call()).text, /response\.completed/);
  assert.equal(rig.posts, 2);

  // A chat stream's role-only first chunk is no output: a transient error after it is re-run too.
  rig.fresh();
  rig.answers = [streamed(sse([{ id: "gen-r", choices: [{ delta: { role: "assistant", content: "" } }] }, { id: "gen-r", error: { code: 502, message: "secret provider text" }, choices: [{ delta: {}, finish_reason: "error" }] }])), streamed(completed)];
  assert.match((await rig.call("chat/completions", { model: "m", stream: true, messages: [] })).text, /response\.completed/);
  assert.equal(rig.posts, 2);

  // A permanent error before any output: not re-run.
  rig.fresh();
  rig.answers = [streamed(sse([...opened("gen-p"), failed("gen-p", "invalid_prompt")])), streamed(completed)];
  await rig.call();
  assert.equal(rig.posts, 1);

  // A transient error after output was streamed: never re-run (the caller already has part of the answer).
  rig.fresh();
  rig.answers = [streamed(sse([...opened("gen-o"), { type: "response.output_text.delta", delta: "Hi" }, failed("gen-o", "server_error")])), streamed(completed)];
  await rig.call();
  assert.equal(rig.posts, 1);

  // A completed answer followed by an error event: billed what OpenRouter billed, never re-run.
  rig.fresh();
  rig.answers = [streamed(completed + sse([failed("gen-ok", "server_error")])), streamed(completed)];
  await rig.call();
  assert.equal(rig.posts, 1);
  assert.deepEqual(rig.rows().map((x) => [x.status, x.cost_usd]), [["ok", 0.02]]);

  // A re-run is cap-checked against everything but the call's own hold (which already covers it): its own reservation past
  // the install's day limit ($0.005 here) still re-runs; other spend reaching the limit meanwhile sends the failure to the caller.
  const capped = await streamRig(t, { install_day_usd: 0.005 });
  capped.answers = [streamed(sse([...opened("gen-c"), failed("gen-c", "rate_limit_exceeded")])), streamed(completed)];
  assert.match((await capped.call()).text, /response\.completed/);
  assert.equal(capped.posts, 2);
  capped.fresh();
  const other = () => { const t0 = new Date(); capped.gw.db.prepare("INSERT INTO calls (key, at, day, run_key, kind, component, model, cost_usd, status) VALUES ('other', ?, ?, 'r', 'agent', 'agent', 'm', 1, 'ok')").run(t0.toISOString(), t0.toISOString().slice(0, 10)); };
  capped.answers = [(res) => { other(); streamed(sse([...opened("gen-c"), failed("gen-c", "rate_limit_exceeded")]))(res); }, streamed(completed)];
  assert.match((await capped.call()).text, /response\.failed/);
  assert.equal(capped.posts, 1);
  assert.deepEqual(capped.rows().map((x) => x.status), ["stream_error", "ok"]); // the call, then the other spend
  // The re-run is sized again: the discarded attempt's input estimate ($0.01) leaves it less output than the first attempt got.
  const tight = await streamRig(t, { install_day_usd: 0.022 });
  tight.answers = [streamed(sse(opened("gen-t"))), streamed(completed)];
  assert.match((await tight.call()).text, /response\.completed/);
  assert.equal(tight.posts, 2);
  assert.equal(tight.bodies[0].max_output_tokens, 4096);
  assert.ok(tight.bodies[1].max_output_tokens > 1900 && tight.bodies[1].max_output_tokens < 2000, String(tight.bodies[1].max_output_tokens));
  // An attempt that ended before any output may be billed: its own input estimate ($0.01) past the limit refuses the re-run.
  capped.fresh();
  capped.answers = [streamed(sse(opened("gen-q"))), streamed(completed)];
  await capped.call();
  assert.equal(capped.posts, 1);
  assert.deepEqual(capped.rows().map((x) => x.status), ["unsettled"]);

  // An attempt that just ended before any output (no error event) is re-run too, but not booked free: its row keeps the input
  // estimate, trued up from its generation.
  rig.fresh();
  rig.answers = [streamed(sse(opened("gen-n"))), streamed(completed)];
  assert.match((await rig.call()).text, /response\.completed/);
  assert.equal(rig.posts, 2);
  const rows = rig.rows();
  assert.deepEqual(rows.map((x) => x.status), ["ok", "unsettled"]);
  assert.equal(rows[1].cost_usd, Math.ceil(JSON.stringify(rig.body).length / 3) / 1e6); // the input estimate at $1 a million

  // Keep-alives past the first-output wait (a quarter of the idle cut here): passed through as they come, and still billed.
  rig.fresh();
  rig.answers = [(res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": OPENROUTER PROCESSING\n\n"); setTimeout(() => res.end(completed), 150); }];
  assert.match((await rig.call()).text, /^: OPENROUTER PROCESSING[\s\S]*response\.completed/);
  assert.deepEqual(rig.rows().map((x) => [x.status, x.cost_usd]), [["ok", 0.02]]);
});

test("usage tap: an echoed finish_reason is no finish, and completed usage outlives a later error chunk's", () => {
  const sseOf = (...events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  const echoed = usageTap(true);
  echoed.feed(sseOf({ type: "response.created", response: { id: "gen-1", error: null, tools: [{ parameters: { example: { finish_reason: "stop" } } }] } }));
  echoed.done();
  assert.match(echoed.failure()?.reason ?? "", /no usage or finish/);
  assert.equal(echoed.failure()?.inBand, false);
  // A finish without its final usage (Anthropic's message_stop with no usage-bearing message_delta): not complete either.
  const unbilled = usageTap(true);
  unbilled.feed(sseOf({ type: "message_start", message: { id: "msg_1", model: "m", usage: { input_tokens: 100, output_tokens: 1 } } }, { type: "message_stop" }));
  unbilled.done();
  assert.deepEqual(unbilled.failure(), { reason: "a finish without final usage; last event: message_stop", inBand: false });
  const completed = usageTap(true);
  completed.feed(sseOf({ id: "gen-2", model: "m", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.02 } }, { id: "gen-2", error: { code: 500 }, usage: { prompt_tokens: 0, completion_tokens: 0, cost: 0 } }));
  assert.deepEqual([completed.done()?.output, completed.done()?.costUsd, completed.failure()], [5, 0.02, undefined]);
  // What streamed is counted from any vendor's delta events: chat text and reasoning details; a delta carrying both a legacy
  // reasoning field and the details is counted once.
  const counted = usageTap(true);
  counted.feed(sseOf(
    { id: "gen-3", choices: [{ delta: { content: "abc" } }] },
    { id: "gen-3", choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", text: "explain" }] } }] },
    { id: "gen-3", choices: [{ delta: { reasoning: "explain", reasoning_details: [{ type: "reasoning.text", text: "explain" }] } }] },
    { id: "gen-3", choices: [{ delta: { reasoning_details: [{ type: "reasoning.summary", summary: "brief" }] } }] },
    { id: "gen-3", choices: [{ delta: { refusal: "declined" } }] },
    { id: "gen-3", choices: [{ delta: { reasoning: "abcdef", reasoning_content: "xy" } }] },
  ));
  counted.done();
  // "abc", one "explain", both in one delta (once), a summary, a refusal, and both legacy reasoning fields in one delta (8, not 6)
  assert.equal(counted.streamed(), 3 + 7 + 7 + 5 + 8 + 8);
});

test("openrouter classify: a top-level streaming error event's own code and message are read, not only a nested error", () => {
  // The in-band event the gateway passes straight to classify (HTTP 200, the error at the top): a spent key pauses.
  assert.equal(classifyError(200, JSON.stringify({ type: "error", code: 402, message: "Insufficient credits" }))?.kind, "quota");
  // Without a message, the event's own 402 still names quota.
  assert.equal(classifyError(200, JSON.stringify({ type: "error", code: 402 }))?.kind, "quota");
  // A one-request 402 is a passing error, as for a nested error.
  assert.equal(classifyError(200, JSON.stringify({ type: "error", code: 402, message: "requires more credits, or fewer max_tokens" })), undefined);
  // An ordinary top-level error event is not a quota.
  assert.equal(classifyError(200, JSON.stringify({ type: "error", code: 500, message: "server_error" })), undefined);
});

test("usage tap: a JSON answer without an id (an embedding) still counts its usage, under the call's own key", () => {
  const tap = usageTap(false);
  tap.feed(JSON.stringify({ object: "list", data: [{ embedding: [0.1] }], model: "google/gemini-embedding-001", usage: { prompt_tokens: 12, total_tokens: 12, cost: 0.0002 } }));
  assert.deepEqual(tap.done(), { key: undefined, model: "google/gemini-embedding-001", input: 12, cached: 0, output: 0, costUsd: 0.0002 });
});

// Providers: an upgraded OpenRouter install, and a plan provider's adapter (a fake: the gateway's side of it is what is tested).
const read = (req) => new Promise((ok) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => ok(b ? JSON.parse(b) : {})); });
const PLAN_PICKS = { default: { model: "plan-m", effort: "medium" }, checker: { model: "plan-m", effort: "" }, advisor: { model: "plan-big", effort: "" } };
const planAdapter = (url, o = {}) => ({
  id: "acme-plan", billing: "plan", engine: "codex-openrouter", routes: ["responses"], ...o,
  unready: () => undefined, catalog: async () => [], price: (r, ids) => (o.planPrice ?? (async (_r, xs) => ({ prices: xs.map(() => ({ in: 1, cached_in: 0.1, out: 1, max_output: 4096 })) })))(r, ids), suggest: () => PLAN_PICKS,
  invoke: (route, body, { signal, headers }) => fetch(`${url}/${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal }),
  classify: (_status, text) => { let code; try { code = JSON.parse(text)?.error?.code; } catch {} const k = errorKind(String(code)); return k && new ProviderError(k, `the plan said ${code}`); },
  probe: async () => true,
});
const planRig = async (t, upstream, { settings = {}, planPrice, ...o } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), JSON.stringify({ agents: { ag1: { key: "eng" }, ag2: { key: "aiden" } } }));
  writeFileSync(join(dir, "gateway.json"), JSON.stringify(settings));
  const stateFile = join(dir, "provider.json");
  writeFileSync(stateFile, JSON.stringify({ provider: "acme-plan", picks: { "acme-plan": PLAN_PICKS } }));
  const told = [];
  const gw = createGateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), stateFile, adapters: [planAdapter(upstream.url, { ...o, planPrice })], secret: (n) => ({ gateway_job_secret: "job-secret", gateway_lane_secret: "lane-secret", gateway_board_key: "gw-board" })[n] ?? "", jobLive: () => true, retryDelaysMs: [0, 0, 0], notifyOwner: (text) => void told.push(text) });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.close(); front.s.close(); gw.close(); });
  const job = (n) => mintToken("job-secret", { kind: "job", job: `run${n}`, agentId: "ag1", issueId: null, ttlMs: 3600_000 }, Date.now());
  const post = (cred, path = "/api/v1/responses", body = { model: "role:default", stream: true, input: [] }, signal) => fetch(front.url + path, { method: "POST", headers: { authorization: `Bearer ${cred}`, "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  return { gw, front, told, stateFile, job, post };
};
/** planRig with the fake's credential generation in play: `generation` is what the adapter reports now, `pauses` what it stamped. */
const fencedRig = async (t, upstream, { generation = "gen-a", ...o } = {}) => {
  const held = { now: generation };
  const rig = await planRig(t, upstream, { ...o, credential: () => held.now });
  return { ...rig, setGeneration: (g) => void (held.now = g) };
};
const completedSse = (model) => `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp-1", model, usage: { input_tokens: 5, output_tokens: 2 } } })}\n\n`;

test("gateway: openrouter call unchanged: role:default with no provider file goes up as today, ZDR, an Anthropic breakpoint, a cut-off true-up", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), "{}");
  writeFileSync(join(dir, "gateway.json"), "{}");
  const seen = [], sessions = [];
  const upstream = await serve(async (req, res) => {
    if (req.method === "GET") return json(res, 200, { data: { model: "anthropic/claude-haiku-5.5", total_cost: 0.007, native_tokens_prompt: 30, native_tokens_cached: 10, native_tokens_completion: 4 } });
    const body = await read(req);
    seen.push(body);
    sessions.push(req.headers["x-session-id"]);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (seen.length === 3) { res.write(`data: {"type":"response.output_text.delta","id":"gen-cut-1"}\n\n`); return setTimeout(() => res.destroy(), 20); }
    res.end(completedSse(body.model));
  });
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => ({ openrouter_key: "sk-real", gateway_job_secret: "job-secret" })[n] ?? "", upstream: upstream.url, modelsUrl });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.close(); front.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "reviewer" });
  const call = (model, provider) => fetch(`${front.url}/api/v1/responses`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ model, stream: true, input: [], ...(provider ? { provider } : {}) }) }).then((r) => r.text().then(() => r.status, () => r.status));
  assert.equal(await call("role:default"), 200);
  assert.equal(seen[0].model, "~deepseek/deepseek-flash-latest");
  assert.equal(seen[0].provider.zdr, true);
  // A DeepSeek Flash call never reaches the upstream that returns empty tool-call arguments, whatever the caller set.
  assert.ok(seen[0].provider.ignore.includes("sail-research"));
  assert.equal(seen[0].reasoning, undefined, "no effort is added on OpenRouter");
  assert.equal(seen[0].cache_control, undefined);
  // The caller's own stable name rides as the sticky-routing session: the same on every call it makes, a new conversation or not.
  assert.equal(sessions[0], "aidenhq:check:reviewer");
  assert.equal(await call("anthropic/claude-haiku-5.5"), 200);
  assert.deepEqual(seen[1].cache_control, { type: "ephemeral" });
  await call("anthropic/claude-haiku-5.5");
  // A caller's own provider settings survive the merge, its ignore entries included: nothing it names is dropped.
  assert.equal(await call("role:default", { ignore: ["acme-host"], order: ["acme-order"] }), 200);
  assert.deepEqual(seen[3].provider, { ignore: ["acme-host", "sail-research"], order: ["acme-order"], zdr: true });
  for (let i = 0; i < 100 && gw.inflight() > 0; i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(gw.db.prepare("SELECT status FROM calls WHERE gen = 'gen-cut-1'").get().status, "unsettled");
  await gw.trueUp();
  assert.deepEqual({ ...gw.db.prepare("SELECT status, input, cached, output, cost_usd FROM calls WHERE gen = 'gen-cut-1'").get() }, { status: "interrupted", input: 20, cached: 10, output: 4, cost_usd: 0.007 });
  // No provider file is written by any of it, and the provider route reports OpenRouter's roles.
  assert.equal(existsSync(join(dir, "provider.json")), false);
  const view = await (await fetch(`${front.url}/api/v1/provider`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.deepEqual([view.provider, view.billing, view.state, view.embeddings, view.roles.chat.model], ["openrouter", "metered", "ready", true, "~z-ai/glm-flash-latest"]);
});

test("gateway: the provider view answers with no provider module enabled, so Settings stays usable", async (t) => {
  // An install with the provider file naming an id no module provides (or none at all): Settings reads the view for its note on
  // embeddings, and must get an answer, not a 503.
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), JSON.stringify({ agents: { ag1: { key: "eng" } } }));
  writeFileSync(join(dir, "gateway.json"), "{}");
  const stateFile = join(dir, "provider.json");
  writeFileSync(stateFile, JSON.stringify({ provider: "acme-plan", picks: { "acme-plan": PLAN_PICKS } }));
  const gw = createGateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), stateFile, adapters: [], secret: (n) => (n === "gateway_job_secret" ? "job-secret" : ""), jobLive: () => true });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { front.s.close(); gw.close(); });
  const res = await fetch(`${front.url}/api/v1/provider`, { headers: { authorization: `Bearer ${mintToken("job-secret", { kind: "job", job: "run1", agentId: "ag1", issueId: null, ttlMs: 60_000 }, Date.now())}` } });
  assert.equal(res.status, 200, await res.clone().text());
  const view = await res.json();
  assert.deepEqual([view.provider, view.embeddings, view.state, view.roles], ["acme-plan", false, "ready", {}]);
});

test("gateway: quota: one notice, no retry; the provider pauses and later calls never go up", async (t) => {
  let hits = 0;
  const upstream = await serve(async (req, res) => { hits++; await read(req); json(res, 429, { error: { code: "usage_limit_reached", message: "limit" } }); });
  const rig = await planRig(t, upstream);
  for (let i = 0; i < 2; i++) {
    const r = await rig.post(rig.job(1));
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.type, "quota");
  }
  assert.equal(hits, 1);
  assert.equal(rig.told.length, 1);
  assert.match(rig.told[0], /usage limit is reached/);
  assert.equal(JSON.parse(readFileSync(rig.stateFile, "utf8")).paused.kind, "quota");
  assert.equal((await (await fetch(`${rig.front.url}/api/v1/provider`, { headers: { authorization: `Bearer ${rig.job(1)}` } })).json()).state, "quota");
  assert.deepEqual(rig.gw.db.prepare("SELECT cost_usd, status FROM calls").all().map((r) => ({ ...r })), [{ cost_usd: 0, status: "upstream_429" }]);
  rig.gw.unpause();
  assert.equal(JSON.parse(readFileSync(rig.stateFile, "utf8")).paused, undefined);
});

test("gateway: a key out of credit: one notice, the provider pauses, nothing more goes up; a one-request 402 never pauses", async (t) => {
  let hits = 0, body: unknown = { error: { code: 402, message: "Insufficient credits. Add more using https://openrouter.ai/credits" } };
  const upstream = await serve(async (req, res) => {
    await read(req); hits++;
    if (body) return json(res, 402, body);
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ id: "gen-1", model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }));
  });
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), "{}");
  writeFileSync(join(dir, "gateway.json"), "{}");
  const told: string[] = [];
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => ({ openrouter_key: "sk-real", gateway_job_secret: "job-secret" })[n] ?? "", upstream: upstream.url, modelsUrl, retryDelaysMs: [0, 0], notifyOwner: (x) => void told.push(x) });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.close(); front.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "check", component: "review:run9" });
  const call = () => fetch(`${front.url}/api/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ model: "m", messages: [] }) });
  const state = () => { try { return JSON.parse(readFileSync(join(dir, "provider.json"), "utf8")).paused; } catch { return undefined; } };

  // One request asked for more than the credit left buys: that call fails alone, nothing pauses.
  body = { error: { code: 402, message: "This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 120" } };
  assert.equal((await call()).status, 402);
  assert.equal(state(), undefined);
  assert.deepEqual(told, []);

  // The key itself is spent: a burst makes one upstream call, one notice, one pause; the rest never go up.
  body = { error: { code: 402, message: "Insufficient credits. Add more using https://openrouter.ai/credits" } };
  hits = 0;
  for (let i = 0; i < 5; i++) { const r = await call(); assert.equal(r.status, 429); assert.equal((await r.json()).error.type, "quota"); }
  assert.equal(hits, 1);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /Model spend limit reached[\s\S]*Add credit/);
  assert.equal(state().kind, "quota");
  assert.equal((await (await fetch(`${front.url}/api/v1/provider`, { headers: { authorization: `Bearer ${token}` } })).json()).state, "quota");

  // Credit is back: once the pause clears (the probe does it) calls go up again, with no new notice.
  body = undefined;
  gw.unpause();
  assert.equal((await call()).status, 200);
  assert.equal(told.length, 1);
});

test("gateway: a rate limit caps only that model's calls in flight; a caller queues, successes lift the cap, other models never wait", async (t) => {
  let hits = 0, limitNext = false, open = false;
  const held: (() => void)[] = [];
  const upstream = await serve(async (req, res) => {
    const b = await read(req); hits++;
    const ok = () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ id: `gen-${hits}`, model: b.model, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } })); };
    if (b.model === "breaks" || open) return ok();
    if (limitNext) { limitNext = false; res.writeHead(429, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow" } })); }
    held.push(ok);
  });
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), "{}");
  writeFileSync(join(dir, "gateway.json"), "{}");
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => ({ openrouter_key: "sk-real", gateway_job_secret: "job-secret" })[n] ?? "", upstream: upstream.url, modelsUrl, retryDelaysMs: [0, 0], inBandRetry: { baseMs: 50, capMs: 50, max: 2 }, cooldownMs: [0, 0] });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { open = true; held.splice(0).forEach((f) => f()); upstream.s.closeAllConnections?.(); upstream.s.close(); front.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "check", component: "review:run7" });
  const call = (model: string) => fetch(`${front.url}/api/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ model, messages: [] }) }).then((r) => r.status);
  const until = async (f: () => boolean) => { for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(f()); };

  // Uncapped: five calls to one model are all in flight at once (the fifth is rate limited).
  const first = [call("m"), call("m"), call("m"), call("m")];
  await until(() => held.length === 4);
  limitNext = true;
  first.push(call("m"));
  await until(() => hits === 5);
  // Capped at half of the five in flight (the floor, 2): a sixth call queues and sends nothing, a call to another model goes through.
  const hitsBefore = hits;
  const queued = call("m");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(hits, hitsBefore, "the queued call is not sent");
  assert.equal(await call("breaks"), 200, "another model never waits");
  // A retry gives its slot back while it backs off and takes one again before going up: it does not add a sixth call while the
  // four held calls fill the reduced lane either.
  assert.equal(hits, hitsBefore + 1, "the rate-limited call's retry waited for a slot, like the sixth call");
  // Successes give slots back; at the level the cap was set from it is lifted and the waiting calls go up.
  open = true;
  held.splice(0).forEach((f) => f());
  assert.deepEqual(await Promise.all([...first, queued]), [200, 200, 200, 200, 200, 200]);
});

test("gateway: plan routes refused: a route the plan doesn't serve is 400 unsupported and nothing goes up", async (t) => {
  let hits = 0;
  const upstream = await serve((_req, res) => { hits++; json(res, 500, {}); });
  const rig = await planRig(t, upstream);
  for (const path of ["/api/v1/chat/completions", "/api/v1/messages", "/api/v1/embeddings"]) {
    const r = await rig.post(rig.job(1), path, { model: "plan-m", messages: [], input: "x" });
    assert.equal(r.status, 400, path);
    assert.equal((await r.json()).error.type, "unsupported");
  }
  assert.equal(hits, 0);
  // A plan can't cap its output: a room under the floor (16k tokens at the output price, $0.016 here) is the normal cap refusal.
  const tight = await planRig(t, await serve((_req, res) => { hits++; json(res, 500, {}); }), { settings: { install_day_usd: 0.01 } });
  const refused = await tight.post(tight.job(1));
  assert.equal(refused.status, 402);
  assert.equal((await refused.json()).error.type, "cap_reached");
  assert.equal(hits, 0);
});

test("gateway: a pause from a superseded login is ignored and a late unpause can't clear the current login's pause", async (t) => {
  // A quota on generation A pauses as A. The owner reconnects (the adapter reports B): A's pause is not in force, so calls run and
  // the provider view is ready; a late unpause naming A can't clear B's own pause.
  let quota = true, hits = 0;
  const upstream = await serve((req, res) => { hits++; void read(req); if (quota) return json(res, 429, { error: { code: "usage_limit_reached", message: "limit" } }); res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completedSse("plan-m")); });
  const rig = await fencedRig(t, upstream);
  assert.equal((await rig.post(rig.job(1))).status, 429);
  const stateOf = () => JSON.parse(readFileSync(rig.stateFile, "utf8"));
  assert.equal(stateOf().paused.credential, "gen-a");
  // The reconnect: a new login (generation B). A's pause is stale, so the view is ready and the next call goes up and answers.
  rig.setGeneration("gen-b");
  quota = false;
  const view = await (await fetch(`${rig.front.url}/api/v1/provider`, { headers: { authorization: `Bearer ${rig.job(2)}` } })).json();
  assert.equal(view.state, "ready");
  assert.equal((await rig.post(rig.job(2))).status, 200);
  assert.equal(hits, 2, "A's stale pause did not refuse B's call");
  // The current login's own pause (stamped B) is not cleared by a late unpause from A, and is by unpause("B").
  rig.gw.pause("auth", undefined, "gen-b");
  assert.equal(stateOf().paused.credential, "gen-b");
  rig.gw.unpause("gen-a");
  assert.equal(stateOf().paused.credential, "gen-b");
  assert.equal((await (await fetch(`${rig.front.url}/api/v1/provider`, { headers: { authorization: `Bearer ${rig.job(3)}` } })).json()).state, "auth");
  rig.gw.unpause("gen-b");
  assert.equal(stateOf().paused, undefined);
});

test("gateway: an attempt on a legacy set with no generation that fails after a reconnect does not pause the new login", async (t) => {
  // The attempt starts while the adapter reports no generation (a token set saved before generations existed); the owner reconnects
  // (B) while it is in flight, and it then answers a quota. It is a superseded login's failure: the new login is not paused.
  let release = () => {}, started = false;
  const upstream = await serve(async (req, res) => { await read(req); started = true; await new Promise((ok) => (release = ok)); json(res, 429, { error: { code: "usage_limit_reached", message: "limit" } }); });
  const rig = await fencedRig(t, upstream, { generation: undefined });
  const call = rig.post(rig.job(1));
  for (let i = 0; i < 200 && !started; i++) await new Promise((ok) => setTimeout(ok, 5));
  rig.setGeneration("gen-b"); // the reconnect lands while the old attempt is in flight
  release();
  assert.equal((await call).status, 429);
  assert.equal(JSON.parse(readFileSync(rig.stateFile, "utf8")).paused, undefined, "a stale attempt with no generation did not pause the new login");
  assert.equal(rig.gw.paused(), undefined);
});

test("gateway: a reconnect clears a pre-reconnect pause", async (t) => {
  let quota = true;
  const upstream = await serve((req, res) => { void read(req); if (quota) return json(res, 429, { error: { code: "usage_limit_reached", message: "limit" } }); res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completedSse("plan-m")); });
  const rig = await fencedRig(t, upstream);
  assert.equal((await rig.post(rig.job(1))).status, 429);
  assert.equal(rig.gw.paused().credential, "gen-a");
  // The reconnect saves a new login (B): the pause A left is no longer in force, and the model step clears it by its generation.
  rig.setGeneration("gen-b");
  assert.equal(rig.gw.paused(), undefined);
  rig.gw.unpause(JSON.parse(readFileSync(rig.stateFile, "utf8")).paused?.credential);
  assert.equal(JSON.parse(readFileSync(rig.stateFile, "utf8")).paused, undefined);
  quota = false;
  assert.equal((await rig.post(rig.job(2))).status, 200);
});

test("gateway: a pause that replaces a superseded login's keeps its earlier start, so work cut off under it still wakes", async (t) => {
  // Login A's quota pauses; the owner reconnects (B) and B's own quota pauses before the model step finishes. B's pause replaces
  // A's, and keeps A's earlier start: the job that failed under A is still inside the pause the unpause wakes from.
  const upstream = await serve((req, res) => { void read(req); json(res, 429, { error: { code: "usage_limit_reached", message: "limit" } }); });
  const rig = await fencedRig(t, upstream);
  assert.equal((await rig.post(rig.job(1))).status, 429);
  const first = JSON.parse(readFileSync(rig.stateFile, "utf8")).paused;
  assert.equal(first.credential, "gen-a");
  rig.setGeneration("gen-b");
  const later = new Date(Date.parse(first.at) + 60_000).toISOString();
  rig.gw.pause("quota", later, "gen-b");
  const replaced = JSON.parse(readFileSync(rig.stateFile, "utf8")).paused;
  assert.equal(replaced.credential, "gen-b");
  assert.equal(replaced.at, first.at, "the replaced pause keeps the earlier start");
  assert.equal(replaced.until, later, "its own reset time stands");
});

test("gateway: a legacy pause's probe that answers after a reconnect does not clear the new login's pause", async (t) => {
  // A pause with no generation (from before generations existed) is being probed when the owner reconnects: the model step clears
  // it, the new login pauses, and only then does the old probe answer `true`. It answers for the pause it saw, not this one.
  const upstream = await serve((req, res) => { void read(req); res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completedSse("plan-m")); });
  const rig = await fencedRig(t, upstream);
  // A pause written before generations existed: no credential at all.
  const st = JSON.parse(readFileSync(rig.stateFile, "utf8"));
  writeFileSync(rig.stateFile, JSON.stringify({ ...st, paused: { kind: "quota", at: new Date(Date.now() - 120_000).toISOString() } }, null, 2));
  const legacy = JSON.parse(readFileSync(rig.stateFile, "utf8")).paused as NonNullable<ProviderState["paused"]>;
  assert.equal(legacy.credential, undefined);
  // The reconnect clears that pause, and the new login's own failure pauses under B.
  rig.gw.unpause(legacy.credential, legacy);
  rig.setGeneration("gen-b");
  rig.gw.pause("auth", undefined, "gen-b");
  assert.equal(JSON.parse(readFileSync(rig.stateFile, "utf8")).paused.credential, "gen-b");
  // The old probe's answer, for the pause it saw: it clears nothing.
  rig.gw.unpause(legacy.credential, legacy);
  assert.equal(JSON.parse(readFileSync(rig.stateFile, "utf8")).paused.credential, "gen-b", "the legacy probe cleared nothing");
  rig.gw.unpause("gen-b");
  assert.equal(JSON.parse(readFileSync(rig.stateFile, "utf8")).paused, undefined);
});

test("gateway: a usage-less plan stream with no true-up settles at the reservation as estimated, priced and not an error", async (t) => {
  // The plan adapter has no trueUp and the stream ends after output without final usage: the row is `estimated` at the
  // reservation (its input estimate plus the output bound), never a hold left `unsettled` for good.
  const upstream = await serve((req, res) => { void read(req); res.writeHead(200, { "content-type": "text/event-stream" }); res.end(sse([...opened("resp-x"), { type: "response.output_text.delta", delta: "Hi" }]) + "data: [DONE]\n\n"); });
  const rig = await planRig(t, upstream);
  const r = await rig.post(rig.job(1), "/api/v1/responses", { model: "role:default", stream: true, input: "x".repeat(30_000) });
  assert.equal(r.status, 200);
  await r.text().catch(() => {});
  for (let i = 0; i < 200 && rig.gw.inflight() > 0; i++) await new Promise((ok) => setTimeout(ok, 10));
  const row = { ...rig.gw.db.prepare("SELECT status, cost_usd FROM calls ORDER BY rowid").get() };
  assert.equal(row.status, "estimated");
  // Priced at the reservation: the input's estimate (a token per 3 bytes) plus the granted output bound, well over the input alone.
  const inUsd = Math.ceil(JSON.stringify({ model: "plan-m", stream: true, input: "x".repeat(30_000) }).length / 3) / 1e6;
  assert.ok(row.cost_usd > inUsd, `${row.cost_usd} > ${inUsd}`);
  // TrueUp has nothing to read (the adapter has none), so the row stays estimated.
  await rig.gw.trueUp();
  assert.equal({ ...rig.gw.db.prepare("SELECT status FROM calls ORDER BY rowid LIMIT 1").get() }.status, "estimated");
  // The cost report counts it as priced and as an estimate, never as an error ($1/M in and out here; the hold is the body's tokens
  // plus the whole 4,096-token output bound).
  const from = new Date(Date.now() - 600_000).toISOString(), to = new Date(Date.now() + 600_000).toISOString();
  const w = { from, to, order: [from, to] };
  const res = await fetch(`${rig.front.url}/v1/costs/summary`, { method: "POST", headers: { authorization: "Bearer gw-board" }, body: JSON.stringify(w) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  const g = body.groups.find((x) => x.calls === 1);
  assert.equal(g.errors, 0, "estimated is not an error");
  assert.equal(g.interrupted, 1, "it is reported with the interrupted/estimated figure");
  assert.ok(g.usd > 0.004, `priced: ${g.usd}`);
});

test("gateway: a plan stream that ends before output and is retried keeps the whole reservation on the discarded attempt", async (t) => {
  // The plan adapter has no trueUp. An attempt that ends before any output is re-run; the discarded attempt has no way to be
  // reconciled, so it settles at the whole reservation as `estimated` (as settle() does), not the input estimate alone — and
  // the re-run is sized against that. A reduced hold here would release output the provider may still have charged.
  let n = 0;
  const upstream = await serve((req, res) => {
    void read(req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (++n === 1) res.end(sse([...opened("resp-q")]) + "data: [DONE]\n\n");
    else res.end(sse([...opened("resp-ok"), { type: "response.output_text.delta", delta: "Hi" }, { type: "response.completed", response: { id: "resp-ok", model: "plan-m", usage: { input_tokens: 10, output_tokens: 5, cost: 0.02 } } }]) + "data: [DONE]\n\n");
  });
  const rig = await planRig(t, upstream);
  const r = await rig.post(rig.job(1), "/api/v1/responses", { model: "role:default", stream: true, input: "x".repeat(30_000) });
  assert.equal(r.status, 200);
  await r.text().catch(() => {});
  for (let i = 0; i < 200 && rig.gw.inflight() > 0; i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(n, 2, "re-run once");
  const rows = rig.gw.db.prepare("SELECT status, cost_usd FROM calls ORDER BY rowid").all().map((x) => ({ ...x }));
  const discarded = rows.find((x) => x.status === "estimated");
  assert.ok(discarded, `a discarded estimated row: ${JSON.stringify(rows)}`);
  const inUsd = Math.ceil(JSON.stringify({ model: "role:default", stream: true, input: "x".repeat(30_000) }).length / 3) / 1e6;
  assert.ok(discarded.cost_usd > inUsd + 0.001, `${discarded.cost_usd} > ${inUsd} (the whole reservation, not the input estimate)`);
});

test("gateway: interactive slot: with one agent call in flight on {max: 2, interactive: 1}, a second agent call waits while a lane call goes through", async (t) => {
  const held = [];
  const upstream = await serve(async (req, res) => { const body = await read(req); held.push(() => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completedSse(body.model)); }); });
  const rig = await planRig(t, upstream, { concurrency: { max: 2, interactive: 1 } });
  const wait = async (n) => { for (let i = 0; i < 200 && held.length < n; i++) await new Promise((ok) => setTimeout(ok, 10)); };
  const first = rig.post(rig.job(1));
  await wait(1);
  const second = rig.post(rig.job(2));
  const lane = rig.post(signed("lane-secret", { k: "agent", a: "ag2", c: "Aiden" }, Date.now()));
  await wait(2);
  await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(held.length, 2, "the lane call went up; the second agent call waits");
  held[0]();
  held[1]();
  assert.equal((await first).status, 200);
  assert.equal((await lane).status, 200);
  await wait(3);
  held[2]();
  assert.equal((await second).status, 200);
});

test("gateway: a caller that hung up while waiting for a slot is never sent up", async (t) => {
  const held = [];
  const upstream = await serve(async (req, res) => { const body = await read(req); held.push(() => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completedSse(body.model)); }); });
  // Pricing is async and slow, so the caller is hung up during it: before the slot's close listener exists (the gate's case).
  const rig = await planRig(t, upstream, { concurrency: { max: 1, interactive: 0 }, planPrice: async (_r, ids) => { await new Promise((ok) => setTimeout(ok, 150)); return { prices: ids.map(() => ({ in: 1, cached_in: 0.1, out: 1, max_output: 4096 })) }; } });
  const wait = async (n) => { for (let i = 0; i < 200 && held.length < n; i++) await new Promise((ok) => setTimeout(ok, 10)); };
  // One agent call in flight fills the only slot; a second waits, then hangs up before the slot frees.
  const first = rig.post(rig.job(1));
  await wait(1);
  // A raw request whose socket is destroyed during the gateway's price lookup: the response's `close` fires before `slot()`
  // registers its listener, so nothing would ever abort the wait.
  const token = rig.job(2);
  const u = new URL(`${rig.front.url}/api/v1/responses`);
  const raw = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
  raw.on("error", () => {});
  raw.end(JSON.stringify({ model: "role:default", stream: true, input: [] }));
  await new Promise((ok) => setTimeout(ok, 60));
  raw.destroy();
  await new Promise((ok) => setTimeout(ok, 120));
  held[0]();
  assert.equal((await first).status, 200);
  await new Promise((ok) => setTimeout(ok, 150));
  // The slot freed but the caller was gone: nothing was sent to the vendor for it (one call, not two).
  assert.equal(held.length, 1);
  assert.equal(rig.gw.db.prepare("SELECT COUNT(*) AS n FROM calls").get().n, 1);
});

test("gateway: a check's stopped call is cut off upstream and settles now, not read to its end and billed in full", async (t) => {
  // The vendor keeps sending after the client hangs up (it bills a generation it already started). A stopped check's call is
  // aborted instead: the stream is cancelled, the ledger row is written now (not left a hold), and cancelByKey/settled say so.
  let vendorClosed = false, streamed = 0;
  const upstream = await serve((req, res) => {
    req.resume(); req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: {"id":"gen-stop","choices":[{"delta":{"content":"hello"}}]}\n\n`);
      // Then a slow drip: a gateway that reads it to the end bills all of it, an aborted one stops at once.
      const drip = setInterval(() => { if (vendorClosed) return clearInterval(drip); try { res.write(`data: {"choices":[{"delta":{"content":"x"}}]}\n\n`); streamed++; } catch { clearInterval(drip); } }, 20);
      req.socket.on("close", () => { vendorClosed = true; clearInterval(drip); });
    });
  });
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), "{}");
  writeFileSync(join(dir, "gateway.json"), "{}");
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => ({ openrouter_key: "sk-real", gateway_job_secret: "job-secret" })[n] ?? "", upstream: upstream.url, modelsUrl, streamIdleMs: 60_000 });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.closeAllConnections?.(); upstream.s.close(); front.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "check", component: "review:run1" });
  const runKey = createHash("sha256").update(token).digest("hex");
  const reserved = () => gw.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE run_key = ? AND status = 'reserved'").get(runKey).n;
  const call = () => fetch(`${front.url}/api/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ model: "m", stream: true, messages: [] }) }).then((r) => r.text().catch(() => ""));
  const first = call();
  // Its call is up and its ledger row is a hold; the module stops the check.
  for (let i = 0; i < 200 && !reserved(); i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(reserved(), 1);
  assert.equal(gw.cancelByKey(runKey), true, "the run key had a call in flight");
  assert.equal(await gw.settled(runKey, 5_000), true, "it settled");
  await first;
  // Settled now, at a number, never a hold: the check's frozen cost is what the gateway billed, not a reservation.
  const row = gw.db.prepare("SELECT status, cost_usd FROM calls WHERE run_key = ?").get(runKey);
  assert.notEqual(row.status, "reserved");
  assert.equal(typeof row.cost_usd, "number");
  // The gateway stopped reading the drip early: it did not read the generation to its end and bill all of it.
  assert.equal(streamed < 10, true, `the gateway stopped reading early (saw ${streamed} extra chunks)`);
  // Nothing is in flight for a key that has none: a cancel is a no-op there.
  assert.equal(gw.cancelByKey(runKey), false);
});

test("gateway: a stop during a retry wait ends the call at once and settles it, not after the wait and not as a hold", async (t) => {
  // The upstream rate-limits once with a long Retry-After. A check stopped while waiting must not sit out the delay (which would
  // leave its ledger row a hold for the check's cost to freeze): the stop ends the wait and the row settles now.
  let hits = 0;
  const upstream = await serve(async (req, res) => {
    await read(req); hits++;
    res.writeHead(429, { "content-type": "application/json", "retry-after": "30" }); res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow down" } }));
  });
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), "{}");
  writeFileSync(join(dir, "gateway.json"), "{}");
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => ({ openrouter_key: "sk-real", gateway_job_secret: "job-secret" })[n] ?? "", upstream: upstream.url, modelsUrl, retryDelaysMs: [0, 0, 0] });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.closeAllConnections?.(); upstream.s.close(); front.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "check", component: "review:run2" });
  const runKey = createHash("sha256").update(token).digest("hex");
  const reserved = () => gw.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE run_key = ? AND status = 'reserved'").get(runKey).n;
  const call = () => fetch(`${front.url}/api/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ model: "m", stream: true, messages: [] }) }).then((r) => r.text().catch(() => ""));
  const first = call();
  for (let i = 0; i < 200 && !(hits && reserved()); i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(reserved(), 1, "the call is waiting out its retry, its hold on the ledger");
  const t0 = Date.now();
  assert.equal(gw.cancelByKey(runKey), true);
  assert.equal(await gw.settled(runKey, 2_000), true, "the wait ended and the row settled, not left a hold");
  await first;
  assert.equal(Date.now() - t0 < 2_000, true, `settled well before the 30s retry-after (${Date.now() - t0}ms)`);
  assert.notEqual(gw.db.prepare("SELECT status FROM calls WHERE run_key = ?").get(runKey).status, "reserved");
  assert.equal(hits, 1, "no retry was sent after the stop");
});

test("gateway: a stop that lands while the request is in flight answers 503 and releases the reservation, not a charged 502", async (t) => {
  // The vendor holds the answer open (no first byte). A check stopped now must not be read to an end nobody wants: its call is
  // aborted, the abort's own reason is recognised as the stop (not a transport error), and the hold is released, so the check
  // reads a free cost rather than a charge. The caller gets the stop's 503, not an upstream_error 502.
  let hit = false;
  const upstream = await serve(async (req, res) => {
    await read(req); hit = true;
    res.writeHead(200, { "content-type": "text/event-stream" });
    // Open, with nothing after the headers: the gateway is waiting on the first event when the stop lands.
  });
  const dir = mkdtempSync(join(tmpdir(), "gw-"));
  writeFileSync(join(dir, "grants.json"), "{}");
  writeFileSync(join(dir, "gateway.json"), "{}");
  const gw = gateway({ dbFile: join(dir, "usage.db"), grantsFile: join(dir, "grants.json"), settingsFile: join(dir, "gateway.json"), secret: (n) => ({ openrouter_key: "sk-real", gateway_job_secret: "job-secret" })[n] ?? "", upstream: upstream.url, modelsUrl, streamIdleMs: 60_000 });
  const front = await serve((req, res) => gw.handle(req, res));
  t.after(() => { upstream.s.closeAllConnections?.(); upstream.s.close(); front.s.close(); gw.close(); });
  const token = mintToken("job-secret", { kind: "check", component: "review:run3" });
  const runKey = createHash("sha256").update(token).digest("hex");
  const raw = JSON.stringify({ model: "m", stream: true, messages: [] });
  const reserved = () => gw.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE run_key = ? AND status = 'reserved'").get(runKey).n;
  const call = fetch(`${front.url}/api/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: raw });
  for (let i = 0; i < 200 && !(hit && reserved()); i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(reserved(), 1, "the request is up, its hold on the ledger");
  assert.equal(gw.cancelByKey(runKey), true);
  const res = await call;
  assert.equal(res.status, 503, "the stop's own answer, not an upstream_error 502");
  const body = await res.json();
  assert.equal(body.error?.type ?? body.error?.code, "unavailable");
  assert.equal(await gw.settled(runKey, 2_000), true, "the row settled");
  const row = gw.db.prepare("SELECT status, cost_usd FROM calls WHERE run_key = ?").get(runKey);
  // The vendor accepted the request, so the call is a cut-off one: settled at the reservation (a hold, not free: a stop must not
  // hide a charge), never zero, and with a true-up still able to reconcile it from the vendor's record.
  assert.equal(row.status, "upstream_error");
  assert.ok(row.cost_usd > 0, `not free (${JSON.stringify(row)})`);
  assert.equal(gw.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE run_key = ? AND status = 'reserved'").get(runKey).n, 0, "no hold left for settled() to wait on");
});

// Temporary (#2415): function_call items whose arguments miss a required field, or differ between the stream's forms, are logged.
test("gateway: a tool call with empty or disagreeing arguments is written to diag/tool-args.jsonl; a normal one is not", async (t) => {
  const rig = await streamRig(t);
  const file = join(rig.dir, "diag", "tool-args.jsonl");
  const lane = signed("lane-secret", { k: "agent", a: "ag2", c: "Aria" }, Date.now());
  const tools = [{ type: "function", name: "slack_read_thread", parameters: { type: "object", required: ["channel_id"] } }];
  const call = (events) => { rig.answers.push(streamed(sse([...opened("gen-t"), ...events, { type: "response.completed", response: { id: "gen-t", model: "m", output: [], usage: { input_tokens: 10, output_tokens: 5, cost: 0.02 } } }]))); return fetch(`${rig.front.url}/api/v1/responses`, { method: "POST", headers: { authorization: `Bearer ${lane}` }, body: JSON.stringify({ ...rig.body, tools }) }).then((r) => r.text()); };
  const item = (args) => ({ type: "function_call", id: "fc_1", call_id: "call_1", name: "slack_read_thread", arguments: args });
  const flow = (deltas, done, itemDone) => [
    { type: "response.output_item.added", output_index: 0, item: item("") },
    ...deltas.map((delta) => ({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta })),
    { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: done },
    { type: "response.output_item.done", output_index: 0, item: item(itemDone) },
  ];
  const post = () => fetch(`${rig.front.url}/api/v1/responses`, { method: "POST", headers: { authorization: `Bearer ${lane}` }, body: JSON.stringify({ ...rig.body, tools }) }).then((r) => r.text());
  const lines = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

  await call(flow(['{"channel_id":', '"C1"}'], '{"channel_id":"C1"}', '{"channel_id":"C1"}'));
  assert.equal(lines().length, 0, "a normal call logs nothing");

  await call(flow([], "{}", "{}"));
  let [first] = lines();
  assert.deepEqual([first.tool, first.missing, first.agent, first.gen, first.args.done], ["slack_read_thread", ["channel_id"], "ag2", "gen-t", "{}"]);
  assert.ok(first.events.length >= 3);
  assert.deepEqual(first.events.map((e) => e.type).slice(0, 1), ["response.output_item.added"]);
  assert.ok(first.events.every((e) => e.delta === undefined && e.arguments === undefined), "an event carries a shape, not argument text");

  await call(flow(['{"channel_id":"C1"}'], "{}", "{}"));
  const [, second] = lines();
  assert.equal(second.disagree, true);
  assert.equal(second.args.delta, '{"channel_id":"C1"}');
  assert.equal(lines().length, 2);

  // A huge opening event (Codex's echoed instructions) drops no later item's deltas.
  rig.answers.push(streamed(sse([...opened("gen-big", "x".repeat(300_000)), ...flow(['{"channel_id":"C1"}'], "{}", "{}"), { type: "response.completed", response: { id: "gen-big", model: "m", output: [], usage: { input_tokens: 10, output_tokens: 5, cost: 0.02 } } }])));
  await post();
  const [, , third] = lines();
  assert.equal(third.args.delta, '{"channel_id":"C1"}', "the delta survived an oversized earlier event");

  // A stream cut before completion is not evidence of empty arguments.
  rig.answers.push(streamed(sse([...opened("gen-cut"), ...flow([], "{}", "{}"), failed("gen-cut", "server_error")])));
  await post();
  assert.equal(lines().length, 3, "an aborted stream logs nothing");

  // A credential in a delta (even one the done form drops) is redacted, as are the raw events.
  const key = "sk-live_abcdefghijklmnopqrstuvwx";
  rig.answers.push(streamed(sse([...opened("gen-key"), ...flow([`{"channel_id":"${key}"}`], "{}", "{}"), { type: "response.completed", response: { id: "gen-key", model: "m", output: [], usage: { input_tokens: 10, output_tokens: 5, cost: 0.02 } } }])));
  await post();
  const [, , , fourth] = lines();
  assert.equal(fourth.args.delta, '{"channel_id":"[secret]"}');
  assert.ok(!JSON.stringify(fourth).includes(key), "no representation or event carries the key");
  assert.equal(lines().length, 4);

  // A key split across two delta events: neither fragment reaches the file, though no single event matches a shape.
  const split = key.slice(0, 6), rest = key.slice(6);
  rig.answers.push(streamed(sse([...opened("gen-split"), ...flow([`{"channel_id":"${split}`, `${rest}"}`], "{}", "{}"), { type: "response.completed", response: { id: "gen-split", model: "m", output: [], usage: { input_tokens: 10, output_tokens: 5, cost: 0.02 } } }])));
  await post();
  const last = lines().at(-1);
  assert.equal(last.args.delta, '{"channel_id":"[secret]"}');
  assert.ok(!JSON.stringify(last).includes(split) && !JSON.stringify(last).includes(rest), "no event or representation carries a fragment");
  assert.equal(lines().length, 5);
});
