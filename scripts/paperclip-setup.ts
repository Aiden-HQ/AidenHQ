#!/usr/bin/env node
// Idempotently provisions Paperclip from config/paperclip.yaml. Env: PAPERCLIP_URL/EMAIL/PASSWORD/NAME, AIDENHQ_ENV_FILE, AIDENHQ_PAPERCLIP_CONFIG. Secrets go to AIDENHQ_SECRETS_DIR (0600), never printed.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ensureAppTasks, ensureBackupRetention, ensureChatTasks, ensureFleetIssues, ensureReviewLogs, holdFleetIssues, grantEntry, mapLimit, retireIdeaTasks } from "./modules.ts";
import { busyRemovedMembers, carryRetiredLogs, retireUnconfigured } from "./retire-agents.ts";
import { resumeQuietStart, routinePlan, syncAgents, syncRoutines } from "./paperclip-diff.ts";
import { ensureAgentKeys, ensureEventsPlugin } from "./paperclip-events.ts";
import { agentSkills, forRun, handbookParts, laneHandbook, publishHandbooks, readInstructions as readHandbook } from "./handbook.ts";
import { recoverStalePid } from "./paperclip-recover.ts";

type Obj = Record<string, any>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromScripts = createRequire(join(repo, "scripts/package.json"));
let YAML: any;
try {
  YAML = requireFromScripts("yaml");
} catch {
  console.error("Missing dependency: run `bun install --cwd scripts --frozen-lockfile` first.");
  process.exit(1);
}


function loadEnv(path: string) {
  const env: Record<string, string> = {};
  if (!existsSync(path)) return env;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
  return env;
}

const envFile = process.env.AIDENHQ_ENV_FILE ?? join(repo, ".env");
const dotenv = loadEnv(envFile);
const env = (k: string, d?: string) => (process.env[k] ?? dotenv[k] ?? d) as string;
const secretsDir = env("AIDENHQ_SECRETS_DIR");
// The secret vault (ops/vault): once it exists, its view must be mounted, or secrets written here land on disk in plaintext.
if (existsSync(join(process.env.HOME ?? "", ".local/share/aidenhq/vault.enc"))) {
  try { execFileSync("mountpoint", ["-q", secretsDir]); } catch { console.error(`The secret vault isn't mounted at ${secretsDir}: sudo systemctl start aidenhq-vault (ops/vault/README.md).`); process.exit(1); }
}
if (!secretsDir) fail("AIDENHQ_SECRETS_DIR is not set (.env)");
const baseUrl = env("PAPERCLIP_URL", "http://localhost:3100");
const origin = new URL(baseUrl).origin;
const configDir = resolve(repo, env("AIDENHQ_CONFIG_DIR", "config"));
const customCfg = process.env.AIDENHQ_PAPERCLIP_CONFIG;
const cfgPath = customCfg ? resolve(repo, customCfg) : join(configDir, "paperclip.yaml");
if (!existsSync(cfgPath)) { console.error(`${cfgPath} is missing: run \`node scripts/compile.ts\` first.`); process.exit(1); }
const cfg: Obj = YAML.parse(readFileSync(cfgPath, "utf8"));
// Only the work company keeps the upstream secret file names; other companies' secrets get a suffix.
const isWork = !customCfg || cfg.company.name === "work";
const companySuffix = isWork ? "" : `_${cfg.company.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

const secretPath = (name: string) => join(secretsDir, name);
const readSecret = (name: string) => (existsSync(secretPath(name)) ? readFileSync(secretPath(name), "utf8").trim() : "");
function writeSecret(name: string, value: string) {
  writeFileSync(secretPath(name), value, { mode: 0o600 });
  chmodSync(secretPath(name), 0o600);
}

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}
const step = (msg: string) => console.log(`• ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));


let boardKey = "";
let sessionCookie = "";

async function api(method: string, path: string, body?: unknown, { auth = "board", allow = [], timeoutMs = 30_000 }: { auth?: string; allow?: number[]; timeoutMs?: number } = {}) {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (auth === "board" && boardKey) headers.authorization = `Bearer ${boardKey}`;
  if (auth === "session") headers.cookie = sessionCookie;
  // Better Auth and the board-mutation guard both check Origin for browser-style calls.
  if (auth !== "board") headers.origin = origin;
  const res = await fetch(new URL(path, baseUrl), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch { json = { raw: text.slice(0, 300) }; }
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${path} → ${res.status}: ${JSON.stringify(json).slice(0, 400)}`);
  return { status: res.status, json, headers: res.headers };
}


// Never waits on a terminal that isn't there (an unattended install, ops/apply-config.sh from a script): it stops, saying what is missing.
function ask(question: string, { hidden = false }: { hidden?: boolean } = {}): Promise<string> {
  if (!process.stdin.isTTY) fail(`no terminal to ask "${question.trim()}": set PAPERCLIP_EMAIL, PAPERCLIP_PASSWORD and PAPERCLIP_NAME (ops/setup.sh passes them)`);
  return new Promise<string>((resolveAnswer) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true }) as ReturnType<typeof createInterface> & { _writeToOutput: (s: string) => void; output: NodeJS.WritableStream }; // _writeToOutput and output are Node internals
    if (hidden) {
      rl._writeToOutput = (s: string) => {
        if (s.includes(question)) rl.output.write(s);
      };
    }
    rl.question(question, (answer: string) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolveAnswer(answer.trim());
    });
  });
}


// The wait is bounded by elapsed time, not probe count (a server that accepts but never answers must not stretch it); a minute of silence tries the one known cause once (unclean Postgres shutdown).
const HEALTH_TIMEOUT_MS = Number(process.env.AIDENHQ_HEALTH_TIMEOUT_MS || 180_000), HEALTH_RECOVER_AFTER_MS = Math.min(60_000, HEALTH_TIMEOUT_MS);
async function waitForHealth() {
  step(`Waiting for Paperclip at ${baseUrl}`);
  const start = Date.now();
  let recovered = false;
  while (Date.now() - start < HEALTH_TIMEOUT_MS) {
    if (!recovered && Date.now() - start >= HEALTH_RECOVER_AFTER_MS) {
      recovered = true;
      try { recoverStalePid({ repo, dataDir: resolve(repo, env("AIDENHQ_DATA_DIR", "./data")), env: { ...process.env, ...dotenv } }); } catch { /* ignore: fail loudly below */ }
    }
    // A probe never outlives the remaining wait.
    const left = HEALTH_TIMEOUT_MS - (Date.now() - start);
    try {
      const { json } = await api("GET", "/api/health", undefined, { auth: "none", timeoutMs: Math.max(1, Math.min(12_000, left)) });
      if (json.status === "ok") return json;
    } catch {
      /* ignore: not up yet, or this probe timed out (it did not outlive the budget) */
    }
    const rest = HEALTH_TIMEOUT_MS - (Date.now() - start);
    if (rest > 0) await sleep(Math.min(2000, rest));
  }
  fail("Paperclip did not become healthy (docker compose logs paperclip)");
}

async function ensureBoardKey(health: Obj) {
  boardKey = readSecret("paperclip_board_key");
  if (boardKey) {
    const me = await api("GET", "/api/cli-auth/me", undefined, { allow: [401, 403] });
    if (me.status === 200 && me.json.isInstanceAdmin) {
      step("Board API key is valid");
      return;
    }
    boardKey = "";
  }
  // The owner's Paperclip login: the environment, else what ops/setup.sh made it from (the owner's email, the vault's password).
  const email = env("PAPERCLIP_EMAIL") || cfg.settings?.owner_email?.value || (await ask("Paperclip email: "));
  const password = env("PAPERCLIP_PASSWORD") || readSecret("paperclip_owner_password") || (await ask("Paperclip password (8+ chars): ", { hidden: true }));
  let res = await api("POST", "/api/auth/sign-in/email", { email, password, rememberMe: true }, { auth: "none", allow: [401] });
  if (res.status === 401) {
    if (health.bootstrapStatus !== "bootstrap_pending") fail("sign-in failed (wrong password?)");
    const name = env("PAPERCLIP_NAME") || cfg.owner_name || (await ask("No account yet. Your name: "));
    step("Creating your Paperclip account");
    await sleep(3500); // auth endpoints allow 3 requests / 10 s
    res = await api("POST", "/api/auth/sign-up/email", { name, email, password, rememberMe: true }, { auth: "none", allow: [400, 403] });
    // Sign-up is closed unless .env opens it (compose.yaml): .env.example and ops/setup.sh open it for this first account.
    if (res.status >= 400) fail(`Paperclip refused to create your account (${res.status}: ${JSON.stringify(res.json).slice(0, 200)}); if sign-up is closed, set PAPERCLIP_DISABLE_SIGN_UP=false in .env until it exists, then run this again`);
  }
  sessionCookie = (res.headers.getSetCookie?.() ?? [])
    .map((c) => c.split(";")[0]!)
    .filter((c) => c.includes("session_token"))
    .join("; ");
  if (!sessionCookie) fail("no session cookie returned by sign-in");

  const me = await api("GET", "/api/cli-auth/me", undefined, { auth: "session" });
  if (!me.json.isInstanceAdmin) {
    const claim = await api("POST", "/api/bootstrap/claim", {}, { auth: "session", allow: [409] });
    if (claim.status === 409) fail("this Paperclip instance is already owned by another account");
    step("Claimed instance ownership");
  }
  const key = await api("POST", "/api/board-api-keys", { name: "aidenhq-setup", expiresAt: null }, { auth: "session" });
  boardKey = key.json.token;
  writeSecret("paperclip_board_key", boardKey);
  step("Created board API key (saved to secrets dir)");
}

async function ensureCompany() {
  const { json } = await api("GET", "/api/companies");
  let company = json.find((c: Obj) => c.name === cfg.company.name && c.status !== "archived");
  if (!company) {
    company = (await api("POST", "/api/companies", { name: cfg.company.name, description: cfg.company.description ?? null })).json;
    step(`Created company ${company.name} (${company.issuePrefix})`);
  } else step(`Company ${company.name} exists (${company.issuePrefix})`);
  return company;
}

async function ensureLabels(companyId: string) {
  const { json: existing } = await api("GET", `/api/companies/${companyId}/labels`);
  for (const l of cfg.labels ?? []) {
    if (existing.some((e: Obj) => e.name === l.name)) continue;
    await api("POST", `/api/companies/${companyId}/labels`, { name: l.name, color: l.color });
    step(`Created label ${l.name}`);
  }
}

const ENGINES = (() => { try { return JSON.parse(readFileSync(join(configDir, "engines.json"), "utf8")); } catch { return {}; } })();
const instanceDir = env("AIDENHQ_INSTANCE_DIR", "");
/** The instance's own settings as instance.yaml writes them (a removed setting included), or none. */
const instanceSettings = (): Obj => { try { return YAML.parse(readFileSync(join(instanceDir, "instance.yaml"), "utf8"))?.settings ?? {}; } catch { return {}; } };
const readInstructions = (a: Obj) => { try { return readHandbook(cfg, a, { repo, instanceDir }); } catch (e) { fail((e as Error).message); } };

/** An agent's Paperclip record: it tracks and schedules only (no env or secrets); the kernel runs its jobs. setupKey is its identity. */
function agentBody(key: string, a: Obj) {
  const models = a.models ?? [];
  if (!Array.isArray(models) || models.some((m: unknown) => typeof m !== "string")) fail(`agent ${key}: models must be a list of model ids`);
  // A kind whose models carry a prefix (a router's) takes only those ids.
  const prefix = ENGINES[a.engine]?.model_prefix;
  if (prefix && a.profile === "engineer" && a.model && !a.model.startsWith(prefix)) fail(`agent ${key}: engine ${a.engine} needs model: ${prefix}<model>`);
  const engineer = a.profile === "engineer";
  return {
    name: a.name,
    role: "general",
    title: a.title ?? null,
    runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0, wakeOnDemand: false, maxConcurrentRuns: 1 } },
    // Paperclip's own budget stop stays off (0 = no limit): spend limits are the model gateway's.
    budgetMonthlyCents: 0,
    defaultEnvironmentId: null,
    // An Engineer (runnerEngine): `brief: true` makes its handbook the brief delegators read.
    metadata: {
      setupKey: `aidenhq:${key}`, module: a.module, tier: a.tier, isolation: a.isolation, profile: a.profile, engine: a.engine, ...(a.model ? { model: a.model } : {}),
      ...(engineer ? { runnerEngine: true, ...(a.image ? { box: true } : {}), ...(a.max_parallel ? { maxParallel: a.max_parallel } : {}), ...(models.length ? { models } : {}), ...(a.brief ? { brief: readInstructions(a)!.trim() } : {}) } : {}),
      // A session offers its models in the board's picker; it is not an Engineer (no runnerEngine).
      ...(a.profile === "session" && models.length ? { models } : {}),
      ...display(key, a),
    },
  };
}

const display = (key: string, a: Obj) => {
  if (a.teammate !== undefined && (typeof a.teammate?.job !== "string" || !Array.isArray(a.teammate.staff) || !Array.isArray(a.teammate.controls))) fail(`agent ${key}: teammate must be compiled (job, sample, staff, controls, face): run scripts/compile.ts`);
  if (a.department !== undefined && (typeof a.department?.id !== "string" || typeof a.department.name !== "string" || !Number.isInteger(a.department.order))) fail(`agent ${key}: department must be compiled (id, name, order): run scripts/compile.ts`);
  // team: lists its members ({key, name}); a member names its team record's key.
  const team = a.team ? { team: { name: a.team.name, members: a.team.members.map((k: string) => ({ key: k, name: cfg.agents[k].name })) } } : {};
  // roles stay on the record so a successor can be found by role after retirement (retire-agents.ts).
  const teammate = a.teammate ? { teammate: { job: a.teammate.job, sample: a.teammate.sample, staff: a.teammate.staff, controls: a.teammate.controls, face: a.teammate.face, ...(a.teammate.first ? { first: a.teammate.first } : {}) } } : {};
  return { ...teammate, ...(a.department ? { department: a.department } : {}), ...(!a.member_of && a.roles?.length ? { roles: a.roles } : {}), ...team, ...(a.member_of ? { memberOf: a.member_of, ...(a.repos?.length ? { repos: a.repos } : {}) } : {}) };
};

// Paperclip secrets only Paperclip-run agents used: deleted once no agent refers to them.
const OLD_SECRETS = ["openrouter-key", "unused-openai-key", "gateway-harness-key"];
async function dropOldSecrets(companyId: string) {
  const { json } = await api("GET", `/api/companies/${companyId}/secrets`);
  for (const x of json.filter((x: Obj) => OLD_SECRETS.includes(x.name))) {
    try {
      await api("DELETE", `/api/secrets/${x.id}`);
      step(`Removed Paperclip's ${x.name} secret (no agent runs in Paperclip)`);
    } catch (e) {
      console.warn(`! couldn't remove Paperclip's ${x.name} secret (delete it in Paperclip's UI): ${(e as Error).message}`);
    }
  }
}

const revInputs: Record<string, string> = {};
const handbooks: Record<string, string> = {}; // each agent's compiled AGENTS.md (the fast lane's prompt)
async function ensureAgents(companyId: string, fleetIssues: string) {
  const { json: agents } = await api("GET", `/api/companies/${companyId}/agents`);
  const plans = Object.entries<Obj>(cfg.agents ?? {}).map(([key, a]) => {
    let instructions: string, lane: string;
    try {
      instructions = handbookParts(cfg, key, a, { repo, instanceDir, fleetIssues }).map(([, t]) => t).join("");
      lane = laneHandbook(cfg, a, { repo, instanceDir, fleetIssues });
    } catch (e) { fail((e as Error).message); }
    const agent = agents.find((x: Obj) => x.metadata?.setupKey === `aidenhq:${key}` && x.status !== "terminated") ?? (a.member_of ? undefined : agents.find((x: Obj) => x.name === a.name && x.status !== "terminated"));
    const body = agentBody(key, a);
    revInputs[key] = instructions; // the rev's text (revOf)
    // The lane gets the agent's handbook, the untrusted-text rule and its marked prompts, not the shared run sections.
    handbooks[key] = lane;
    return { key, a, agent, body, instructions };
  });
  // Paperclip's copy is what people read; its `{{memory}}` names what fills it.
  const shown = (t: string) => t.replaceAll("{{memory}}", "_(This agent's memory, filled in when each run starts; the board's Memory tab shows it.)_");
  const live = await syncAgents({ api, companyId, rows: agents, plans: plans.map((p) => ({ key: p.key, name: p.a.name, agent: p.agent, body: p.body, instructions: shown(forRun(p.instructions)) })), step });
  // The kernel's copy: an engine home's instructions file per kind of run, under each agent's Paperclip id (kernel/src/boxes.ts); compile already wrote it for known agents so a job admitted mid-upgrade reads the current handbook.
  publishHandbooks(cfg, { configDir, by: (key) => live[key]!.id, repo, instanceDir, fleetIssues });
  return live;
}

async function ensureReportingLines(agents: Record<string, Obj>) {
  for (const [key, a] of Object.entries<Obj>(cfg.agents ?? {})) {
    if (!a.reports_to) continue;
    const manager = agents[a.reports_to];
    if (!manager || a.reports_to === key) fail(`agent ${key}: reports_to must be another agent in this config (got ${a.reports_to})`);
    if (agents[key]!.reportsTo === manager.id) continue;
    await api("PATCH", `/api/agents/${agents[key]!.id}`, { reportsTo: manager.id });
    step(`${cfg.agents[key].name} now reports to ${cfg.agents[a.reports_to].name}`);
  }
}

async function ensureOpsKey(agent: Obj) {
  // ops-mcp creates tasks as the agent holding the kernel.ops-key role; another agent's key (role moved) is replaced.
  const existing = readSecret(`paperclip_ops_key${companySuffix}`);
  if (existing) {
    const res = await fetch(new URL("/api/agents/me", baseUrl), { headers: { authorization: `Bearer ${existing}` }, signal: AbortSignal.timeout(30_000) });
    if (res.ok && (await res.json()).id === agent.id) {
      step("ops-mcp agent key is valid");
      return false;
    }
  }
  const { json } = await api("POST", `/api/agents/${agent.id}/keys`, { name: "ops-mcp" });
  writeSecret(`paperclip_ops_key${companySuffix}`, json.token);
  step("Created ops-mcp agent key (saved to secrets dir)");
  return true;
}

/** Fast chat lane config (secret `lane_config`): per `chat:` agent its id, chat settings, handbook, lane tools (called via the kernel proxy as that agent) and Telegram bot token. Rewritten in place only on change (the lane re-reads it). */
async function ensureLaneConfig(agents: Record<string, Obj>, chatTasks: Record<string, string>) {
  const out: Obj = {};
  for (const [key, a] of Object.entries<Obj>(cfg.agents ?? {})) {
    if (!a.chat || !agents[key]) continue;
    const tools = (a.chat.tools ?? []).map((t: string) => {
      const [connection, tool] = t.split(".");
      return { connection, name: tool }; // through the kernel's proxy, as the lane agent
    });
    const telegram = a.chat.telegram ? readSecret(`chat_${key}_telegram_bot_token`) : "";
    if (a.chat.telegram && !telegram) console.warn(`warning: ${a.name} has chat.telegram on but no chat_${key}_telegram_bot_token in the vault; board chat only`);
    out[key] = { id: agents[key].id, name: a.name, chat_task: chatTasks[key], model: a.chat.model, reasoning: a.chat.reasoning, deadline_s: a.chat.deadline_s, prompt: handbooks[key] ?? "", tools, ...(telegram ? { telegram_token: telegram } : {}) };
  }
  const text = Object.keys(out).length ? JSON.stringify({ agents: out }) : "";
  if (readSecret("lane_config") === text) return;
  writeSecret("lane_config", text);
  step(`Wrote the fast lane config (${Object.keys(out).join(", ") || "no lane agents"})`);
}

function updateSystemYaml(companyId: string) {
  const path = join(configDir, "system.yaml");
  if (!existsSync(path)) fail("config/system.yaml missing (run scripts/bootstrap.sh)");
  const text = readFileSync(path, "utf8");
  const doc = YAML.parseDocument(text);
  if (doc.getIn(["paperclip", "company_id"]) === companyId) return false;
  doc.setIn(["paperclip", "company_id"], companyId);
  writeFileSync(path, doc.toString());
  step("Wrote company_id to config/system.yaml");
  return true;
}

/** Each routine, its schedules and webhook, by compiled key (in the grants table and a marker in the routine), written only where Paperclip differs. */
async function ensureRoutines(companyId: string, agents: Record<string, Obj>) {
  const plans = Object.entries<Obj>(cfg.routines ?? {}).map(([key, r]) => {
    const agent = agents[r.agent] ?? fail(`routine ${key}: unknown agent ${r.agent}`);
    try { return routinePlan(key, r, agent.id, (name) => Boolean(readSecret(`${name}${companySuffix}`))); } catch (e) { return fail((e as Error).message); }
  });
  // A routine's key is the kernel's alone (never Paperclip's): the live map lands in the grants table before a new routine's triggers.
  const setKeys = (k: Record<string, string>) => {
    for (const id of Object.keys(routineKeys)) delete routineKeys[id];
    Object.assign(routineKeys, k);
    writeGrants(agents, reviewLogs, chatTasks, appTasks);
  };
  const synced = await syncRoutines({
    api, companyId, plans, keys: { ...routineKeys }, step, onKeys: setKeys,
    onWebhook: (plan, material) => {
      const r = cfg.routines[plan.key];
      const prefix = r.webhook_secrets;
      writeSecret(`${prefix}_url${companySuffix}`, material.webhookUrl);
      writeSecret(`${prefix}_secret${companySuffix}`, material.webhookSecret);
    },
  });
  routinesReady = true;
  setKeys(synced);
  // The removed quiet start (an install whose instance.yaml still sets it): its paused routines resumed once (paperclip-diff.ts).
  const done = join(configDir, "grants", "quiet-start-resumed");
  // The marker is written once the check finished (or had nothing to do); without it every apply runs setup again
  // (apply-config-work.sh setupInputs).
  if (!existsSync(done)) {
    const quiet = (key: string) => Boolean(cfg.routines?.[key]?.schedules?.length || cfg.routines?.[key]?.event != null);
    if (instanceSettings().quiet_start !== "on" || (await resumeQuietStart({ api, plans, live: synced, quiet, step }))) writeFileSync(done, `${new Date().toISOString()}\n`);
  }
}

/** The static half of fleet_catalog (read by paperclip-tasks-mcp): every agent's routing text, reporting line, roles, tools and routines; live apps are merged in by the tool. */
function writeCatalog() {
  if (!isWork) return;
  const agentsOut = Object.entries<Obj>(cfg.agents ?? {}).map(([key, a]) => ({
    key,
    name: a.name,
    title: a.title ?? "",
    description: a.description,
    reports_to: a.reports_to ?? null,
    roles: a.member_of ? [] : a.roles ?? [],
    mcp_servers: a.mcp_servers ?? [],
    tools: a.enabled_tools ?? {},
    // Each routine's key and schedules as compiled: what a routine change (change_settings) names and keeps.
    routines: Object.entries<Obj>(cfg.routines ?? {}).filter(([, r]) => r.agent === key).map(([k, r]) => ({ key: k, title: r.title, schedules: r.schedules ?? [] })),
    ...(a.teammate ? { teammate: { job: a.teammate.job, sample: a.teammate.sample, staff: a.teammate.staff, controls: a.teammate.controls } } : {}),
    // A member does its team's work with the team's roles (the router picks it): say so, or a reader takes `roles: []` for no right.
    ...(a.team ? { team: a.team.members } : {}), ...(a.member_of ? { member_of: a.member_of, team_roles: cfg.agents?.[a.member_of]?.roles ?? [] } : {}),
  }));
  const mcp = Object.fromEntries(Object.keys(cfg.mcp_servers ?? {}).map((n) => [n, agentsOut.filter((a) => a.mcp_servers.includes(n)).map((a) => a.key)]));
  const path = join(resolve(repo, env("AIDENHQ_DATA_DIR", "./data")), "modules", "tasks", "catalog", "catalog.static.json");
  mkdirSync(dirname(path), { recursive: true });
  const modulesFile = join(repo, "config/modules.json");
  // Only what the agents' fleet_catalog needs (it stays small); `browse` is a third-party listing the instance doesn't install.
  const modules = existsSync(modulesFile) ? JSON.parse(readFileSync(modulesFile, "utf8")).map((m: Obj) => ({ name: m.name, description: m.description, marketplace: m.marketplace, tier: m.tier, enabled: m.enabled, ...(m.browse ? { browse: true } : {}), requires: m.requires ?? [], teammates: m.teammates ?? [] })) : [];
  writeFileSync(path, JSON.stringify({ agents: agentsOut, mcp_servers: mcp, modules }, null, 1));
  step("Wrote the capabilities catalog");
}

/** An agent's rev: first 12 hex of sha256(final handbook + adapter config + grants entry). Runs are stamped with it so a behaviour change ties to its apply. */
function revOf(key: string) {
  const a = cfg.agents[key];
  const entry = { roles: a.roles ?? [], tools: a.enabled_tools ?? {}, ...grantEntry(key, a, cfg.routines), model: a.model ?? null, effort: a.reasoning_effort ?? null };
  return createHash("sha256").update(revInputs[key] ?? "").update(JSON.stringify(entry)).digest("hex").slice(0, 12);
}

function appendRevs(table: Obj) {
  const gitSha = (dir: string) => { try { return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
  const product_sha = gitSha(repo);
  const instance_sha = env("AIDENHQ_INSTANCE_DIR") ? gitSha(env("AIDENHQ_INSTANCE_DIR")) : null;
  const file = join(configDir, "grants", "revs.jsonl");
  const last = new Map();
  // ignore: an unreadable or malformed file reads as none
  if (existsSync(file)) for (const l of readFileSync(file, "utf8").split("\n")) { try { const r = JSON.parse(l); last.set(r.agentId, r); } catch {} }
  const at = new Date().toISOString();
  const lines = Object.entries<Obj>(table.agents).filter(([id, g]) => { const p = last.get(id); return !p || p.rev !== g.rev || p.product_sha !== product_sha || p.instance_sha !== instance_sha; }).map(([agentId, g]) => JSON.stringify({ at, agent: g.key, agentId, rev: g.rev, product_sha, instance_sha }) + "\n");
  if (lines.length) appendFileSync(file, lines.join(""));
}

/** The grants table the kernel's tool proxy checks every caller against: Paperclip agent id -> {key, roles, tools, models, graded}. Keyed by id because agents can edit their own metadata. Written in place, never renamed (the board bind-mounts its directory). */
/** The grants table's log tasks (task-scope.ts logTasks): only setup may change them, so the retired-agent sweep skips them. */
type LogGrants = { agents?: Record<string, { review_log?: string; chat_task?: string } | undefined>; fleet_issues?: string; retired_logs?: { chat_task?: string[]; review_log?: string[] }; apps?: Record<string, { task?: string } | undefined> };
const readGrantsTable = (): LogGrants & { routine_keys?: Record<string, string>; routine_events?: Record<string, Obj> } => {
  try {
    return JSON.parse(readFileSync(join(configDir, "grants", "grants.json"), "utf8"));
  } catch {
    return {};
  }
};
/** The first write of an apply keeps the last table's routine keys until ensureRoutines adds each routine's. */
const lastGrants = readGrantsTable();
/** Log tasks this apply must leave alone: the table before and after writeGrants (the write drops a retired agent's entry). */
const logGrants = (): LogGrants => {
  const now = readGrantsTable();
  return {
    agents: { ...lastGrants.agents, ...now.agents },
    apps: { ...lastGrants.apps, ...now.apps },
    fleet_issues: now.fleet_issues || lastGrants.fleet_issues,
    retired_logs: { chat_task: [...new Set([...(lastGrants.retired_logs?.chat_task ?? []), ...(now.retired_logs?.chat_task ?? [])])], review_log: [...new Set([...(lastGrants.retired_logs?.review_log ?? []), ...(now.retired_logs?.review_log ?? [])])] },
  };
};
/** Each routine's compiled key by id: a run's wake names it so its own model applies. */
const routineKeys = { ...lastGrants.routine_keys };
let routinesReady = false;

function writeGrants(agents: Record<string, Obj>, reviewLogs: Record<string, string> = {}, chatTasks: Record<string, string> = {}, appTasks: Record<string, string> = {}) {
  if (!isWork) return;
  // A member's roles are its team record's, given at admission: the record alone holds them, so role lookups find the team.
  const table: Obj = { autonomy: cfg.autonomy ?? "off", agents: Object.fromEntries(Object.entries(agents).map(([key, a]) => [a.id, { key, roles: cfg.agents[key].member_of ? [] : cfg.agents[key].roles ?? [], tools: cfg.agents[key].enabled_tools ?? {}, ...grantEntry(key, cfg.agents[key], cfg.routines), rev: revOf(key), description: cfg.agents[key].description, ...(cfg.agents[key].delegate_to ? { delegate_to: cfg.agents[key].delegate_to } : {}), ...(cfg.agents[key].image ? { image: cfg.agents[key].image } : {}), ...(cfg.agents[key].isolation === "untrusted" ? { isolation: "untrusted" } : {}) }])) };
  if (fleetIssues) table.fleet_issues = fleetIssues;
  if (cfg.projects) table.projects = cfg.projects;
  // Only routines this config still has: a removed recipe's key leaves with its scoped grant, so a run queued meanwhile has no tools at admission.
  table.routine_keys = Object.fromEntries(Object.entries<string>(routineKeys).filter(([, key]) => cfg.routines?.[key] != null));
  // Event routine subscriptions are published only once Paperclip has the routine as compiled; until then the last ones stand.
  const events = !routinesReady ? Object.entries<Obj>(lastGrants.routine_events ?? {}) : Object.entries<string>(routineKeys).flatMap(([id, key]) => { const r = cfg.routines?.[key]; return r?.event && agents[r.agent] ? [[id, { key, agent: agents[r.agent]!.id, selector: r.event, live: r.live === true }]] : []; });
  if (events.length) table.routine_events = Object.fromEntries(events);
  // Routines whose schedules wait for their connections (modules.ts needs; the kernel switches them, routine-needs.ts): by Paperclip id.
  const needs = Object.entries<string>(routineKeys).flatMap(([id, key]) => { const r = cfg.routines?.[key]; return r?.needs?.length ? [[id, { needs: r.needs, schedules: (r.schedules ?? []).map((s: Obj) => s.label) }]] : []; });
  if (needs.length) table.routine_needs = Object.fromEntries(needs);
  // Routines that run once when their connection first connects (modules.ts after_connect): by Paperclip id, like the event routines.
  const after = Object.entries<string>(routineKeys).flatMap(([id, key]) => (cfg.routines?.[key]?.after_connect ? [[id, cfg.routines[key].after_connect]] : []));
  if (after.length) table.routine_after_connect = Object.fromEntries(after);
  for (const [key, a] of Object.entries(agents)) if (reviewLogs[key]) table.agents[a.id].review_log = reviewLogs[key];
  for (const [key, a] of Object.entries(agents)) if (chatTasks[key]) Object.assign(table.agents[a.id], { chat_task: chatTasks[key], chat_tools: cfg.agents[key].chat?.tools ?? [] });
  // Apps as callers (kernel/src/app-principal.ts): each app's owning agent, its app task and the tools its code calls, as compiled.
  const apps = Object.entries<Obj>(cfg.apps ?? {}).filter(([n, a]) => appTasks[n] && agents[a.owner]).map(([n, a]) => [n, { owner: agents[a.owner]!.id, task: appTasks[n], ...(a.calls ? { calls: a.calls } : {}) }]);
  if (apps.length) table.apps = Object.fromEntries(apps);
  for (const [key, a] of Object.entries(agents)) if (agentSkills(cfg, key).length) table.agents[a.id].skills = agentSkills(cfg, key);
  // retired_logs keeps a retired agent's log tasks named so the next sweep skips them (and retries a chat cancellation).
  const retired = carryRetiredLogs(lastGrants, new Set(Object.values(agents).map((a) => a.id)));
  if (retired.chat_task?.length || retired.review_log?.length) table.retired_logs = retired;
  const file = join(configDir, "grants", "grants.json");
  mkdirSync(dirname(file), { recursive: true });
  appendRevs(table);
  const next = JSON.stringify(table, null, 1) + "\n";
  if (existsSync(file) && readFileSync(file, "utf8") === next) return;
  writeFileSync(file, next, { mode: 0o644 });
  step(`Wrote the grants table (${Object.keys(table.agents).length} agents)`);
}

async function restartOpsMcp() {
  try {
    if (env("AIDENHQ_RUNTIME") === "kubernetes") {
      // Hosted: the new key is in the vault only; it reaches the pod through the runtime Secret, then the Deployment rolls.
      const [{ kubeClient }, { kubeRestart }, { syncRuntime }] = await Promise.all([import("../kernel/src/kube/client.ts"), import("../kernel/src/kube/apply.ts"), import("../kernel/src/kube/secrets.ts")]);
      const kube = kubeClient();
      const sync = () => syncRuntime({ kube, namespace: env("AIDENHQ_NAMESPACE"), name: env("AIDENHQ_RUNTIME_SECRET"), dir: secretsDir, staticKeys: JSON.parse(env("AIDENHQ_STATIC_KEYS", "[]")) });
      await kubeRestart({ kube, namespace: env("AIDENHQ_NAMESPACE"), sync })(["meetings-ops-mcp"]);
      step("Restarted ops-mcp to pick up the new key/config");
      return;
    }
    execFileSync("docker", ["compose", "up", "-d", "--no-deps", "--force-recreate", "meetings-ops-mcp"], { cwd: repo, stdio: "ignore", env: { ...process.env, ...dotenv } });
    step("Restarted ops-mcp to pick up the new key/config");
  } catch (e) {
    console.warn(`  warning: could not restart ops-mcp (${(e as Error).message}); restart the meetings-ops-mcp service`);
  }
}



const laps: string[] = [];
let lapAt = Date.now();
const lap = (name: string) => { const now = Date.now(); laps.push(`${name} ${((now - lapAt) / 1000).toFixed(1)}s`); lapAt = now; };
const health = await waitForHealth();
await ensureBoardKey(health);
// The instance's general settings row is the only place the dump scheduler reads this from (7-day default on a fresh host).
await ensureBackupRetention({ api, dailyDays: 3, step });
const company = await ensureCompany();
await ensureLabels(company.id);
await retireIdeaTasks({ api, companyId: company.id, step });
// A team member removed from instance.yaml while it still has open tasks: nothing is changed until they are drained or handed off.
const busy = await busyRemovedMembers({ api, companyId: company.id, cfg });
if (busy.length) fail(`team members removed while they still have open tasks: ${busy.map((m) => `${m.name} (${m.tasks.join(", ")})`).join("; ")}. Finish or hand off their tasks first, or keep them in teams: until then.`);
lap("login");
const fleetIssues = Object.values<Obj>(cfg.agents ?? {}).some((a: Obj) => a.heartbeat != null && a.heartbeat !== false) ? await ensureFleetIssues({ api, companyId: company.id, step }) : "";
const agents = await ensureAgents(company.id, fleetIssues);
lap("agents");
// Setup's log tasks are held by their agents (every open task has a holder); Fleet issues by the fleet-audit agent.
const holders = Object.fromEntries(Object.entries(agents).map(([k, a]) => [k, a.id]));
const auditor = Object.keys(cfg.agents ?? {}).find((k) => !cfg.agents[k].member_of && cfg.agents[k].roles?.includes("kernel.fleet-audit") && agents[k]);
await holdFleetIssues({ api, identifier: fleetIssues, holder: auditor ? agents[auditor]!.id : "", step });
await dropOldSecrets(company.id);
await ensureReportingLines(agents);
const reviewLogs = await ensureReviewLogs({ api, companyId: company.id, step, holders, keys: Object.entries<Obj>(cfg.agents ?? {}).filter(([k, x]) => !x.member_of && x.roles?.includes("kernel.fleet-audit") && agents[k]).map(([k]) => k) });
const chatTasks = isWork ? await ensureChatTasks({ api, companyId: company.id, step, holders, ownerName: cfg.owner_name, agents: Object.fromEntries(Object.entries<Obj>(cfg.agents ?? {}).filter(([k, x]) => x.chat && agents[k]).map(([k, x]) => [k, x.name])) }) : {};
const appTasks = isWork ? await ensureAppTasks({ api, companyId: company.id, step, holders: Object.fromEntries(Object.entries<Obj>(cfg.apps ?? {}).filter(([, a]) => agents[a.owner]).map(([n, a]) => [n, agents[a.owner]!.id])) }) : {};
writeGrants(agents, reviewLogs, chatTasks, appTasks);
lap("tasks");
// The directory hash setup last installed lives beside the grants table, so a post.js change without a version bump reinstalls.
await ensureEventsPlugin({ api, step, pluginDir: join(repo, "services/paperclip-events"), stateFile: join(configDir, "grants", "paperclip-events-installed.json") }).catch((e) => fail(e.message));
lap("plugins");
// ops-mcp acts in Paperclip as the agent with the kernel.ops-key role (compile allows at most one: scripts/modules.ts).
const opsAgents = Object.keys(cfg.agents ?? {}).filter((k) => !cfg.agents[k].member_of && cfg.agents[k].roles?.includes("kernel.ops-key"));
const opsAgent = opsAgents.length ? agents[opsAgents[0]!] : undefined;
const keyChanged = opsAgent ? await ensureOpsKey(opsAgent) : false;
if (isWork) await ensureAgentKeys({ api, agents, secretsDir, baseUrl, step });
if (isWork) await ensureLaneConfig(agents, chatTasks); // the fast chat lane serves the work company only (phase 1)
const cfgChanged = isWork ? updateSystemYaml(company.id) : false;
if (opsAgent && (keyChanged || cfgChanged)) await restartOpsMcp(); // ops-mcp exists only with the meetings module
writeCatalog();
lap("keys");
await ensureRoutines(company.id, agents); // writes each routine's key into the grants table before its triggers
await retireUnconfigured({ api, companyId: company.id, cfg, grants: logGrants(), step });
lap("routines");

console.log("\nPaperclip is configured.");
console.log(`setup timing: ${laps.join(", ")}`);
if (readSecret("modules/google/google_oauth.json") === "{}" || !readSecret("modules/google/google_oauth.json")) {
  console.log("Google Calendar/Drive is not connected yet: see README.md › Google.");
}
