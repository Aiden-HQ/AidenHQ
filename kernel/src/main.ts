#!/usr/bin/env node
// The kernel host service, systemd user unit aidenhq-kernel (ops/units/aidenhq-kernel.service).
// - The model gateway (gateway/lib.ts; CI credentials gateway/ci.ts): the only holder of the model key (read from the vault at
//   each call), on host loopback and the backplane's gateway address (8201), and with CI on, on the CI runners' bridge. Fails
//   closed: if it is down, no model call is made.
// - The backplane listener (10.231.0.1:3130, backplane.ts): the tool proxy in front of every connection, caller identity
//   and assertions, the control plane as the calling agent, and the records of every write (writes.ts, kernel.db).
// - Jobs (jobs.ts, sandbox.ts): engine runs in the sandbox, detached, so a restart (KillMode=process) leaves them running;
//   this process adopts them at start and stops following them (offsets saved) on SIGTERM, SIGINT or SIGUSR2. Check jobs'
//   box runs (checkjobs.ts) are detached the same way: a drain hands them on and the next kernel follows them to their end.
// - A restart drains (SIGUSR2, sent by ops/run-draining.sh, the unit's main process, which exits at once so the next kernel starts):
//   this kernel stops its jobs' watchers, timers and listeners at once (the next one binds them as it starts: a gap of its
//   start-up, which callers retry), lets the model calls in flight finish (at most DRAIN_MS) and exits.
// - The admin listener (127.0.0.1:3120, admin.ts): admins' sign-in (accounts.ts, data/kernel/auth/); its old approval addresses redirect to the board.
// - The sign-in listener (127.0.0.1:3129, signin.ts): the gate's half of shared apps' sign-in (Better Auth's steps, handoffs,
//   app access). The kernel is the only process that opens the accounts file (lean 3g).
import { execFile, spawn, execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import http from "node:http";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { configDir, dataDir, env, repo, secret } from "./env.ts";
import { createGateway, watched } from "./gateway/lib.ts";
import { loadAdapters, loadSignins } from "./gateway/providers.ts";
import { convert as convertGithubApp, removeApp as removeGithubApp, saveApp as saveGithubApp, type MadeApp } from "./github-app.ts";
import { createAdmin, type SetupField } from "./admin.ts";
import { createOidc } from "./oidc.ts";
import { createAuthApi, OPERATOR_KEY } from "./auth-api.ts";
import { createModuleValidate } from "./module-validate.ts";
import { createModelStep } from "./model-step.ts";
import { createProviderSwitch, swapsFor } from "./provider-switch.ts";
import { wakeParked } from "./parked.ts";
import { createOps, composeRuntime, offboardedAllows } from "./ops.ts";
import { metricsHandler, opsEvent, opsFromFact, type MetricsSource } from "./ops-events.ts";
import { composeRecreate, createModuleSecrets, secretFits, vaultStore, vaultWriter } from "./module-secrets.ts";
import { doorSource, readGate } from "./accounts.ts";
import type { Manifest } from "../../modules/apps-platform/src/app-access.ts";
import { createSignin } from "./signin.ts";
import { createAsserter, loadKey } from "./assert.ts";
import { createAnswers } from "./answers.ts";
import { createAppPrincipal, createAppsListener, type AppGrant } from "./app-principal.ts";
import { chiefOfStaff, createBackplane, STOPPED_NOTE, type ConnectionsApi } from "./backplane.ts";
import { createSecurityPrs } from "./security-prs.ts";
import { createProjects } from "./projects.ts";
import { createOutcomes, createPluginPost, delegateIds, lanePoster } from "./outcomes.ts";
import { createOnce } from "./once.ts";
import { createBrake } from "./brake.ts";
import { createNotify } from "./notify.ts";
import { createReplyRelay } from "./relay.ts";
import { KERNEL_STAGES, type Stage } from "./flow-stages.ts";
import { journeysOf } from "./journeys.ts";
import { createChannels, type ModulesFile } from "./channels.ts";
import { dayStart, ownerDay, zone } from "../sdk/src/owner-day.ts";
import { createLane } from "./lane.ts";
import { createLatency } from "./latency.ts";
import { checksFile, createChecks } from "./checks.ts";
import { createAsCaller, createBoardCp, createCp } from "./cp.ts";
import { createIdentity, type Connection, type Grant, type Jobcap } from "./identity.ts";
import { createAdvisories } from "./advisories.ts";
import { createFreeze, freezeMarker } from "./freeze.ts";
import { hostFetch } from "../../scripts/compiler/sources.ts";
import { convertFeedback } from "../../scripts/compiler/apps-move.ts";
import { createResolver } from "./net.ts";
import { createAppRepo } from "./app-repo.ts";
import { CODEHOST, CODEHOSTS, covers, createCodehost, hostOf, localFacts, type OpsGrant } from "./codehost.ts";
import { createConnectionHealth, createHealthProbe } from "./health.ts";
import { createProxy } from "./proxy.ts";
import { SETTINGS, UPDATER, openRecords } from "./records.ts";
import { renameKinds, type Catalog } from "./kind-rename.ts";
import { createRetention } from "./retention.ts";
import { backfillLocal, openFacts } from "./facts.ts";
import { createDeploys, fleetHistory } from "./generations.ts";
import { createFlow } from "./flow.ts";
import { createTaskStateRead } from "./task-state-read.ts";
import { createIdle } from "./idle.ts";
import { createConnectionState, type ConnectionState } from "./connection-state.ts";
import { createRoutineNeeds, type RoutineNeeds } from "./routine-needs.ts";
import { CHIEF, CONVERSING_MS, SETTLER, createEscalate, ownerWroteAt } from "./escalate.ts";
import { requestedParentOf } from "../sdk/src/requested-parent.ts";
import { pidAlive, recordKernel } from "./previous.ts";
import { createReviews, type ReviewerSlot } from "./reviews.ts";
import { createReviewLoop } from "./review-loop.ts";
import { createNotices, type NoticeOpts } from "./notices.ts";
import { mintToken } from "./gateway/token.ts";
import { createWrites, publicOwnerTerms, type Kind } from "./writes.ts";
import { createTaskIdentifier } from "./task-identifier.ts";
import type { Executor } from "../sdk/src/executor.ts";
import { createApply, hostApply } from "./apply.ts";
import { applyLockHeld, applySides, checkoutMain, checkoutTree, compilerStamp, createSettingsChanges } from "./settings-change.ts";
import { loadInputs } from "../../scripts/compiler/inputs.ts";
import { ensureEventsPlugin } from "../../scripts/paperclip-events.ts";
import { createCompileCheck } from "./compile-check.ts";
import { appBuildOf, appService, dockerRun, ensureContextImage, ensureUploadedImage } from "./local-images.ts";
import { noBox, remoteBuilder } from "./kube/cloudbuild.ts";
import { linksStayInside, untarCapped } from "./kube/files.ts";
import { BUILDER_IMAGE, HOSTED_BUILDER } from "../../services/computer/builder.ts";
import { createSharing, vaultValues } from "./module-share.ts";
import { createMemory, fillMemory } from "./memory.ts";
import { createEvents, EventsError, routineRun, SWEEP_MS } from "./events.ts";
import { openEventsDb } from "./events-db.ts";
import { createSummon, httpCall } from "./summon.ts";
import { signer } from "./signature.ts";
import { createRouting } from "./routing-tune.ts";
import { createBoardApi, createSigninApi, forward, type SigninDecl } from "./board-api.ts";
import { CONNECTION_CHANGE, CONNECTOR_MODULE, createListedConnections, LISTED_KIND, SWITCH_TOOLS, type ListedConnections } from "./listed-connections.ts";
import { createViews } from "./views.ts";
import { hostPlanner, providerRemovalRefusal } from "./apply-tier.ts";
import type { Verdict } from "./tier.ts";
import { logTasks, scopeOf } from "./task-scope.ts";
import { KERNEL_KINDS, LOCAL_ORG, SUMMON_REPLY } from "./kinds.ts";
import { FLEET_OP, createFleetOps } from "./fleet-ops.ts";
import { JobError, admittedJob, createJobs, dispatchesFrom } from "./jobs.ts";
import { agentJobsLive, createAdmission, wakeInbox } from "./admission.ts";
import { createPool } from "./pool.ts";
import { createBoxes, dockerInspect, handbookFrom, launcherClient, type Boxes } from "./boxes.ts";
import { createMeter, type MeterGateway } from "./meter.ts";
import { checkJobsFrom } from "./checkbox.ts";
import type { Recipes } from "./checkjobs.ts";
import { localSnapshot } from "../../modules/codehost-local/src/snapshot.ts";
import { LOCAL_KINDS, localHost as codehostLocal } from "../../modules/codehost-local/src/host.ts";
import { check as productGate } from "../../modules/platform/src/check.ts";
import { check as instanceDetailsCheck } from "./instance-details-check.ts";
import { ingest } from "../../modules/codehost-local/src/git.ts";
import { localMergePass } from "./localmerge.ts";
import { createJobTools, createModuleTool, type ModuleJobToolsDecl } from "./jobtools.ts";
import { createWakes, wakeNotice } from "./wakes.ts";
import { createDiskSweep, pruneSkillRuntimes } from "./workspaces.ts";
import { createModuleTasks } from "./modtasks.ts";
import { createWork } from "./work.ts";
import { ensureStateDirs, readEngines } from "./sandbox.ts";
import { sandboxConfig } from "./sandbox-config.ts";
import { createCertWatch } from "./front-door.ts";
import { createUpdates, filingRefused, runCheck, runMain, runVerify, updateTask } from "./updates.ts";
import { BOX_EXEC_WRAP, CLAUDE_BOX } from "../../services/computer/lib.ts";
import { TYPED, jsonApi as asApi, limitIssueLists, markCode, shareReads } from "./cplimit.ts";
import { createHosted, hostedRuntime } from "./kube/hosted.ts";
import { kubeRun, kubeRunSync } from "./kube/exec.ts";
import { dnsResolver, kubeApply, ready as hostedReady } from "./kube/apply.ts";
import { boxListener } from "./kube/box.ts";
import { httpError, sendJson } from "./http.ts";

const log = (msg: string, fields: Record<string, unknown> = {}) => console.log(new Date().toISOString(), msg, JSON.stringify(fields));
const errText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);

const controlUrl = env("PAPERCLIP_URL", "http://127.0.0.1:3100");
const launcherUrl = env("AIDENHQ_LAUNCHER_URL", "http://10.231.0.1:8199"); // the computer launcher: jobs' and checks' boxes
const grantsFile = path.join(configDir, "grants", "grants.json");
const grantsTable = watched(grantsFile, (j) => j as { agents?: Record<string, Grant> } & Record<string, unknown>, {});
const compiledConnections = watched(path.join(configDir, "kernel", "connections.json"), (j) => j as Record<string, Connection>, {});
// Every connection: compile's, and the owner's from the form (listed-connections.ts), one map for the proxy, identity and writes.
let listed: ListedConnections | undefined;
/** The owner's board connections and their on tools: what a module's `name?` may name (settings-change.ts wrongRefs). */
const listedTools = () => Object.fromEntries((listed?.list().connections ?? []).filter((c) => c.origin === "form").map((c) => [c.name, c.tools.filter((t) => t.on).map((t) => t.name)]));
let merged: { a: unknown; b: unknown; out: Record<string, Connection> } | undefined;
const connections = (): Record<string, Connection> => {
  const a = compiledConnections(), b = listed?.asConnections() ?? {};
  if (merged?.a !== a || merged.b !== b) merged = { a, b, out: { ...b, ...a } };
  return merged.out;
};
// The control plane with the owner key (paperclip_board_key: only the kernel holds it; the board reaches it through cp.ts createBoardCp): a record's task.
// One owner-key caller to the control plane, kept under its issue-list cap (cplimit.ts).
// Every comment it writes is marked as code's unless it carries the owner's typed words (cplimit.ts markCode), and identical
// reads share one request (static ones a few seconds), each read under the answer cap (cplimit.ts shareReads).
const ownerFetch = markCode(shareReads(limitIssueLists(fetch)));
const cpApi = (p: string, init: RequestInit = {}, typed = false) => ownerFetch(new URL(p, controlUrl), { ...init, headers: { authorization: `Bearer ${secret("paperclip_board_key")}`, "content-type": "application/json", ...(typed ? { [TYPED]: "owner" } : {}) }, signal: init.signal ?? AbortSignal.timeout(15_000) });
// Modules with kernel roles, a privileged entry, a token of their own or a channel (compile).
const modulesFile = watched(path.join(configDir, "kernel", "modules.json"), (j) => j as ModulesFile & { snapshot?: string; reviewer?: ReviewerSlot; setup?: SetupField[]; services?: Record<string, string[]>; mounts?: Record<string, string[]>; check_jobs?: Recipes }, {});
const whoami = createIdentity({
  grants: () => grantsTable().agents ?? {}, connections, modules: () => modulesFile().modules ?? {},
  jobcaps: watched(path.join(configDir, "jobcaps.json"), (j) => j as Record<string, Jobcap>, {}), // the reads a job's jobcaps add to its tools (compile)
  secret,
  job: (id) => admittedJob(records.db, id), // a kernel job's token: its row's frozen authority (admission.ts)
});
const asserter = createAsserter(loadKey(path.join(dataDir, "kernel", "caller-key.pem")));
const resolver = hostedRuntime(env) ? dnsResolver : createResolver({ project: env("COMPOSE_PROJECT_NAME", "aidenhq") });
// A record's task: still open, and the notices on it (written with the board key, as the board's approval notices are).
const issueOf = async (task: string) => { const r = await cpApi(`/api/issues/${encodeURIComponent(task)}`); return r.ok ? ((await r.json()) as { id: string; identifier?: string; status?: string; assigneeAgentId?: string | null; createdByAgentId?: string | null; parentId?: string | null }) : undefined; };
const cpJson = async (p: string) => { const r = await cpApi(p); if (!r.ok) throw Object.assign(new Error(`control plane GET ${p} → ${r.status}`), { status: r.status }); return r.json(); };
// The cutover freeze (freeze.ts, ops/aidenhq-freeze): with no marker every gate below passes.
const freeze = createFreeze(freezeMarker(dataDir));
const records = openRecords(path.join(dataDir, "kernel", "kernel.db"), undefined, freeze.frozen);
// Agents' memory (memory.ts): one document per agent, filled into a job's handbook when it starts.
const memory = createMemory({ dir: path.join(dataDir, "kernel", "memory"), timezone: () => modulesFile().owner?.timezone });
// The event log (events.ts): every source's events in data/kernel/events.db, owned by a worker (events-db.ts); code services and
// routines read it through one selector. A dead worker means no events can be taken or served: the kernel stops loudly.
const eventsStore = openEventsDb({ file: path.join(dataDir, "kernel", "events.db"), log, onDead: (why) => { log("events: the log's worker died; exiting", { why }); process.exit(1); } });
/** A task's status, definitively: undefined when it is gone (404); a read that failed throws, so it counts for nothing. */
const issueStatus = async (task: string) => {
  const r = await cpApi(`/api/issues/${encodeURIComponent(task)}`);
  if (r.status === 404) return undefined;
  if (!r.ok) throw new Error(`control plane GET issue → ${r.status}`);
  return { status: String(((await r.json()) as { status?: string }).status ?? "") };
};
const startRoutine = routineRun(async (p, body) => { const r = await cpApi(p, { method: "POST", body: JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => ({})) }; });
// Frozen (freeze.ts): no routine run starts; a 503 keeps the caller's range or connect hook for its retry once the freeze is lifted.
const runRoutine: typeof startRoutine = (id, key) => (freeze.frozen() ? Promise.resolve({ status: 503 }) : startRoutine(id, key));
const events = createEvents({
  store: eventsStore, db: records.db, grants: grantsTable as never, connections: connections as never, log, issue: issueStatus,
  subscriptions: () => Object.fromEntries(Object.entries(modulesFile().modules ?? {}).flatMap(([m, d]) => (d.subscribes ? [[m, d.subscribes]] : []))),
  run: runRoutine,
  // A run still live past the range's grace is stopped by the machinery before its range is released (empty `by`: dispatch retries
  // the interrupted work later, as after a provider switch). An ended job `stopRunning` can't reach is settled here instead, so a
  // dispatcher still retrying the job's outcome post finds it acknowledged and never posts or retries into the released range.
  stop: (job) => void jobs.stopRunning({ job }, ""),
  settle: (job) => void jobs.settle(job),
  // The summon path (summon.ts, below): claims an owner's summons and its conversation's follow-ups before any routine sees them.
  summon: { attests: (m, c) => summon.attests(m, c), claim: (ev, t) => summon.claim(ev, t), claimed: () => setImmediate(pumpSummons) },
  routine: async (id) => {
    const r = await cpApi(`/api/routines/${encodeURIComponent(id)}`);
    if (r.status === 404) return undefined;
    if (!r.ok) throw new Error(`control plane GET routine → ${r.status}`);
    const j = (await r.json()) as { status?: string; assigneeAgentId?: string | null };
    return { status: String(j.status ?? ""), assignee: String(j.assigneeAgentId ?? "") };
  },
});
// The log takes and serves events at once: activation moves any legacy router's tables aside (events.ts) and stays off, with the
// reason on every 503, only when they could not be moved; only wakes and sweeps wait for the previous kernel to exit (below).
const eventsOn = (async function start(): Promise<boolean> {
  try { return await events.activate(); } catch (e) { log("events start failed; tried again", { err: errText(e) }); await new Promise((r) => setTimeout(r, 10_000)); return start(); }
})();
eventsStore.onAppend(() => { if (previousGone() && !freeze.frozen()) events.appended(); });
// Flow's fact log (facts.ts) on the same file, so a kernel change and its fact commit together.
const facts = openFacts(records.db);
// A job's start and end are also ops events (ops-events.ts: allowlisted fields only).
{ const record = facts.record.bind(facts); facts.record = (f) => { const fresh = record(f); if (fresh) opsFromFact(f); return fresh; }; }
// Flow's stages: the kernel's plus every module's declared ones (module.yaml `stages:`), read from the watched modules file.
const stages = (): Stage[] => [...KERNEL_STAGES, ...Object.entries(modulesFile().modules ?? {}).flatMap(([module, m]) => (m.stages ?? []).map((s) => ({ ...s, module })))];
const journeys = () => journeysOf(modulesFile().modules ?? {});
// Flow's views (GET /v1/flow) read the log on their own read-only connection: a long read never blocks the approval path.
// DORA's incidents: the Fleet Steward detector's tasks for something newly tripped (fleet-steward main.ts fileCheck, fleet-incident:<at>).
const flow = createFlow({ file: path.join(dataDir, "kernel", "kernel.db"), stages, journeys, incident: (f) => f.data.origin === "module:fleet-steward" && String(f.data.source_marker ?? "").startsWith("fleet-incident:") });
// Each task's one state (GET /v1/tasks/state), computed from its facts on its own read-only connection too.
const paperclipAgent = async (id: string) => {
  const r = await ownerApi("GET", `/api/agents/${encodeURIComponent(id)}`);
  if (r.status >= 400 && r.status < 500) return undefined; // Paperclip answers an unknown id with 422
  if (r.status !== 200) throw new Error(`agent → ${r.status}`);
  const a = r.json as { name?: string; status?: string };
  return { name: a.name ?? id, terminated: a.status === "terminated" };
};
// Whether an enabled job dispatcher runs an agent (compile: one module with kernel.jobs dispatches every agent): a held task
// with none reads `unpolled`, never `orphaned`. The compiled list, not a dispatcher's claim, so a kernel restart doesn't make
// every idle task look unpolled for the minute before dispatch joins. A holder is an agent key (task-state's
// `task.assignee_changed.to`); a key no grant maps is left as before (the read names a terminated holder).
const dispatched = dispatchesFrom(() => (modulesFile().modules ?? {}) as never, () => grantsTable().agents ?? {});
const polledKey = (holder: string) => {
  const agents = grantsTable().agents ?? {};
  const id = Object.keys(agents).find((a) => agents[a]?.key === holder);
  if (!id) return true;
  return Object.keys(modulesFile().modules ?? {}).some((m) => dispatched(m, id));
};
const taskStates = createTaskStateRead({ file: path.join(dataDir, "kernel", "kernel.db"), stages, agent: paperclipAgent, polled: polledKey });
// A write's notices on its task (notices.ts): durable, sent every few seconds and as soon as one is queued.
const notices = createNotices({ db: records.db, api: (m, p, b) => ownerApi(m, p, b), alert: (text) => notify.queue({ kind: "alert", text }), log });
const sendNotices = freeze.gate(() => void notices.send().catch((e) => log("task notices failed", { err: errText(e) })));
const onTask = {
  // A task gone (404) is closed; any other failed read throws with its status, so a blip never reads as "closed".
  open: async (task: string) => {
    const r = await cpApi(`/api/issues/${encodeURIComponent(task)}`);
    if (r.status === 404) return false;
    if (!r.ok) throw Object.assign(new Error(`control plane GET task ${task} → ${r.status}`), { status: r.status });
    return !["done", "cancelled"].includes(String(((await r.json()) as { status?: string }).status));
  },
  // A task a conn.tool call names: read whole, and why its agent may write there (the same rule cp.ts applies to a write).
  scope: async (task: string, agent: string) => {
    const i = await issueOf(task);
    if (!i) return undefined;
    return { id: i.id, identifier: i.identifier, scope: await scopeOf(i, agent, issueOf, logTasks(grantsTable() as never)) };
  },
  // Queued in kernel.db and sent from there (notices.ts): the notice is what wakes the agent waiting on the write.
  notify: async (task: string, body: string, o?: NoticeOpts) => { notices.queue(task, body, o); setImmediate(sendNotices); },
};
// The modules' kinds (compile) and the kernel's own and the runner's (kinds.ts).
// The module catalog (compile): which modules are enabled, and which each replaces.
const catalog = watched(path.join(configDir, "modules.json"), (j) => (Array.isArray(j) ? j : []) as Catalog, []);
const moduleKinds = watched(path.join(configDir, "kernel", "writes.json"), (j) => j as Record<string, Kind>, {});
// codehost-local's kinds while it is enabled: it has no service, so the kernel runs its executor (localCode below).
const registry = (): Record<string, Kind> => ({ ...moduleKinds(), ...(localHost() ? LOCAL_KINDS : {}), ...KERNEL_KINDS });
let replay: (r: never) => Promise<{ ok: boolean; text: string }> = async () => ({ ok: false, text: "the proxy isn't up" });
// The product and instance repositories (owner/name), as setup recorded them in .env.
// The fleet org (setting github_fleet_org, compiled into the modules file as repos.fleet_org), read on each call: the one
// GitHub org @agents grants and a bare create_repo resolve to. Unset: none (@agents names only `local`, when it is on).
const fleetOrg = () => modulesFile().repos?.fleet_org || undefined;
// With codehost-local enabled (the compiled catalog), its org `local` is an agents org too.
const localHost = () => catalog().some((m) => m.name === "codehost-local" && m.enabled === true);
// A module that replaced another carries its finished records along: they move to its kinds (kind-rename.ts).
renameKinds(records.db, catalog(), registry());
const baseRepos = { product: env("AIDENHQ_PRODUCT_REPO") || undefined, instance: env("AIDENHQ_INSTANCE_REPO") || undefined };
// The compiler closure this process imports, by content, as the apply hashes it (ops/apply-config-work.sh kernelInputs). An apply
// detaches the checkout at its start, before the kernel restarts: a settings compile compares this with the live closure, and while
// they differ answers a retryable "an apply is running" instead of compiling the new pin's manifests with the old compiler
// (settings-change.ts compileTree). Content, not HEAD, so a pin move that leaves the compiler identical (a README, a manifest) does
// not lock settings out when the apply skips the restart.
const compilerStart = compilerStamp(repo);
// An apply runs or waits: the host's apply lock is taken (a non-blocking flock fails), or an apply unit is queued
// (ops/aidenhq-apply's transient units, before they reach the lock). The settings guard reads the same lock before every compile.
const lockHeld = applyLockHeld(env("AIDENHQ_DIR", repo));
// The fast half (the lock only), which the settings paths can ask synchronously; the full probe below also sees a queued unit.
const applyLockStart = () => lockHeld?.() === true;
const applyProbe = async () => {
  if (applyLockStart()) return true;
  const any = (args: string[]) => new Promise<boolean>((ok) => execFile("systemctl", ["--user", ...args, "--no-legend", "aidenhq-apply-*"], (err, out) => ok(Boolean(err) || String(out).trim() !== "")));
  // A unit starting or running, or a start job still pending for one.
  return (await any(["list-units", "--type=service", "--state=activating,active"])) || (await any(["list-jobs"]));
};
const repos = () => ({ ...baseRepos, agentsOrg: fleetOrg(), agentsOrgs: [fleetOrg(), ...(localHost() ? [LOCAL_ORG] : [])].filter((o): o is string => Boolean(o)) });
/** Every code-host org the instance reaches (codehostRepos' list, by org): a connection need naming any other org is stale. */
function codehostOrgs(): string[] {
  const r = codehostRepos();
  const owner = (slug?: string) => slug?.split("/")[0];
  return [...(r.orgs ?? []), ...(r.agentsOrgs ?? []), ...[r.product, r.instance, ...(r.listed ?? [])].map(owner)].filter((o): o is string => Boolean(o));
}
log(baseRepos.product && baseRepos.instance ? "repositories" : "AIDENHQ_PRODUCT_REPO or AIDENHQ_INSTANCE_REPO isn't set", repos());
// The bound reviewer module (reviewer@1): its model calls go through this gateway on a reviewer token minted per review.
const reviews = createReviews({ slot: () => modulesFile().reviewer, secret, resolver, log, modelToken: (component) => mintToken(secret("gateway_job_secret"), { kind: "reviewer", component, ttlMs: 3600_000 }) });
// kernel.apply's executor (apply.ts): the code host lands the commit, a transient unit runs the apply; a restart resumes it.
const instanceDir = env("AIDENHQ_INSTANCE_DIR", path.join(process.env.HOME ?? "", "aidenhq-instance"));
// The module providing a model provider (config/providers.json): read at a settings write and again at an apply, so a provider
// switched between them still can't leave the gateway without an adapter (settings-change.ts, apply.ts providerRemovalRefusal).
const providerModuleOf = (id: string): string | undefined => {
  if (!id) return undefined;
  try { return (JSON.parse(readFileSync(path.join(configDir, "providers.json"), "utf8")) as Record<string, { module?: string }>)[id]?.module; } catch { return undefined; }
};
const hostApplyBase = hostApply({ repo, instanceDir, stateDir: env("AIDENHQ_STATE_DIR", path.join(process.env.HOME ?? "", ".local/state/aidenhq")), resolver, codehost: () => { const e = moduleKinds()["github.push"]?.executor; return e && { url: e.url, key: secret(e.auth_secret) }; },
  // codehost-local's instance repo: the bare repo setup made on this host (AIDENHQ_INSTANCE_REMOTE).
  local: () => (localHost() && repos().instance?.toLowerCase().startsWith(`${LOCAL_ORG}/`) ? { bare: localCode.bare(repos().instance!), repo: repos().instance!, ingest: (s) => ingest(tasksDir, localScratch, localCode.bare(s.repo), s.workspace, s) } : undefined) });
// Hosted: an apply is scripts/hosted-apply.ts in this pod (kube/apply.ts); the code host and generations are the host's own.
const hostedApply = hostedRuntime(env) ? kubeApply({ base: hostApplyBase, stateDir: env("AIDENHQ_STATE_DIR", path.join(process.env.HOME ?? "", ".local/state/aidenhq")), dataDir }) : undefined;
const applyHost = hostedApply ?? hostApplyBase;
const applies = createApply({ db: records.db, log, providerRefusal: (headText, baseText) => providerRemovalRefusal(headText, baseText, gw.provider().provider, providerModuleOf(gw.provider().provider)), ...applyHost });
// Its planner (apply-tier.ts): the same code host read and the product checkout.
const applyPlanner = hostPlanner({ repo, productRepo: baseRepos.product, instanceRepo: () => repos().instance, read: applyHost.codehost.read, verifyRelease: runVerify(repo), notes: (sha, requester, task) => routing.notes(sha, requester, task), generations: applyHost.generations, sides: applySides({ product: repo, fetch: () => checkoutMain(instanceDir)([]), tree: checkoutTree(instanceDir), listed: () => listedTools(), startStamp: compilerStart, applying: applyLockStart }),
  // Every product pin move compiles the instance with the target's own compiler before it is filed (compileCheck, below).
  // The instance checkout is fetched first: the commit's base is on the instance's main, which this checkout may not have yet.
  preflight: async (o) => (await checkoutMain(instanceDir)([]), compileCheck(o)),
  // The settings only the owner grants: an agent's change to one goes to the owner's card.
  ownerSettings: () => catalog().flatMap((m) => Object.entries((m as { settings?: Record<string, { writers?: unknown }> }).settings ?? {}).filter(([, d]) => [d?.writers].flat().includes("owner")).map(([k]) => k)) });
// The modules' checks (config/kernel/checks.json): the task.rubric ones (module-filed rubrics) and the write.filed ones every filing runs.
const checksRegistry = checksFile(path.join(configDir, "kernel", "checks.json"));
// Security work opens branches and PRs only where the Maintainer entry sets security_prs, or unlisted in the fleet's own orgs (security-prs.ts).
const securityPrs = createSecurityPrs({
  issue: async (id) => { const r = await cpApi(`/api/issues/${encodeURIComponent(id)}`); if (r.status === 404) return undefined; if (!r.ok) throw new Error(`control plane GET issue → ${r.status}`); return r.json() as never; },
  agents: () => grantsTable().agents ?? {}, listed: () => modulesFile().repos?.security_prs ?? {}, agentsOrgs: () => repos().agentsOrgs ?? [],
}).refusal;
const appGrants = () => (grantsTable().apps ?? {}) as Record<string, AppGrant>;
const writes = createWrites({
  records, registry, connections, secret, resolver, reviews, onTask, log, replay: (r) => replay(r as never), repos, securityPrs,
  appCalls: (a) => (Object.hasOwn(appGrants(), a) ? appGrants()[a]?.calls : undefined),
  sign: signer(modulesFile),
  // The connector's public-issue scrub literals (compile's owner_terms, also github-mcp's GITHUB_OWNER_TERMS): a product
  // issue's own text is rewritten with them before the kernel's instance-details refusal (writes.ts fileTool).
  ownerTerms: () => publicOwnerTerms(modulesFile().owner_terms ?? "", repos().product ?? ""),
  // A write a module or the kernel files on a named task records that task's identifier (there is no job row to take it
  // from): the control plane's own read of the task (task-identifier.ts). None when the task answers without one; a failed
  // read refuses the filing (503, retryable) rather than store an identifier-less record the merge queue could never land.
  taskIdentifier: createTaskIdentifier((method, path) => ownerApi(method, path)),
  // A record filed for the AI reviewer is reviewed at once (the review loop, created below; filings start after it exists).
  reviewNow: () => void reviewLoop.sweep(),
  // A Tier 0 write's task, from the kernel's issue mirror (no Paperclip read): done or cancelled, it doesn't run.
  closed: (task) => ["done", "cancelled"].includes(String(taskStates.status(task) ?? "")),
  // The write.filed checks' code, run in process: the platform check (a hard gate, gates.ts) on the code hosts' git writes.
  checks: checksRegistry, filedChecks: { "platform.product-gate": productGate, "code-review.instance-details": instanceDetailsCheck },
  autonomy: () => (["off", "tier0", "full"].includes(grantsTable().autonomy as string) ? grantsTable().autonomy : "off") as never,
  // kernel.fleet_op (fleet-ops.ts): its planner and executor are bound once fleetOps exists below (called only after start).
  native: { [LISTED_KIND]: (r) => listed!.execute(r), [SWITCH_TOOLS]: (r) => listed!.executeSwitch(r), "kernel.apply": applies.execute, [FLEET_OP]: (r) => fleetOps.execute(r), [SUMMON_REPLY]: (r) => summon.execute(r) },
  peek: { "kernel.apply": applies.peek },
  planners: { [LISTED_KIND]: async (b) => ({ args: b.args, card: listed!.card(b.args as never) }), [SWITCH_TOOLS]: async (b) => settingsChange.switchPlan!(b.args), "kernel.apply": applyPlanner, [FLEET_OP]: (b) => fleetOps.plan(b), [SUMMON_REPLY]: (b) => summon.plan(b) },
  executors: (): Record<string, Executor> => (localHost() ? { "codehost-local": localCode.executor } : {}),
  // A reply carries on idempotently (the record id is the source's key): one claimed when the kernel stopped is posted once.
  resume: ["kernel.apply", SUMMON_REPLY],
});
// Connect on first use (connection-state.ts): built below once notify, wakes and idle are; the proxy reads it late-bound.
let connectionState: ConnectionState | undefined;
// Apps as callers (app-principal.ts): their `calls:`, owner and app task from the grants table, read on every call.
const appPrincipal = createAppPrincipal({ db: records.db, apps: appGrants });
const proxy = createProxy({ whoami, grants: () => grantsTable().agents ?? {}, appTasks: appGrants, appCalls: (a) => (Object.hasOwn(appGrants(), a) ? appGrants()[a]?.calls : undefined), connections, asserter, resolver, secret, writes, needs: () => connectionState, log,
  notice: (text, key) => notify.queue({ kind: "alert", text, dedupe_key: key }),
  live: (agent, c) => listed?.live(agent, c), served: (c) => (listed?.isServed(c, connections()[c]) ? { tools: listed.schemas(c) ?? [] } : undefined),
  shadows: (c) => Boolean(listed?.def(c) && compiledConnections()[c]) });
replay = proxy.replay as never;
const healthProbe = createHealthProbe({ grants: () => grantsTable().agents ?? {}, connections, kindOf: writes.kindOf, callAs: proxy.callAs, log });
// JSON both ways: the control plane as the owner (only the kernel holds the board key), and the board's internal listener with
// the kernel's key (gateway_board_key).
const ownerApi = asApi(cpApi);
// Projects (projects.ts): repos map into products; a PR's repo fills in its task's project, agents tag one by name.
const projects = createProjects({ db: records.db, owner: ownerApi, products: () => (grantsTable().projects ?? {}) as Record<string, string[]>, log });
const boardApi = asApi((p, init) => fetch(new URL(p, env("BOARD_INTERNAL_URL", "http://127.0.0.1:3122")), { ...init, headers: { authorization: `Bearer ${secret("board_internal_token")}`, "x-gateway-key": secret("gateway_board_key"), "content-type": "application/json" }, signal: AbortSignal.timeout(20_000) }));
// The one durable once-only write (once.ts): channels, outcomes, cp and lane all write through it. Built here, first, because the
// channel routes retry what they couldn't confirm through the same path.
const onceOnly = createOnce(records.db);
const channels = createChannels({ db: records.db, records, writes, once: onceOnly, board: boardApi, owner: ownerApi, ownerTyped: asApi((p, init) => cpApi(p, init, true)), modules: modulesFile, facts, log, stopJobs: async (task, by) => { const stopped = jobs.stopRunning({ task }, by); for (const j of stopped) await outcomes.post(j, { kind: "notice", body: STOPPED_NOTE }).catch((e: Error) => log("stop note failed", { job: j.id, err: e.message })); return stopped.length; } });
// The owner's messages: the kernel's own (alerts, the approvals digest) and the board's and the runner's, queued for
// owner-channel's notify (notify.ts).
// What the kernel has for the owner at take time: each card newly waiting for them (routed once, like any decision) and the approvals digest.
// The approvals digest is its own once-a-day report (21:00 owner-local): kind `report` so the owner channel delivers it at once,
// never folding it into the routine morning digest.
const notify = createNotify({ db: records.db, modules: modulesFile, secret, resolver, log, pending: channels.pending, extra: () => [...channels.notices((id) => `${boardOrigins[0] ?? ""}/#/approvals/${id}`), ...[channels.digest()].filter((t): t is string => t !== null).map((text) => ({ kind: "report" as const, text }))] });
// Frozen (freeze.ts): the owner channel takes and sends nothing (503: its router keeps the messages and asks again); acks still settle.
{ const take = notify.take.bind(notify), send = notify.send.bind(notify);
  const refuse = () => { if (freeze.frozen()) throw httpError(503, "draining", "the kernel is frozen for a cutover; owner messages wait until it is lifted"); };
  notify.take = (roles) => (refuse(), take(roles));
  notify.send = async (roles, b) => (refuse(), send(roles, b)); }
// alert: something is wrong now (a page); done: a plain notice, never muted.
const toOwner = (kind: "alert" | "done" | "owner") => (text: string) => notify.queue({ kind, text });
// A judgement a task can't make for itself (a parked target, an agent's wait on its delegator or the owner) reaches whoever
// can make it, once (escalate.ts).
// A task as the control plane has it now (undefined when gone; throws when it can't be read now): escalate and connection state.
const escalateIssue = async (id: string) => {
  const r = await cpApi(`/api/issues/${encodeURIComponent(id)}`);
  if (r.status === 404) return undefined;
  if (!r.ok) throw Object.assign(new Error(`control plane GET task ${id} → ${r.status}`), { status: r.status });
  return (await r.json()) as never;
};
const escalate = createEscalate({
  db: records.db, log, reachable: (id) => wakes.polls(id),
  // The newest delegator wait's question and draft (facts.forTask): a re-ask of a settled question keeps its filing.
  // Only in the current open stretch: an ask from before a reopen (a status leaving done or cancelled) is a new episode's.
  lastAsk: (task) => {
    const all = facts.forTask(task);
    const f = all.filter((x) => x.type === "work.waiting" && x.subject === `wait:${task}` && x.data.reason === "delegator_wait").at(-1);
    if (!f || all.some((x) => x.type === "task.status_changed" && ["done", "cancelled"].includes(String(x.data.from)) && !["done", "cancelled"].includes(String(x.data.to)) && Date.parse(x.at) > Date.parse(f.at))) return undefined;
    return { at: f.at, ...(typeof f.data.question === "string" ? { question: f.data.question } : {}), ...(typeof f.data.detail === "string" ? { detail: f.data.detail } : {}) };
  },
  issue: escalateIssue,
  state: (id) => taskStates.read({ ids: [id] }).tasks[0],
  // The owner channel's attention reads the agent's key and roles (the grants table), as it does for the agent's own notify.
  asker: async (id) => {
    const g = grantsTable().agents?.[id] as { key?: string; roles?: string[] } | undefined;
    return { name: String(((await cpJson(`/api/agents/${encodeURIComponent(id)}`)) as { name?: string }).name ?? ""), key: String(g?.key ?? id), roles: g?.roles ?? [] };
  },
  notice: (task, body) => { notices.queue(task, body); setImmediate(sendNotices); },
  owner: (n) => notify.queue(n),
  // The Fleet Steward settles every judgement that isn't the owner's conversation (the chief of staff the Steward's own): one
  // kernel-filed task per ask, by role.
  settle: (b) => moduleTasks.file("kernel", { ...b, role: SETTLER }),
  settleAgent: () => Object.entries(grantsTable().agents ?? {}).find(([, g]) => (g.roles ?? []).includes(SETTLER))?.[0],
  chief: (b) => moduleTasks.file("kernel", { ...b, role: CHIEF }),
  chiefAgent: () => chiefOfStaff(grantsTable().agents),
  conversing: async (id) => {
    const t = encodeURIComponent(id);
    const [i, c] = await Promise.all([cpJson(`/api/issues/${t}`), cpJson(`/api/issues/${t}/comments?order=desc&limit=50`)]);
    const at = ownerWroteAt(i as never, Array.isArray(c) ? c : []);
    return at !== undefined && Date.now() - at < CONVERSING_MS;
  },
});
// Marketplace advisories (advisories.ts): read at start, then whenever a day has passed or an apply rewrote the catalog.
// A high or critical advisory is a security warning, not routine: it passes at once as an alert, never waiting for the digest.
const advisories = createAdvisories({ db: records.db, repo, catalog: path.join(configDir, "modules.json"), ownerLine: toOwner("alert"), log, ref: env("AIDENHQ_ADVISORY_REF", "main"), fetch: hostFetch(repo) });
// Timers a draining kernel stops (the next one runs its own); a frozen one skips their passes until the freeze is lifted.
const timers: NodeJS.Timeout[] = [];
const every = (fn: () => void, ms: number) => timers.push(setInterval(freeze.gate(fn), ms).unref());
const once = (fn: () => void, ms: number) => timers.push(setTimeout(freeze.gate(fn), ms).unref());
/** `fn` every `ms`; a failed pass is logged as "<what> failed". */
const loop = (what: string, fn: () => Promise<unknown>, ms: number) => every(() => void fn().catch((e) => log(`${what} failed`, { err: errText(e) })), ms);
every(sendNotices, 5_000);
// Facts are kept 400 days.
every(() => { try { facts.prune(); } catch (e) { log("facts prune failed", { error: String((e as Error).message) }); } }, 864e5);
// A drain ends the wake inbox's control-plane reads at once (the poll in flight stops at its next read; the next kernel polls).
// A write (a reopen, an unblock) already sent is never cut mid-flight (it may have landed); none starts once the drain has.
const drainSignal = new AbortController();
// The writes in flight hold the drain open (bounded by DRAIN_MS, as every other in-flight count).
let wakeWrites = 0;
const wakeOwner = asApi(async (p, init) => {
  if ((init.method ?? "GET") === "GET") return cpApi(p, { ...init, signal: AbortSignal.any([AbortSignal.timeout(15_000), drainSignal.signal]) });
  if (drainSignal.signal.aborted) throw new Error("draining: the next kernel takes it");
  wakeWrites++;
  try { return await cpApi(p, init); } finally { wakeWrites--; }
});
// Who owns a row across a restart. A restart drains the old kernel beside this one for at most DRAIN_MS (below): the old one
// starts no job and no write after its drain begins, but finishes the launches and executions it had in flight. So a row this
// process didn't make (a job still `admitted`, a write still `claimed`) is the previous kernel's until that process has exited
// (its pid, recorded in kernel.db, is gone) or DRAIN_MS has passed; only then does this kernel recover it (afterPrevious).
// A running job is followed by one process only: the old one detaches its watchers before this one adopts them.
const DRAIN_MS = 5 * 60_000;
let draining = false;
const started = Date.now();
const previousPids = recordKernel(records.db, process.pid);
const previousGone = () => previousPids.every((pid) => !pidAlive(pid)) || Date.now() - started > DRAIN_MS + 30_000;
/** Runs `fn` once the previous kernel has exited (checked every 5 s); at once when there is none. */
const afterPrevious = (fn: () => void) => {
  if (previousGone()) return fn();
  const t = setInterval(() => { if (previousGone()) { clearInterval(t); fn(); } }, 5_000).unref();
  timers.push(t);
};
// Hosted: the product is the image, so there is no checkout in /app to `git fetch`: neither the advisories nor the release updater runs.
const selfHosted = !hostedRuntime(env);
if (selfHosted) every(() => void advisories.tick(), 10 * 60_000);
// The event log's sweep once the previous kernel has exited (and the log is on): at once and every minute.
afterPrevious(() => {
  const sweep = freeze.gate(() => void events.sweep().catch((e) => log("events sweep failed", { err: errText(e) })));
  void eventsOn.then((on) => { if (on) { sweep(); every(sweep, SWEEP_MS); } });
});
// The instance's products map (instance.yaml `projects:`): a repo moved into a product moves its project, at start and after an apply.
loop("project sync", () => projects.sync(), 60_000);
if (selfHosted) once(() => void advisories.tick(), 30_000);
// The kernel's Paperclip plugin (scripts/paperclip-events.ts): a record left in `status: error` fails every agent write for the
// life of that state (a retryable 502), so recover it between applies; a healthy record costs one GET and logs nothing.
const eventsPluginPass = () => {
  const lock = applyLockHeld(env("AIDENHQ_DIR", repo));
  return ensureEventsPlugin({
    api: asApi(async (p, init) => {
      const r = await cpApi(p, init);
      if (!r.ok) throw new Error(`control plane ${String(init.method ?? "GET")} ${p.split("?")[0]} → ${r.status}`);
      return r;
    }),
    step: log, skipIfLocked: () => lock?.() === true,
    pluginDir: path.join(repo, "services/paperclip-events"), stateFile: path.join(configDir, "grants", "paperclip-events-installed.json"),
  });
};
if (selfHosted) {
  loop("paperclip plugin check", eventsPluginPass, 2 * 60_000);
  once(() => void eventsPluginPass().catch((e) => log("paperclip plugin check failed", { err: errText(e) })), 15_000);
}
// The public front door's certificate (exposure public, compiled into config/exposure; the IP is the host's .env): hourly.
const certWatch = createCertWatch({
  ip: () => { try { return readFileSync(path.join(configDir, "exposure"), "utf8").trim() === "public" ? env("AIDENHQ_PUBLIC_IP") || undefined : undefined; } catch { return undefined; } },
  notify: toOwner("alert"),
});
every(() => void certWatch.tick(), 3_600_000);
once(() => void certWatch.tick(), 10 * 60_000);
// Release updates (updates.ts, docs/design/release-updates.md): the check (a child process) prepares a release; the kernel files
// it as a kernel.apply on a task of its own (the platform engineer's, as the release train's), follows it and tells the owner.
const moduleTasks = createModuleTasks({ db: records.db, owner: ownerApi, agents: () => grantsTable().agents ?? {}, plugin: () => plugin, rubric: (task, module, b) => checks.rubric(task, module, b), log });
// Summons (summon.ts): the owner's `cc <Name>` in their own chats becomes that teammate's task; its reply goes back signed.
const summon = createSummon({
  db: records.db, modules: modulesFile, agents: () => grantsTable().agents ?? {}, log,
  file: (b) => moduleTasks.file("kernel", b), owner: ownerApi, ownerTyped: asApi((p, init) => cpApi(p, init, true)),
  route: (ev) => events.deliver(ev), first: (task) => wakes.first(task), call: httpCall(secret, resolver),
  chief: () => { const a = grantsTable().agents ?? {}, id = chiefOfStaff(a); return id ? a[id]?.key : undefined; },
});
// Only once the previous kernel has exited (a claim accepted during a drain waits for the next pass): one process files a row.
const pumpSummons = freeze.gate(() => void (previousGone() ? summon.pump() : Promise.resolve()).catch((e) => log("summon pass failed", { err: errText(e) })));
// Once the previous kernel has exited (it may be filing the same rows): at once (claimed rows left by a restart), then every 2 s.
afterPrevious(() => { pumpSummons(); every(pumpSummons, 2_000); });
const updates = createUpdates({
  db: records.db, dir: path.join(dataDir, "updates"), inst: env("AIDENHQ_INSTANCE_DIR", path.join(process.env.HOME ?? "", "aidenhq-instance")), board: path.join(env("AIDENHQ_STATE_DIR", path.join(process.env.HOME ?? "", ".local/state/aidenhq")), "board/updates.json"), generations: path.join(env("AIDENHQ_STATE_DIR", path.join(process.env.HOME ?? "", ".local/state/aidenhq")), "generations.jsonl"),
  ownerLine: (text) => toOwner("owner")(text), alert: toOwner("alert"), check: runCheck(repo), main: runMain(repo), log,
  file: async (r) => {
    const task = await moduleTasks.file("kernel", updateTask(r));
    try {
      return { record: (await writes.fileKernel("kernel.apply", { args: { repo: repos().instance, branch: r.branch, sha: r.sha, ...(r.reapply ? { reapply: true } : {}) }, task: task.id, requester: UPDATER })).id, task: task.id };
    } catch (e) {
      // A refusal is final: close the task, and the message carries the "Not filed:" body. Anything else (the planner's 503 for a
      // release it couldn't verify, the control plane restarting) is tried again by the updater, so the task stays open for that retry.
      if (!filingRefused(e)) { log("release task left open: filing failed on the way", { task: task.id, err: errText(e) }); throw e; }
      // ignore: closing the task is best effort; the original error is rethrown
      await moduleTasks.close("kernel", task.id, { status: "cancelled", body: `Not filed: ${(e as Error).message.slice(0, 500)}` }).catch(() => {});
      throw e;
    }
  },
  record: (id) => records.get(id),
  close: (task, body, status) => moduleTasks.close("kernel", task, { status, body }),
});
const updatesTick = () => void updates.tick().catch((e) => log("update pass failed", { err: errText(e) }));
if (selfHosted) {
  every(updatesTick, 5 * 60_000);
  once(updatesTick, 60_000);
}
// The kernel's review of every record waiting for the AI reviewer (review-loop.ts): each is reviewed the moment it is filed
// (writes.ts reviewNow); this timer is the recovery for what a restart or a failed review's retry left.
let ownerUser: string | undefined;
const reviewLoop = createReviewLoop({
  records, writes, reviews, log,
  task: {
    issue: (id) => cpJson(`/api/issues/${encodeURIComponent(id)}`),
    // The newest page (a long thread's latest words are the ones that matter), oldest first as the reviewer reads it.
    comments: async (id) => ((await cpJson(`/api/issues/${encodeURIComponent(id)}/comments?order=desc&limit=500`)) as { deletedAt?: string | null }[]).filter((c) => !c.deletedAt).reverse(),
    me: async () => (ownerUser ||= String(((await cpJson("/api/cli-auth/me")) as { userId?: string }).userId ?? "")),
    notify: onTask.notify,
    delegator: async (i) => escalate.creatorAgent(i),
    agent: (id) => grantsTable().agents?.[id] as { key?: string; roles?: string[] } | undefined,
  },
});
every(() => void reviewLoop.tick(), 30_000);
once(() => void reviewLoop.tick(), 5_000);
const brake = createBrake({ db: records.db, owner: ownerApi, timezone: () => modulesFile().owner?.timezone });
// The owner's typed settings changes from the board and agents' changes to themselves (settings-change.ts): written by the
// instance repo's code host, filed as a kernel.apply.
const appRepoOf = () => (appRepo ||= createAppRepo((m, op, b) => codehost.ask(m, op, b), repo));
let appRepo: ReturnType<typeof createAppRepo> | undefined;
const settingsChange = createSettingsChanges({
  product: repo, configDir, startStamp: compilerStart, applying: applyLockStart, instanceRepo: () => repos().instance, main: checkoutMain(instanceDir), tree: checkoutTree(instanceDir), log,
  // ignore: a task that can't be read is unknown
  task: (id) => cpJson(`/api/issues/${encodeURIComponent(id)}`).catch(() => undefined) as never,
  owner: async () => (ownerUser ||= String(((await cpJson("/api/cli-auth/me")) as { userId?: string }).userId ?? "")),
  filed: (task) => records.list(["review", "owner", "approved", "claimed", "done", "failed", "rejected", "stale", "cancelled", "unknown"], 50, { task, kinds: ["kernel.apply"] }).some((r) => r.requester.kind === SETTINGS.kind && r.requester.name === SETTINGS.name),
  write: applyHost.codehost.write,
  file: (args, task, requester, owner) => writes.fileKernel("kernel.apply", { args, task, requester: requester ?? SETTINGS, ...(owner ? { owner } : {}) }),
  // An agent's open card for this change's own content: one card per unchanged change, however its branch or commit was minted.
  // Its base rides along: a card written on an older main can no longer land, and the change is filed on the main just read.
  open: (task, content) => {
    const r = records.openContent(task, "kernel.apply", content).find((x) => x.requester?.kind !== SETTINGS.kind || x.requester?.name !== SETTINGS.name);
    return r ? { record: r.id, tier: r.tier, state: r.state, sha: String((r.args as { sha?: unknown }).sha ?? ""), base: String((r.targets as { base?: unknown }).base ?? "") || undefined } : undefined;
  },
  supersede: (id, text) => records.close(id, "cancelled", text),
  // An app's own repo through the code host's read ops, under apps-platform's `codehost:` grant (codehost is built below).
  appRepo: { head: (r) => appRepoOf().head(r), start: (r) => appRepoOf().start(r), changes: (r, b, f) => appRepoOf().changes(r, b, f) },
  listed: () => listedTools(),
  // A listed connection's tool switch (change_settings `connection_tools`): the kernel's row write, checked, carded and tiered
  // by listed-connections.ts, filed as its own record (never an apply).
  switchConn: { check: (b) => listed!.prepareSwitch(b as Record<string, unknown>), card: (a) => listed!.switchCard(a as never), tier: (a) => listed!.switchTier(a as never) },
  // The raw typed change, never prepared here: the kind's planner (`switchPlan`) prepares and cards it, and its args schema is
  // strict, so a field the agent invented (`add`) is refused before the record is filed.
  fileTools: (args, task, requester) => writes.fileKernel(SWITCH_TOOLS, { args, task, requester }),
  publishApp: async (args, task) => { const r = await writes.fileKernel("github.publish_app", { args, task, requester: SETTINGS }); return { id: r.id, tier: r.tier, state: r.state }; },
  // propose_module: the instance's own settings-filed applies, to find a retry's card and close a superseded one.
  proposals: {
    list: () => records.list(["review", "owner", "approved", "claimed", "done", "failed", "rejected", "stale", "cancelled", "unknown"], 200, { kinds: ["kernel.apply"] })
      .filter((r) => r.requester.kind === SETTINGS.kind && r.requester.name === SETTINGS.name)
      .map((r) => ({ id: r.id, branch: String((r.args as { branch?: unknown }).branch ?? ""), state: r.state, tier: r.tier, sha: String((r.args as { sha?: unknown }).sha ?? "") })),
    close: (id, text) => records.close(id, "cancelled", text),
  },
  provider: () => gw.provider().provider,
  providerModule: providerModuleOf,
  validate: (module, settings) => moduleValidate(module, { settings }),
  credentialAccount: async (c) => {
    if ("mcp" in c) return (await accounts?.mcpGrant(c.mcp.token, c.mcp.resource))?.account.id;
    const who = await accounts?.uiSession("board", c.board);
    return who?.ready && who.account.role === "admin" ? who.account.id : undefined;
  },
});
// A leftover apps.yaml moves into modules, and local modules' `feedback_to` converts (scripts/compiler/apps-move.ts), as one
// reviewed apply per change, once the previous kernel has exited.
const moveApps = () => void settingsChange.moveApps({
  task: (t) => moduleTasks.file("kernel", t),
  filed: (task) => records.list(["review", "owner", "approved", "claimed", "done", "failed", "rejected", "stale", "cancelled", "unknown"], 50, { task, kinds: ["kernel.apply"] }).map((r) => ({ state: r.state, branch: String((r.args as { branch?: unknown } | null)?.branch ?? "") })),
}).catch((e) => log("apps.yaml move failed", { err: errText(e) }));
// Once apps.yaml is gone, each tick closes the move's tasks whose apply landed, until none is open.
let moveOpen = true;
const closeMoved = () => void moduleTasks.list("kernel", "kernel:apps-move:").then(async ({ tasks }) => {
  for (const t of tasks) if (records.list(["done"], 1, { task: t.id, kinds: ["kernel.apply"] }).length) await moduleTasks.close("kernel", t.id, { status: "done", body: "The instance's apps are upgraded." });
  moveOpen = tasks.length > 0;
}).catch((e) => log("apps.yaml move task not closed", { err: errText(e) }));
// The converter itself decides (any YAML spelling), over the checkout's local modules.
const feedbackLeft = () => {
  const dir = path.join(instanceDir, "modules");
  const files = existsSync(dir) ? readdirSync(dir).map((n) => path.join(dir, n, "module.yaml")).filter((f) => existsSync(f)) : [];
  try { return convertFeedback(new Map(files.map((f) => [f, readFileSync(f, "utf8")]))).size > 0; } catch { return true; } // a module that does not parse: the move logs why
};
const moveTick = () => { if (existsSync(path.join(instanceDir, "apps.yaml")) || feedbackLeft()) moveApps(); else if (moveOpen) closeMoved(); };
afterPrevious(() => { once(moveTick, 90_000); every(moveTick, 60 * 60_000); });

// The routing learning loop (routing-tune.ts): the Fleet Steward's typed routing changes, written by the same code host and
// filed as kernel.apply records with the Steward as their requester.
const routing = createRouting({
  db: records.db, records, instanceRepo: () => repos().instance, main: checkoutMain(instanceDir), write: applyHost.codehost.write, owner: ownerApi, log,
  file: (args, task, requester) => writes.fileKernel("kernel.apply", { args, task, requester }),
  grants: () => (grantsTable().agents ?? {}) as never,
  timezone: () => modulesFile().owner?.timezone,
  contains: applyHost.contains,
});
// The job settings as configured here (jobs run in their agents' computers; no repo code runs on the host).
const sandbox = sandboxConfig(env);
// Hosted (AIDENHQ_RUNTIME=kubernetes, docs/design/hosted.md): jobs and checks as Kubernetes Jobs, the box listener in this process.
const hosted = hostedRuntime(env) ? createHosted({ env, sandbox, secret, whoami, privileged: (m) => ((modulesFile().modules?.[m] as { privileged?: string[] } | undefined)?.privileged ?? []), log }) : undefined;
const launcherCall = hosted?.computers.call ?? launcherClient(launcherUrl, () => secret("launcher_kernel_key"));
// codehost-local (docs/design/codehost-local.md), run here: the org `local`'s bare repos under <data dir>/codehost, setup's
// instance repo where setup made it (AIDENHQ_INSTANCE_REMOTE), job commits from their workspaces, and a change's checks as
// the `change` check job, whose receipt the kernel signed and verifies.
const tasksDir = path.join(sandbox.workDir, "tasks"), localScratch = path.join(sandbox.workDir, "codehost-scratch");
mkdirSync(localScratch, { recursive: true });
// The runner's state root and its logs (the engine homes and job logs live there): made 0700 at start, beside the other
// startup directories, so a reclaim that removed them doesn't wait for the first job to find out.
try { ensureStateDirs(sandbox.stateDir); } catch (e) { log("WARNING: the runner state directory can't be made", { err: (e as Error).message }); }
const instanceRemote = env("AIDENHQ_INSTANCE_REMOTE", "");
const localCode = codehostLocal({
  fact: localFacts(facts, projects),
  root: path.join(dataDir, "codehost"), tasksDir, scratchDir: localScratch, instanceRepo: baseRepos.instance, productRepo: baseRepos.product,
  sources: baseRepos.instance && instanceRemote.startsWith("/") ? { [baseRepos.instance]: instanceRemote } : {},
  // `retry` asks for a run (idempotent: the one already running or done); otherwise this only reads the one already asked for,
  // so a sweep over open changes never starts work by looking. A check that couldn't run (no box) starts again on a request; a
  // merge waiting on one reads it as it stands.
  checks: async (repo, head, base, retry) => {
    const ask = { repo, head, run: "change", spec: { base } } as const;
    const v = retry ? checkJobs.start("codehost-local", ask) : checkJobs.find("codehost-local", ask);
    if (!v) return [{ ok: false, pending: false, missing: true, summary: "not started" }];
    // An error is no verdict at all (no box, no snapshot): missing, so a sweep may ask for it again. A red receipt stays red.
    return [{ ok: v.state === "done" && checkJobs.verify(v.receipt, { repo, head, run: "change" }).ok, pending: v.state === "running", missing: ["error", "lost"].includes(v.state), summary: v.receipt?.summary ?? v.error ?? v.state }];
  },
});
// A green local change asks for its merge itself, once per head and base, as the task's own agent (localmerge.ts: the local
// equivalent of the agents-org auto-merge), so no Engineer runs `aidenhq merge`. Still the Tier 1 `local-merge` record the AI
// reviewer reads; a done or cancelled task, and a change whose checks are red or running, is never asked for.
const localMerge = () => localMergePass({
  open: () => localCode.open(),
  task: async (id) => { const r = await cpJson(`/api/issues/${encodeURIComponent(id)}`); return r as { status?: string; assigneeAgentId?: string | null }; },
  grant: (agent) => grantsTable().agents?.[agent],
  prior: (task) => records.list(["review", "owner", "approved", "claimed", "done", "failed", "stale", "rejected"], 500, { task, kinds: ["codehost-local.merge"] }),
  file: (b) => writes.fileLocalMerge(b),
  restart: (c) => localCode.checks(c.repo, c.head, c.base, true),
  log,
});
every(() => void (localHost() ? localMerge() : Promise.resolve({ filed: [], restarted: [], skipped: [] })).catch((e) => log("local auto-merge pass failed", { err: errText(e) })), 60_000);
once(() => void (localHost() ? localMerge() : Promise.resolve({ filed: [], restarted: [], skipped: [] })).catch((e) => log("local auto-merge pass failed", { err: errText(e) })), 90_000);
// A kernel-admitted job's computer (boxes.ts): made below, once the gateway it needs is up; a job that ends releases it.
let boxes: Boxes | undefined;
const agentKey = (id: string) => String(grantsTable().agents?.[id]?.key ?? id);
/**
 * The MCP servers the agent's compiled config declares (config/paperclip.yaml `agents.<key>.mcp_servers`, keyed by the grants
 * entry's `key`): the launch compares them with the job's frozen authority, so a declared server is never silently absent.
 * undefined (unknown agent, missing or unreadable config) skips the check; a parse failure is logged, never thrown.
 */
type CompiledConfig = { agents?: Record<string, { mcp_servers?: unknown }> };
const declaredServers = (agentId: string): string[] | undefined => {
  const key = grantsTable().agents?.[agentId]?.key;
  if (!key) return undefined;
  let compiled: CompiledConfig;
  try {
    compiled = (YAML.parse(readFileSync(path.join(configDir, "paperclip.yaml"), "utf8")) ?? {}) as CompiledConfig;
  } catch (e) {
    log("couldn't read the compiled config's MCP declarations", { err: String((e as Error).message ?? e).slice(0, 200) });
    return undefined;
  }
  const declared = compiled.agents?.[key]?.mcp_servers;
  return Array.isArray(declared) ? declared.filter((n): n is string => typeof n === "string") : undefined;
};
// The agents a module dispatches (compile: an agent runs on the engine runner, and this module holds kernel.jobs), by key.
const mayDispatch = dispatchesFrom(() => (modulesFile().modules ?? {}) as never, () => grantsTable().agents ?? {});
// Metering at admission (meter.ts) for engines that call their vendor themselves: the gateway's holds, once the gateway is up.
let meterGateway: MeterGateway | undefined;
const meter = createMeter({ db: records.db, cfg: sandbox, gateway: () => meterGateway, log });
let ringWakes = () => {};   // wakes.ts `ring`, set once the wake inbox exists (a job adopted at start can end first)
const jobs = createJobs({
  // A failed run's box is inspected for its State (OOMKilled, exit, error) and its memory limit, so its failure names why it died;
  // a hosted box has no docker and reports nothing, leaving its run's log text as the message.
  db: records.db, cfg: sandbox, log, facts, agentKey, boxWrap: BOX_EXEC_WRAP, onEnd: (id) => { boxes?.ended(id); ringWakes(); }, mayDispatch, inspect: hosted ? async () => undefined : dockerInspect, ...(hosted ? { kube: hosted.computers } : {}),
  budget: (id) => meter.budget(id), onTurn: (id, more) => meter.turn(id, more), onBegin: (id) => meter.begin(id), onDue: (id) => meter.due(id), beforeEnd: (id) => meter.end(id),
  cp: {
    task: async (id) => { const r = await cpApi(`/api/issues/${encodeURIComponent(id)}`); return r.ok ? ((await r.json()) as never) : undefined; },
  },
});
// The wake inbox (wakes.ts): Paperclip events scan their task now; the reconcile poll scans every polled agent's open tasks.
// Outcomes posted on a job's task as its agent, once (outcomes.ts): the agent's own Paperclip key, setup's paperclip-agents/<id>.
const plugin = createPluginPost({ controlUrl, agentKey: (id) => secret(`paperclip-agents/${id}`), postKey: () => secret("paperclip_post_key") });
const latency = createLatency(records.db, log, facts);
const outcomes = createOutcomes({ db: records.db, latency, facts, agentKey, plugin, once: onceOnly, log, relay: createReplyRelay({ owner: ownerApi, queue: notify.queue, log }), delegates: (id) => delegateIds(grantsTable().agents, id, appOwners), sawn: (id) => jobs.sawn(id), finish: (task, before) => checks.finish(task, before), snapshot: (task) => checks.snapshot(task), listed: (id, task) => grantsTable().agents?.[id]?.chat_task === task || Object.values((grantsTable().apps ?? {}) as Record<string, { owner?: string; task?: string } | undefined>).some((a) => a?.owner === id && a.task === task),
  // A reply a job posts after its own `task_finish` still goes out: that close is the run's answer, not someone else's close.
  selfFinished: (id) => jobs.selfFinishedOf(id),
  // A reply on a closed task is not posted or relayed (outcomes.ts): one read of the task, as the owner reads it.
  task: async (id) => { const r = await cpApi(`/api/issues/${encodeURIComponent(id)}`); if (r.status === 404) return undefined; if (r.status !== 200) throw Object.assign(new Error(`control plane GET task ${id} → ${r.status}`), { status: r.status }); return (await r.json()) as { status?: string }; } });
const KNOWN_REPOS = ["@agents/*", "@product", "@instance", "@orgs", "@listed"];
const localRepoExists = (repo: string) => { try { return existsSync(path.join(localCode.bare(repo), "HEAD")); } catch { return false; } };
const wakes = createWakes({
  db: records.db, facts, owner: wakeOwner, post: outcomes.post, log,
  // Setup's log tasks (review logs, chat tasks, Fleet issues): held by an agent, they wake nobody.
  containers: () => logTasks(grantsTable() as never),
  routineKey: (id) => (grantsTable().routine_keys as Record<string, string> | undefined)?.[id],
  dispatches: { may: mayDispatch, agents: (module) => Object.keys(grantsTable().agents ?? {}).filter((id) => mayDispatch(module, id)) },
  // Teams (team-routing.ts): a task on a team record goes to a member.
  grants: () => (grantsTable().agents ?? {}) as never,
  // A repo the instance's code hosts have (codehostRepos: the agents orgs, the product, the instance, github_orgs and the
  // listed repos; a local/… one only once it exists). A branch, a path or a library named like owner/name is none.
  knownRepo: (repo) => (repo.startsWith(`${LOCAL_ORG}/`) ? localHost() && localRepoExists(repo) : covers(repo, KNOWN_REPOS, codehostRepos())),
  // No member can take it: the task that asked for it hears it as a wake notice (as asker.tell does), else the owner.
  tellBlocked: async (task, text) => {
    // The requester, not the task the control plane placed it under (a grandchild request becomes a sibling).
    const asked = requestedParentOf(task);
    // A requester that can't be read now is not a reason to lose the message: it goes to the owner, as with no requester at all.
    if (asked && (await wakeNotice(ownerApi, asked, text).catch(() => "retry")) === "posted") return;
    notify.queue({ kind: "alert", text });
  },
});
// One poll at a time, stopped by a drain like every timer; a failed one is logged and the next tries again.
let polling = false;
every(() => {
  if (polling) return;
  polling = true;
  void wakes.poll(drainSignal.signal).catch((e) => log("wake poll failed", { err: errText(e) })).finally(() => { polling = false; });
}, (Number(env("AIDENHQ_WAKE_POLL_SECONDS", "")) || 60) * 1000);
// No idle agent-held task (idle.ts): agents' own waits (POST /v1/wait), and the idle sweep every 5 minutes.
const idle = createIdle({ db: records.db, facts, state: taskStates, wakes, owner: ownerApi, team: (id) => Boolean(grantsTable().agents?.[id]?.team), escalate, product: baseRepos.product ?? "", log });
// A connection only the owner can fix: the owner hears in their own conversation, background work gets the digest (connection-state.ts).
connectionState = createConnectionState({
  db: records.db, idle, wakes, queue: notify.queue, log,
  issue: (id) => escalateIssue(id),
  comments: async (id) => { const c = await cpJson(`/api/issues/${encodeURIComponent(id)}/comments?order=desc&limit=50`); return Array.isArray(c) ? c : []; },
  agentName: async (id) => String(((await cpJson(`/api/agents/${encodeURIComponent(id)}`)) as { name?: string }).name ?? "") || "AidenHQ",
  // The module's display name from its module.yaml (compile: its sign-in label, else its setup flow title), else its name.
  label: (m) => modulesFile().modules?.[m]?.label ?? m,
  connections, grants: () => grantsTable().agents ?? {},
  // Routines that run once when their connection first connects (module.yaml after_connect; setup writes them to the grants table).
  afterConnect: () => (grantsTable().routine_after_connect as Record<string, string> | undefined) ?? {}, run: runRoutine,
  // Every code-host org the instance reaches (codehostRepos: github_orgs, the agents orgs, and the owners of the product,
  // instance and listed repos): an sso/restricted need on any other org is stale, and tick clears it (connection-state.ts).
  // A tool call to a listed repo's org is a live need, not a retired sync scope, so its org must stay allowed.
  orgs: () => codehostOrgs(),
  // The board's origin (declared below; read only when a need is routed, after the listeners are up).
  boardUrl: () => boardOrigins[0] ?? "http://localhost:3121",
});
// A connection's state changes are ops events too (connection and state name only, never the need's detail).
{ const cs = connectionState!, hit = cs.hit.bind(cs), ok = cs.ok.bind(cs);
  cs.hit = async (who, connection, need) => { const key = await hit(who, connection, need); opsEvent("connection.state", { connection, state: need.cause }); return key; };
  cs.ok = (connection, clear) => { const n = ok(connection, clear); if (n > 0) opsEvent("connection.state", { connection, state: "ok" }); return n; }; }
every(() => connectionState?.tick(), 10 * 60_000);
// Scheduled routines that need connections fire only while those are ready (routine-needs.ts): checked at start, every 10 minutes
// and on the board's Connect, so a routine starts at its next tick once what it needs is connected.
const connectionHealth = createConnectionHealth({ connections, resolver });
const routineNeeds = createRoutineNeeds({
  needs: () => (grantsTable().routine_needs as RoutineNeeds | undefined) ?? {},
  probe: (c) => connectionHealth.one(c),
  api: async (method, path, body) => { const r = await cpApi(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, json: await r.json().catch(() => ({})) }; },
  log,
});
{ const cs = connectionState!, okModule = cs.okModule.bind(cs);
  cs.okModule = (module) => { const n = okModule(module); void routineNeeds.reconcile(); return n; }; }
setTimeout(freeze.gate(() => void routineNeeds.reconcile()), 30_000).unref();
every(() => void routineNeeds.reconcile(), 10 * 60_000);
let sweeping = false;
every(() => {
  if (sweeping) return;
  sweeping = true;
  void idle.sweep().catch((e) => log("idle sweep failed", { err: errText(e) })).finally(() => { sweeping = false; });
}, 5 * 60_000);
// The disk stays bounded (workspaces.ts): closed and idle tasks' workspaces, cache layers, engine homes and left check folders
// go, sooner when a disk is over PRESSURE. Every 15 minutes, and once soon after start; one pass at a time.
const sweepFolders = createDiskSweep({ db: records.db, workDir: sandbox.workDir, stateDir: sandbox.stateDir, stopping: () => draining,
  // A task the issue mirror (wakes.ts) reports open keeps its folder with no read; deleting one is decided on a live read only.
  stillClosed: async (task) => {
    const seen = wakes.mirror(task)?.status;
    if (seen && !["done", "cancelled"].includes(seen)) return false;
    const r = await ownerApi("GET", `/api/issues/${encodeURIComponent(task)}`);
    // A 404 on a task the mirror records closed (closed, or confirmed gone by two misses) is gone; one it has no status for keeps
    // just its own folder (false, not unknown: one such task never stops the rest of the pass).
    return r.status === 404 ? Boolean(seen) : r.status === 200 ? ["done", "cancelled"].includes(String((r.json as { status?: string }).status)) : undefined;
  },
  engines: () => Object.entries(readEngines(sandbox)).filter(([, e]) => e.state === "task").map(([k]) => k), log });
let diskSweeping = false;
const sweepDisk = () => {
  if (diskSweeping) return;
  diskSweeping = true;
  void sweepFolders().catch((e) => log("disk sweep failed", { err: errText(e) })).finally(() => { diskSweeping = false; });
  try { pruneSkillRuntimes({ companiesDir: path.join(dataDir, "paperclip/instances/default/companies"), log }); } catch (e) { log("skill runtime prune failed", { err: (e as Error).message }); }
};
every(sweepDisk, 15 * 60_000);
once(sweepDisk, 60_000);
// A stop: the jobs go on for the next kernel (KillMode=process); this one stops following them, offsets saved. A restart
// (SIGUSR2) drains once the listeners are up (drain, below); before that it stops at once, as a stop does.
const stop = (signal: string) => { log("stopping: jobs left running for the next kernel", { signal, jobs: jobs.running() }); jobs.detach(); process.exit(0); };
let drain: () => void = () => stop("SIGUSR2");
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => stop(sig));
process.on("SIGUSR2", () => drain());
// The apply ledger the board reads (a page) and the kernel's own readers (the rollback's last good, the update check) share.
const generationsFile = path.join(env("AIDENHQ_STATE_DIR", path.join(process.env.HOME ?? "", ".local/state/aidenhq")), "generations.jsonl");
// The Fleet Steward's operations (fleet-ops.ts): pause/resume, stop a run, restart a module's service, roll back.
const fleetOps = createFleetOps({
  db: records.db, owner: ownerApi, log,
  roles: (id) => (grantsTable().agents?.[id] as { roles?: string[] } | undefined)?.roles ?? [],
  services: () => Object.values(modulesFile().services ?? {}).flat(),
  // A task by its id or its identifier: the job rows carry both.
  running: (task) => (records.db.prepare("SELECT id FROM jobs WHERE state = 'running' AND (task = ? OR identifier = ?) ORDER BY id").all(task, task) as { id: string }[]).map((r) => r.id),
  stop: (job) => jobs.stopRunning({ job }, "fleet-steward"),
  note: (j, body) => outcomes.post(j, { kind: "notice", body }),
  // Every kept generation, never a tool page: `lastGood` follows an `lkg` chain that a cut page could leave short.
  generations: () => { const g = fleetHistory(generationsFile); return Array.isArray(g) ? g : []; },
  launch: (unit, args) => applyHost.launch(unit, args),
  // An apply runs or waits: the host's apply lock is taken (a non-blocking flock fails), or an apply unit is queued
  // (ops/aidenhq-apply's transient units, before they reach the lock).
  applying: hostedApply?.applying ?? applyProbe,
  recreate: (services) => (hosted ? hosted.restart(services) : composeRecreate({ dir: env("AIDENHQ_DIR", repo), composeFile: env("COMPOSE_FILE", "") })(services)),
});
const work = createWork({ db: records.db, records, dispatched: (agent) => wakes.polls(agent), timezone: () => zone(modulesFile().owner?.timezone), sessionAgents: () => Object.entries(grantsTable().agents ?? {}).filter(([, g]) => String(g.profile) === "session").map(([id]) => id), pauses: () => fleetOps.pauses(), generationsFile, capacity: () => Number(computers().max) || 0 });
// Flow: what the kernel kept before the fact log, once per install (kernel_once marks it done; every record and job since
// writes its own facts), and the host's deploys as they settle (generations.ts).
records.db.exec("CREATE TABLE IF NOT EXISTS kernel_once (name TEXT PRIMARY KEY, at TEXT NOT NULL)");
if (!records.db.prepare("SELECT 1 FROM kernel_once WHERE name = 'flow-backfill'").get()) {
  try {
    log("flow backfill", { recorded: backfillLocal(records.db, facts, { agentKey: (id) => grantsTable().agents?.[id]?.key }) });
    records.db.prepare("INSERT OR IGNORE INTO kernel_once (name, at) VALUES ('flow-backfill', ?)").run(new Date().toISOString());
  } catch (e) { log("WARNING: flow backfill failed", { err: String((e as Error).message) }); }
}
const deploys = createDeploys({ db: records.db, file: path.join(env("AIDENHQ_STATE_DIR", path.join(process.env.HOME ?? "", ".local/state/aidenhq")), "generations.jsonl"), repo });
const syncDeploys = () => deploys().catch((e) => log("WARNING: deploy facts failed", { err: String((e as Error).message) }));
syncDeploys();
every(syncDeploys, 60_000);
// A grader token for one rubric check (kind grader: never an agent's identity; whoami and every agent check refuse it) that names
// the assignee, so the gateway charges the call to that agent on that task (its task cap, gateway/lib.ts).
const graderToken = (task: string, agent: string) => mintToken(secret("gateway_job_secret"), { kind: "grader", agentId: agent, issueId: task, component: "Grader", ttlMs: 15 * 60_000 });
// The finish gate and the modules' rubric checks (checks.ts).
const checks = createChecks({ db: records.db, registry: checksRegistry, owner: ownerApi, secret, resolver, log, pending: (task, running) => records.list(running ? ["claimed"] : ["review", "owner", "approved"], 100, { task }), state: (id) => records.get(id)?.state,
  // A task's own change requests on this server: none may be open when it closes (a green-but-unmerged change is not shipped).
  localChanges: async ({ id, identifier }) => localHost() ? (await localCode.open()).filter((c) => (c.task && (c.task === id || c.task === identifier))).map((c) => ({ url: c.url, checks: c.checks.map(({ ok, pending }) => ({ ok, pending })) })) : [] });
// Tasks the removed finish hold left in review close once their gate passes: tried hourly until none is left (a no-op after).
setTimeout(freeze.gate(() => void checks.releaseHolds()), 60_000).unref();
every(() => void checks.releaseHolds(), 60 * 60_000);
// First-run setup (/setup): the keys the modules ask for go into the vault view (AIDENHQ_SECRETS_DIR) as new 0600 files renamed into place.
const secretsDir = env("AIDENHQ_SECRETS_DIR", "");
// Where secrets are persisted (module-secrets.ts SecretStore): the vault view here; a hosted runtime supplies its own.
const secretStore = hosted ? hosted.store(vaultStore(secretsDir)) : vaultStore(secretsDir);
listed = createListedConnections({
  db: records.db, compiled: compiledConnections, log,
  connector: () => (modulesFile() as { connector?: { url: string; auth_secret: string } }).connector,
  reserved: () => Object.keys(modulesFile().modules ?? {}),
  agents: () => grantsTable().agents ?? {},
  stage: (file, text) => secretStore.saveState(CONNECTOR_MODULE, file, text),
  call: (p, body) => { const c = (modulesFile() as { connector?: { url: string; auth_secret: string } }).connector; return c ? forward(resolver, secret, CONNECTOR_MODULE, c, c.url.replace(/\/+$/, ""), "POST", p, "", JSON.stringify(body), 60_000) : Promise.resolve({ status: 503, body: JSON.stringify({ error: "the connections module is off" }) }); },
});
// A shipped definition's first confirmed tool list (Glean, Lightdash): taken from the vendor once it answers (signed in),
// then never again on its own; the owner's Refresh updates it.
every(() => {
  // ignore: the 10-minute pass asks again
  for (const [name, c] of Object.entries(compiledConnections())) if (c.remote && !listed!.schemas(name)) void listed!.refresh(name).catch(() => {});
}, 600_000);
const firstRun = {
  ownerEmail: () => modulesFile().owner?.email || undefined,
  ownerName: () => modulesFile().owner?.name || undefined, // prefills the setup form: the name given at install
  fields: () => modulesFile().setup ?? [], // the modules' provided secrets with `setup:` (compile)
  has: (name: string) => Boolean(secret(name)),
  save: vaultWriter(secretsDir),
};
// The first run's model step (/setup/model, model-step.ts): the provider modules' sign-ins (config/providers.json), each with its
// own probe, and finishing the step into provider.json. Its readiness is model_ready and the first-run redirects. The gateway
// and the adapters are built below; the step reads them when a request comes.
const providerDeps = {
  secret, saveSecret: firstRun.save, env, log, now: Date.now,
  // Hosted: the same `docker exec` as the pod exec tool, into the box's Deployment (the claude box's component is `claude-box`).
  boxSpawn: (box: string, argv: string[], env: Record<string, string> = {}) => (hosted ? kubeRun : spawn)("docker", ["exec", "-i", ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), hosted && box === CLAUDE_BOX ? "claude-box" : box, ...argv], { stdio: "pipe" }) as ChildProcessWithoutNullStreams,
};
const signins = await loadSignins(path.join(configDir, "providers.json"), repo, (e) => ({
  ...providerDeps,
  exists: (n) => existsSync(path.join(secretsDir, n)),
  fits: (name, value) => { const f = firstRun.fields().find((x) => x.secret === name); return !f || secretFits(f, value); },
  probe: async () => { const a = adapters.find((x) => x.id === e.id)!; return a.probe(a.suggest(await a.catalog().catch(() => [])).default.model); },
}));
// Switching the provider from Settings (provider-switch.ts): the model step hands it a finished choice of another provider. Its
// swaps: the saved code review recipes the target can't run (the module's own reading of its setting, as the board's dialog lists them).
const wakeCutOff = (sinceMs: number) => wakeParked(records.db, (b) => wakes.open({ ...b, author: "kernel" }), sinceMs);
const providerSwitch = createProviderSwitch({
  db: records.db, adapters: () => adapters,
  gw: { provider: () => gw.provider(), setProvider: (v) => gw.setProvider(v), paused: () => gw.paused(), unpause: (credential, was) => gw.unpause(credential, was), inflight: () => gw.inflight() },
  // The machinery's stop (no account): dispatch starts the session again, fresh, on the new provider once it is up.
  stop: (job) => void jobs.stopRunning({ job }, ""),
  // A session is in a turn when its engine says so (opencode sends no per-turn cost, so asked-since-answered never moves for it);
  // else, on an engine that reports each result's cost, asked-since-answered. Both say "not answering" for an idle session.
  turning: (job) => { const e = (records.db.prepare("SELECT engine FROM jobs WHERE id = ?").get(job) as { engine: string } | undefined)?.engine; const s = jobs.turnState(job); return Boolean(e && s && (s.seen || meter.metered(e)) && s.busy); },
  busy: () => checkJobs.inflight(),
  parked: wakeCutOff,
  restart: () => process.kill(process.pid, "SIGUSR2"),
  log,
});
const recipeSwaps = (to: string) => swapsFor(modulesFile().code_review, to);
// What Settings shows of the provider (auth-api model_provider): the active one, its state and picks, the switch in progress and the
// providers a switch could go to; the switch itself is the model step's page (/setup/model?switch=1).
const modelProvider = () => {
  const s = gw.provider(), sw = providerSwitch.status();
  return { provider: s.provider, label: model.signin(s.provider)?.label ?? s.provider, account: s.account ?? null, picks: s.picks[s.provider] ?? null, suggested: model.suggested(s.provider), embeddings: gw.providerView().embeddings, state: sw.state === "draining" ? "switching" : model.status().model_state, switch: sw, others: model.signins(true).filter((x) => x.id !== s.provider).map((x) => ({ id: x.id, label: x.label })) };
};
const model = createModelStep({
  switch: providerSwitch, swaps: recipeSwaps,
  signins: () => signins,
  adapters: () => adapters,
  gw: { provider: () => gw.provider(), setProvider: (v) => gw.setProvider(v), paused: () => gw.paused(), unpause: (credential, was) => gw.unpause(credential, was) },
  dayCap: () => gw.dayLimit(), // the limit the gateway enforces, its default included
  log,
});
// A module's declared setup secrets from the board (save_secret, setup_status): the same vault writes, then that module's
// services and every other one mounting the secret recreated in the checkout under the apply lock.
const moduleSecrets = createModuleSecrets({
  fields: firstRun.fields, has: firstRun.has, save: (n, v) => secretStore.saveSecret(n, v), get: secret,
  services: (module) => { const s = modulesFile().services ?? {}; return Object.hasOwn(s, module) ? s[module] : undefined; },
  mounts: (secret) => { const m = modulesFile().mounts ?? {}; return Object.hasOwn(m, secret) ? m[secret]! : []; },
  recreate: hosted?.restartServing ?? composeRecreate({ dir: env("AIDENHQ_DIR", repo), composeFile: env("COMPOSE_FILE", "") }),
  log,
});
// A module's own check of a setting or a pasted secret before it is saved (module.yaml `validate:`, module-validate.ts).
const moduleValidate = createModuleValidate({ registry: checksRegistry, services: (m) => { const s = modulesFile().services ?? {}; return Object.hasOwn(s, m) ? s[m] : undefined; }, secret, resolver, facts, log });
// Admission (admission.ts) and the kernel's own computers for the jobs it admits (boxes.ts): capacity is settings.computers_max,
// the number the launcher's pool reads too (config/computers.json `max`; missing, nothing is admitted).
const computers = watched(path.join(configDir, "computers.json"), (j) => j as { max?: unknown; checks?: unknown; connections?: Record<string, { tool_timeout_sec?: number }> }, {});
// A job's requests for its task's next turn (`aidenhq reset|engine|cleanup`): boxes does the cleanup, admission the rest; and
// its prechecks (`aidenhq review`, the precheck below), counted here.
const jobTools = createJobTools({ db: records.db, secret: () => secret("gateway_job_secret"), orgs: () => repos().agentsOrgs, autonomy: () => (["off", "tier0", "full"].includes(grantsTable().autonomy as string) ? (grantsTable().autonomy as string) : "off"), reach: (repo) => hostOf(repo) === CODEHOST && repo.toLowerCase() !== baseRepos.instance?.toLowerCase() && covers(repo, ["@agents/*", "@product", "@listed"], codehostRepos()), isolation: (agent) => (grantsTable().agents?.[agent] as { isolation?: string } | undefined)?.isolation, engines: () => Object.entries(readEngines(sandbox)).filter(([, e]) => e.box === true).map(([k]) => k) });
// Each module's code host grant (its module.yaml `codehost:`), and what its @ names resolve to: the code host broker's, and
// what an engineer job's dispatcher may clone into its task's workspace.
const codehostGrants = (): OpsGrant[] => Object.entries(modulesFile().modules ?? {}).flatMap(([module, d]) => ((d as { codehost?: OpsGrant }).codehost ? [{ ...(d as { codehost: OpsGrant }).codehost, module }] : []));
const codehostRepos = () => ({ instance: baseRepos.instance, product: baseRepos.product, agentsOrgs: repos().agentsOrgs, orgs: modulesFile().repos?.orgs, listed: modulesFile().repos?.listed });
// The backplane's one address: modules and boxes reach the kernel there, and a code-mode engine's tools are listed there at launch.
const backplaneAddr = env("AIDENHQ_KERNEL_BACKPLANE", "10.231.0.1:3130");
boxes = createBoxes({
  db: records.db, cfg: sandbox, jobs, meter, kernelUrl: `http://${backplaneAddr}`, stopping: () => draining, call: launcherCall, secret, whoami, ...(hosted ? { boxExec: hosted.computers.deferredExec } : {}),
  connections: () => ({ ...Object.fromEntries(Object.keys(listed?.asConnections() ?? {}).map((n) => [n, {}])), ...(computers().connections ?? {}) }), declaredServers, handbook: (agent, run) => {
    const book = handbookFrom(configDir)(agent, run), key = String(grantsTable().agents?.[agent]?.key ?? "");
    if (book !== undefined && !key) throw new Error(`agent ${agent} has no key in the grants table`);
    return book === undefined ? undefined : fillMemory(book, memory.view(key));
  }, cleanup: jobTools.cleanup, log, once: outcomes.once,
  // A code host's PR writes on the task that landed, newest first: an Engineer's round after one starts fresh (boxes.ts).
  published: (task) => records.list(["done"], null, { task }).filter((r) => CODEHOSTS.includes(r.module) && r.kind === `${r.module}.pr`).map((r) => ({
    agent: String(r.requester?.agent ?? ""),
    branches: ((r.args as { only?: { repo: string; branch: string; sha: string }[] } | null)?.only ?? []).map(({ repo, branch, sha }) => ({ repo, branch, sha })),
    outcome: String(r.outcome?.text ?? ""), filed: r.created_at, landed: r.updated_at,
  })).sort((x, y) => (x.landed < y.landed ? 1 : x.landed > y.landed ? -1 : 0)),
  attachments: {
    list: async (task) => (await cpJson(`/api/issues/${encodeURIComponent(task)}/attachments`)) as { originalFilename?: string; byteSize?: number }[],
    add: async (task, name, type, data) => {
      const company = String(((await cpJson(`/api/issues/${encodeURIComponent(task)}`)) as { companyId?: string }).companyId ?? "");
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(data)], { type }), name);
      // The owner key, multipart: no JSON content-type.
      const r = await ownerFetch(new URL(`/api/companies/${company}/issues/${encodeURIComponent(task)}/attachments`, controlUrl), { method: "POST", headers: { authorization: `Bearer ${secret("paperclip_board_key")}` }, body: form, signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`the control plane answered ${r.status} attaching ${name}`);
    },
  },
  // A box commits as the owner (name and noreply email from the code host, with the AidenHQ trailer its commit-msg hook adds) while
  // GitHub is connected; otherwise as the agent itself (<key>@<commit_domain>), which only a `local/…` repo takes.
  identity: async (id) => { const g = (grantsTable().agents ?? {})[id] as { key?: string; name?: string } | undefined; const key = String(g?.key ?? id); const agent = String(g?.name ?? key); return { ...((await codehost.identity()) ?? { name: agent, email: `${key}@${modulesFile().commit_domain ?? "aidenhq.ai"}` }), agent }; },
  clones: {
    text: async (task) => { const i = (await cpJson(`/api/issues/${encodeURIComponent(task)}`)) as { title?: string; description?: string | null }; return `${i.title ?? ""}\n${i.description ?? ""}`; },
    may: (module, repo) => covers(repo, codehostGrants().find((g) => g.module === module)?.clone?.repos, codehostRepos()),
    refusal: securityPrs,
  },
});
// The computer pool (pool.ts): agent jobs bounded by settings.computers_max, check jobs by the fixed CHECK_COMPUTERS_MAX.
const pool = createPool({ capacity: () => Number(computers().max) || 0, checkCapacity: () => Number(computers().checks) || 0, agentLive: () => agentJobsLive(records.db) });
const admission = createAdmission({
  // An agent's grants on listed connections join its own here, so its job's frozen tools (and a recipe's scoping of them) hold them.
  pool, db: records.db, facts, grants: () => (listed?.withGrants(grantsTable().agents ?? {}) ?? grantsTable().agents ?? {}) as never, kinds: registry, capacity: () => Number(computers().max) || 0,
  spend: (agent, task) => gw.exhausted(agent, task), frozen: freeze.frozen, paused: (agent) => (ops.paused() ? { kind: "instance" as const } : ops.agentHeld(agent) ? { kind: "agent" as const } : undefined) ?? gw.paused() ?? (providerSwitch.switching() ? { kind: "switch" as const, at: new Date().toISOString() } : undefined), mayDispatch,
  provider: async () => { const a = gw.adapter(); return { state: gw.provider(), billing: a.billing, engine: a.engine, routes: a.routes, catalog: a.billing === "plan" ? (await a.catalog()).map((m) => m.id) : [] }; }, wakes: wakeInbox(records.db), nextTurn: jobTools,
  routineKey: (id) => (grantsTable().routine_keys as Record<string, string> | undefined)?.[id], routineKnown: (key) => Object.values((grantsTable().routine_keys as Record<string, string> | undefined) ?? {}).includes(key), launch: (job) => boxes!.launch(job), release: (id) => boxes!.release(id), log,
  // A task gone is none (a refusal dispatch drops); a read that fails otherwise is a 503, so the wake comes back.
  cp: { task: async (id) => {
    const r = await cpApi(`/api/issues/${encodeURIComponent(id)}`);
    if (r.status === 404) return undefined;
    if (!r.ok) throw new JobError(503, "task-unreadable", `task ${id} couldn't be read now (${r.status}); try again shortly`);
    return (await r.json()) as never;
  } },
});
afterPrevious(() => void admission.recover().catch((e) => log("WARNING: couldn't recover the previous kernel's admitted jobs", { err: errText(e) })));
const stopTending = boxes.start();
// The GitHub code host's operations, brokered for modules under their own codehost grants (codehost.ts).
const codehost = createCodehost({ repos: codehostRepos, grants: codehostGrants, kind: () => Object.values(moduleKinds()).find((k) => k.module === CODEHOST && k.executor), secret, resolver,
  // A code host op's needs_owner answer is connection state on the same record the MCP proxy feeds (proxy.ts): the module's
  // own call has no task chain, so it is background and reaches the owner's digest once a day (and, for a full cause, every
  // agent's connections-down list). The op's own answer goes back unchanged.
  recordNeed: (module, need) => void connectionState?.hit({ kind: "module", module, roles: [], tools: {}, credential: "" }, CODEHOST, need)
    .catch((e) => log("connection need not routed", { connection: CODEHOST, module, err: errText(e) })),
  // A 2xx op is the owner's sign-in working, as the MCP proxy's SIGNED_IN answer is: the full causes clear and the tasks waiting on
  // them wake; a scope/sso/restricted need is partial and stays until the owner grants it.
  clearNeed: () => { try { connectionState?.ok(CODEHOST, { fullOnly: true }); } catch (e) { log("connection state not cleared", { connection: CODEHOST, err: errText(e) }); } },
  // codehost-local's snapshot for `local/…` repos, when that module is enabled.
  local: () => (localHost() ? { snapshot: localSnapshot({ bare: localCode.bare }), bundle: (repo) => localCode.bundle(repo) } : undefined) , noteObject: (ref, record) => records.addObjects(record, [ref]) });
// Check jobs (checkjobs.ts): credential-free boxes of the launcher's, snapshots from the module that provides them.
const checkJobs = checkJobsFrom({ pool, db: records.db, frozen: freeze.frozen, secret, recipes: () => modulesFile().check_jobs ?? {}, ask: codehost.ask, call: launcherCall, ...(hosted ? { kube: hosted.computers } : {}), workDir: sandbox.workDir, gatewayUrl: `${sandbox.boxGatewayUrl}/api/v1`, spent: (runKey) => gw.spentByKey(runKey), tokens: (runKey) => gw.tokensByKey(runKey), refused: (runKey) => gw.refusedByKey(runKey), cancelModel: (runKey) => gw.cancelByKey(runKey), modelSettled: (runKey) => gw.settled(runKey), log });
ringWakes = wakes.ring;
const lane = createLane({ latency, once: outcomes.once, owner: ownerApi, grantsFile: grantsTable, intake: () => accounts?.apps, facts, log, postAsAgent: lanePoster(outcomes) });
// The board's reads of module services that declare a board API (providers.board), through the kernel.
const moduleBoardApi = createBoardApi({ decl: (m) => (modulesFile().modules?.[m] as { board?: { url: string; auth_secret: string } } | undefined)?.board, secret, resolver });
// The board's Connect and setup pairing for every module (its board.signins, upstream connection or pairing flow), through the kernel.
// A listed connection that signs in by OAuth signs in at the connector's /c/<name>/auth/* with its sign-in key.
const signinVia = createSigninApi({ decl: (m) => {
  const own = (modulesFile().modules?.[m] as { signin?: SigninDecl } | undefined)?.signin;
  const c = (modulesFile() as { connector?: { url: string } }).connector;
  return own ?? (c && listed?.def(m)?.def.auth.mode === "oauth" ? { auth: { url: `${c.url.replace(/\/+$/, "")}/c/${m}`, auth_secret: `${CONNECTOR_MODULE}_auth_token` } } : undefined);
}, secret, resolver });
// A listed connection's sign-in or disconnect changes its revision: writes filed under the old account don't run.
const signinApi: typeof signinVia = async (m, method, path, query, body) => {
  // A reconnect saves the new token and replaces the connector's session before it answers: bump first, so a write that was
  // waiting is refused rather than run against the new account under the old revision.
  // (Bumped even when the switch then fails: an approved write refused is the safe side.)
  if (method === "POST" && (path === "/auth/finish" || path === "/auth/disconnect")) {
    listed?.signedIn(m);
    // The connector replaces its session before it answers: the kernel's kept tools/list is the old sign-in's, so it goes.
    try { return await signinVia(m, method, path, query, body); } finally { proxy.signedIn(m); }
  }
  return signinVia(m, method, path, query, body);
};
// The platform's kill switch and offboarding (ops.ts), behind `ops_key` on the admin listener; the runtime seam is compose's here.
const ops = createOps({
  db: records.db, key: () => secret("ops_key"), owner: ownerApi, runtime: hosted?.runtime ?? composeRuntime,
  live: (agent) => (records.db.prepare(`SELECT id FROM jobs WHERE state IN ('admitted', 'running')${agent ? " AND agent = ?" : ""}`).all(...(agent ? [agent] : [])) as { id: string }[]).map((r) => r.id),
  // By the machinery (an empty `by`, as a provider switch stops a job): dispatch retries the interrupted work after the resume.
  stop: (job) => jobs.stopRunning({ job }, ""),
  accounts: { revokeEverything: () => { if (!accounts) throw new Error("accounts are off"); return accounts.revokeEverything(); } },
  signins: () => Object.entries(modulesFile().modules ?? {}).filter(([, m]) => (m as { signin?: unknown }).signin).map(([n]) => n),
  disconnect: async (m) => { const r = await signinApi(m, "POST", "/auth/disconnect", "", "{}"); return { status: r.status }; },
  agents: () => Object.entries(grantsTable().agents ?? {}).filter(([, g]) => !(g as { team?: unknown }).team).map(([id, g]) => ({ id, name: String((g as { key?: string }).key ?? id) })),
  today: () => { const tz = modulesFile().owner?.timezone, day = ownerDay(Date.now(), tz); return { day, month: day.slice(0, 7), start: dayStart(day, tz) }; },
  log,
});
// A job's precheck (`aidenhq review`): the write it would file, planned and tiered but never filed, read as the review loop reads
// a record and decided as writes.review decides; `slot` counts the reviewer call against the job's PRECHECKS (jobtools.ts).
async function precheck(who: Parameters<typeof writes.preview>[0], b: { kind: string; args: unknown }, slot: () => (failure: unknown) => void) {
  const p = await writes.preview(who, b);
  if (p.satisfied !== undefined) return { text: "Nothing to do: the code host says it is already done.", reason: p.satisfied };
  if (p.rec!.tier === 0) return { text: "Tier 0: this write runs without a review." };
  // Filed, it would go as code routes it: to the owner (his veto, autonomy off), or with the verdict only a note for him (tier0).
  if (p.rec!.state === "owner") return { text: "The owner decides this write (his veto on this task, or autonomy off): no review. Nothing was filed." };
  const shadow = [grantsTable().autonomy, p.rec!.cap?.value].some((a) => a === "tier0" || a === "off");
  const v = await reviewLoop.precheck(p.rec!, async (request) => {
    const refund = slot();
    // A call that never reached a reviewer cost nothing: the precheck is the job's again (jobtools.ts decides which failures).
    return (await reviews.request(request).catch((e) => { refund(e); throw e; })) as Verdict;
  });
  const hard = v.decision === "reject" && (v.model === "kernel/code" || (p.rec!.cap?.by === "foreign-authority" && grantsTable().autonomy === "full"));
  const said = v.decision === "approve" ? "would approve it" : v.decision === "reject" ? "would reject it" : v.code === "owner_veto" ? "would leave it to the owner (their veto on this task)" : shadow ? "couldn't finish (a filed write is tried once more, then goes to the owner, since autonomy is below full)" : "couldn't finish (a filed write is tried once more, then approved)";
  const why = p.rec!.cap?.by === "foreign-authority" ? "It brings authority only the owner grants" : "Autonomy is below full";
  const note = shadow && !hard && v.code !== "reviewer_failed" && v.code !== "owner_veto" ? ` ${why}, so filed, its verdict would be a note and the owner decides.` : "";
  return { decision: v.decision, text: `${v.model === "kernel/code" ? "The kernel's own rules" : `The AI reviewer (${v.model})`} ${said}.${note} Nothing was filed.`, reason: v.reason };
}
// Sharing a local module (module-share.ts): the preview, and the owner's board save filed as his own github.publish_module.
const sharing = createSharing({
  instanceDir, configDir, instanceRepo: () => repos().instance, secrets: () => vaultValues(secretsDir),
  memory: () => memory.list().flatMap(({ key }) => memory.read(key).doc.facts.map((f) => f.fact)),
  tip: (b) => codehost.publishTip(b), ownerTask: settingsChange.ownerTask,
  filed: (task) => records.list(["review", "owner", "approved", "claimed", "done", "failed", "rejected", "stale", "cancelled", "unknown"], 50, { task, kinds: ["github.publish_module"] }).length > 0,
  file: (args, task, owner) => writes.fileKernel("github.publish_module", { args, task, requester: SETTINGS, owner }),
});
// The release train's compile preflight (compile-check.ts): a product commit, compiled against the instance's main with that
// target's own staged compiler, before the train files a pin bump to it. Read-only; it answers the apply's own check.
// A local module's app service image (apps-mcp's deploy of an app compiled `source: instance`): built in a build box from the
// instance at that app's pin, never on the host. Only the app's own context at its own pin; one build at a time.
// One at a time, never queued: a second request while one builds is a 503 its deploy retries on its next tick, so no request
// waits longer than one build (a busy box's hour, then its 30 minutes) and outlives apps-mcp's own deadline.
let appBuilding = false;
const appBuild = async (b: Record<string, unknown>) => {
  const apps = (YAML.parse(readFileSync(path.join(configDir, "apps.modules.yaml"), "utf8")) as { apps?: unknown } | null)?.apps;
  const a = appBuildOf(b, (Array.isArray(apps) ? apps : []) as never, (commit, pin) => { try { execFileSync("git", ["-C", instanceDir, "merge-base", "--is-ancestor", commit, pin], { stdio: "ignore" }); return true; } catch { return false; } });
  if (appBuilding) throw Object.assign(new Error("another app build is running; try again shortly"), { status: 503 });
  appBuilding = true;
  try {
    const image = await ensureContextImage({ module: a.module, service: a.service, context: a.context, builder: BUILDER_IMAGE }, {
      instanceDir, commit: a.commit, workDir: sandbox.workDir, store: path.join(dataDir, "kernel", "local-images"),
      call: launcherClient(launcherUrl, () => secret("launcher_kernel_key")), docker: dockerRun, log,
    }).catch((e: Error & { build?: boolean }) => { throw Object.assign(e, { status: e.build ? 422 : 503 }); });
    return { image };
  } finally {
    appBuilding = false;
  }
};
// Hosted: apps-mcp sends the context itself and Cloud Build builds it (backplane PUT /v1/builds/context). Builds run side by side.
const appContext = hostedRuntime(env) ? async (o: { module: string; app: string; service: string; body: NodeJS.ReadableStream }) => {
  mkdirSync(sandbox.workDir, { recursive: true });
  const dir = mkdtempSync(path.join(sandbox.workDir, "ctx-"));
  try {
    const service = appService(o.app, o.service, (m) => { throw Object.assign(new Error(m), { status: 400 }); });
    await untarCapped(o.body, dir, 512 * 1024 ** 2);
    linksStayInside(dir);
    const image = await ensureUploadedImage({ module: o.module, service, dir, builder: HOSTED_BUILDER }, {
      instanceDir, commit: "", workDir: sandbox.workDir, store: path.join(dataDir, "kernel", "local-images"), call: noBox, docker: noBox, remote: remoteBuilder(env), log,
    });
    return { image };
  } catch (e) {
    throw (e as { build?: boolean }).build ? Object.assign(e as Error, { status: 422 }) : e;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} : undefined;
const compileCheck = createCompileCheck({
  repo, main: () => checkoutMain(instanceDir)([]), tree: checkoutTree(instanceDir),
  inputs: { configDir, dataDir, secretsDir: env("AIDENHQ_SECRETS_DIR", "") },
  // Where ops/lib/bun.sh keeps the pinned Bun (the apply's own): the kernel's unit PATH doesn't carry it.
  bunHome: process.env.XDG_DATA_HOME || path.join(process.env.HOME ?? "/root", ".local/share"),
  // Bun's install cache, so a check on an offline host reuses what the last real apply downloaded (never the vault or home).
  cache: path.join(process.env.HOME ?? "/root", ".bun/install/cache"), log,
});
const answers = createAnswers({ db: records.db, states: taskStates });
// The owner's connections from the form: Test, Refresh, and his save or removal as his own record (listed-connections.ts).
const connectionsApi: ConnectionsApi = {
  served: () => listed!.served(),
  list: () => listed!.list(),
  test: (b) => listed!.test((b ?? {}) as Record<string, unknown>),
  refresh: (b) => {
    const name = String((b as { name?: unknown } | undefined)?.name ?? "");
    // A changed schema (same name) is switched off and the revision bumped once the vendor's list came through: a write filed
    // under the old one won't run, and the tool dispatches again only when the owner saves it.
    return listed!.refresh(name, (tools) => listed!.changed(name, tools));
  },
  change: async (body, remove) => {
    const b = (body ?? {}) as Record<string, unknown>;
    const { account } = await settingsChange.ownerTask(b.task, b.credential);
    if (!account) throw Object.assign(new Error("a connection change is the owner's own: sign in on the board"), { status: 401 });
    const args = listed!.prepare(b, remove);
    const filed = await writes.fileKernel(LISTED_KIND, { args, task: String(b.task), requester: CONNECTION_CHANGE, owner: { account, via: "board" } });
    const r = await writes.wait(filed.id, 30_000);
    // No outcome yet: the record still runs and the connection may change, so this is not "not saved" (the board says unknown
    // for a 5xx); a record that ran and refused says why, and nothing changed.
    if (!r.outcome) throw Object.assign(new Error(`the ${String(args.name)} change is still running; check it in a moment`), { status: 504 });
    if (!r.outcome.ok) throw Object.assign(new Error(r.outcome.text), { status: 409 });
    if (!remove) listed!.confirmed(String(args.name));
    return { record: filed.id, revision: listed!.def(String(args.name))?.revision ?? 0 };
  },
};
// as: a module's compiled jobtools declaration (modules.json), and the two control-plane handlers (cp.ts) as the backplane's route type
const backplane = createBackplane({ appPrincipal, connectionsApi, stateSecrets: (m, n, t) => secretStore.saveState(m, n, t), boardOrigin: () => boardOrigins[0] ?? "", delegates: (id) => delegateIds(grantsTable().agents, id, appOwners), switching: () => providerSwitch.switching(), activeProvider: () => gw.provider().provider, summon, projects, answers, compileCheck, escalateRoute: escalate.route, appBuild, appContext, idle, memory, sharing, boardApi: moduleBoardApi, signinApi, views: createViews({ connections, asserter, resolver, secret }), facts, repos: codehostRepos, healthProbe, settingsChange, validate: moduleValidate, routing, events, gateUrl: env("AIDENHQ_GATE_URL", "http://127.0.0.1:3130"), connectionHealth, connectionState, signedIn: (m) => proxy.signedIn(m), healthKey: () => secret("health_probe_key"), codehost: codehost.op, checks, checkJobs, lane, whoami, asserter, grantsFile: grantsTable, log, writes, records, channels, brake, notify, owner: ownerApi, ownerRaw: (p) => cpApi(p), modules: modulesFile, boardKey: () => secret("gateway_board_key"), reviews, reviewerKey: () => secret("reviewer_key"), jobs, admission, outcomes, wakes, tasks: moduleTasks, work, flow, taskStates, graderToken, eventsKey: () => secret("paperclip_events_key"), jobTools, moduleTool: createModuleTool({ db: records.db, whoami, asserter, resolver, secret, log, decl: (m) => (modulesFile().modules?.[m] as { jobtools?: ModuleJobToolsDecl } | undefined)?.jobtools }), precheck, repoBundle: (module: string, repo: string, head?: string) => codehost.ask(module, "bundle", { repo, ref: head ?? "HEAD" }), repoSnapshot: (module: string, repo: string, ref: string) => codehost.ask(module, "snapshot", { repo, ref }), appToken: codehost.appToken, securityPrs, advisories: advisories.list, testSessions: () => accounts?.test, accounts: createAuthApi({ accounts: () => accounts, whoami, boardKey: () => secret("gateway_board_key"), modelReady: () => ({ ...model.status(), provider: model.signin(model.current())?.label ?? model.current() }), modelProvider, modelPicks: (want) => model.setPicks(want), operatorKey: () => secret(OPERATOR_KEY), secrets: moduleSecrets, decide: channels.decideCard, update: (to, by) => updates.requestMain(to, by), validate: moduleValidate }), proxy: (req, res, c) => proxy(req, res, c!), cp: createCp({ db: records.db, frozen: freeze.frozen, sawn: (id) => jobs.sawn(id), selfFinished: (id, mark) => jobs.selfFinished(id, mark), projects, appOwners: () => appOwners(), asserter, whoami, plugin, once: outcomes.once, agentKey: (id) => secret(`paperclip-agents/${id}`), grants: () => grantsTable().agents ?? {}, apps: appGrants, fleetIssues: () => String(grantsTable().fleet_issues ?? ""), controlUrl, checks, observe: wakes.observe, facts, log }) as never, boardCp: createBoardCp({ controlUrl, key: () => secret("paperclip_board_key"), fetch: ownerFetch, observe: wakes.observe, reopened: (id) => idle.reopened(id), facts, log, ownerFiled: (id) => void records.db.prepare("INSERT OR IGNORE INTO task_filers (task, filer) VALUES (?, 'owner')").run(id) }) as never });
// The admin listener's accounts (data/kernel/auth/auth.db) and pages. Accounts not moved yet, or a malformed URL setting: the
// listener refuses while every other part of the kernel serves.
const urlOf = (v: string) => { try { return v ? new URL(v) : undefined; } catch { log("ignoring a malformed URL setting", { value: v.slice(0, 100) }); return undefined; } };
const adminUrl = urlOf(env("AIDENHQ_ADMIN_URL", ""));
const boardUrl = urlOf(env("BOARD_LAN_URL", ""));
// The front door's name with and without its port (proxies differ in the Host they pass on).
const loopback = env("AIDENHQ_ADMIN_HOSTS", "localhost:3120,127.0.0.1:3120").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
const adminHosts = [...loopback, ...(adminUrl ? [adminUrl.host, adminUrl.hostname] : [])];
const adminOrigins = [...loopback.map((h) => `http://${h}`), ...(adminUrl ? [adminUrl.origin] : [])];
// The sign-in listener's own Host names (the gate calls it at 127.0.0.1:3129), and shared apps' config (scripts/edge.ts).
const signinHosts = env("AIDENHQ_SIGNIN_HOSTS", "127.0.0.1:3129,localhost:3129").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
const gateFile = path.join(configDir, "gate.json");
const gateInfo = () => readGate(gateFile, path.join(dataDir, "previews", "doors.json")); // apps-mcp's doors file (compose.yaml)
const accountLog = { info: (o: object, m: string) => log(m, o as never), warn: (o: object, m: string) => log(m, o as never), error: (o: object, m: string) => log(m, o as never) };
// apps-mcp's internal API (the apps-platform module's service), with its internal token: a shared app's manifest.
/** apps-mcp's listing of every app (its owner and declared actions among the rest). */
const appListing = async (): Promise<{ name: string; owner?: string; actions?: { name: string; inputs: string[]; does: string }[] }[]> => {
  const t = await resolver.resolve(`${env("AIDENHQ_APPS_INTERNAL_URL", "http://apps-mcp:8090")}/internal/apps`);
  const r = await fetch(`http://${t.host}:${t.port}${t.path}`, { headers: { authorization: `Bearer ${secret("apps_internal_token")}` }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`apps-mcp answered ${r.status}`);
  return (await r.json()) as never;
};
const appOwners = async (): Promise<string[]> => (await appListing()).flatMap((a) => (a.owner ? [a.owner] : []));
const manifest = async (app: string): Promise<Manifest> => {
  const t = await resolver.resolve(`${env("AIDENHQ_APPS_INTERNAL_URL", "http://apps-mcp:8090")}/internal/apps/${encodeURIComponent(app)}/manifest`);
  const r = await fetch(`http://${t.host}:${t.port}${t.path}`, { headers: { authorization: `Bearer ${secret("apps_internal_token")}` }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`apps-mcp answered ${r.status}`);
  return (await r.json()) as Manifest;
};
// The board's origins: its front door (BOARD_LAN_URL) and its loopback addresses (the SSH tunnel, local mode).
const boardOrigins = env("AIDENHQ_BOARD_ORIGINS", [boardUrl?.origin, "http://localhost:3121", "http://127.0.0.1:3121"].filter(Boolean).join(",")).split(",").map((o) => o.trim()).filter(Boolean);
const ttl = Number(env("AIDENHQ_LINK_TTL_HOURS", ""));
// compile's config/exposure (settings.exposure): cloudflare makes the admin listener believe CF-Connecting-IP from cloudflared on loopback.
const exposureNow = () => { try { return readFileSync(path.join(configDir, "exposure"), "utf8").trim(); } catch { return ""; } };
const accounts = await import("./accounts.ts").then((a) => a.openAccounts({
  dataDir, hosts: [...adminHosts, ...signinHosts], origins: adminUrl ? [adminUrl.origin] : [], ...(adminUrl ? { adminUrl: adminUrl.origin } : {}), boardUrl: boardOrigins[0],
  edgeSecret: () => secret("edge_board_secret"), cloudflare: exposureNow() === "cloudflare", gateSecret: () => secret("gate_board_secret"), gate: gateInfo,
  // The gate's account map (compile makes it with settings.edge); without shared apps (no config/gate.json) there's no gate to tell.
  gateAccountsFile: path.join(dataDir, "gate", "accounts.json"),
  ...(ttl > 0 ? { linkTtlHours: ttl } : {}), // settings.owner_email (compile writes it to config/kernel/modules.json): the only email setup makes the owner's account.
  ownerEmail: () => modulesFile().owner?.email,
  ownerName: () => modulesFile().owner?.name,
  loginMode: () => (modulesFile().login ? "oidc" : "accounts"),
  notify: toOwner("done"), manifest, appNames: async () => { try { return Object.keys(JSON.parse(readFileSync(path.join(dataDir, "previews", "apps.json"), "utf8")) ?? {}); } catch { return []; } }, // ignore: no apps file yet is no running app
  // The app intake (app-access.ts): an access request's `app.request` event wakes the App builder's routine, a feedback item's
  // `app.feedback` the app's owning agent's (its module subscribes); asks and actions go onto the app task for its owning agent's
  // fast lane (lane.ts). A log still activating (503) or behind (429) is retried for about half a minute; the id makes a retry safe.
  intake: {
    requested: (app, id, kind) => void (async () => {
      for (let wait = 1000; ; wait *= 2) {
        try { await events.ingest("apps-platform", { events: [{ connection: "apps", kind: kind === "access" ? "app.request" : "app.feedback", resource: app, id: `request:${id}` }] }); return; }
        catch (e) {
          const retry = e instanceof EventsError && (e.status === 429 || e.status === 503) && wait < 16_000;
          if (!retry) return log("app request event not logged; the agent finds the item on its next run", { app, id, err: String((e as Error).message).slice(0, 200) });
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    })(),
    askable: (app) => lane.askable(app),
    actionOf: async (app, name) => (await appListing()).find((a) => a.name === app)?.actions?.find((x) => x.name === name),
    asked: (a) => lane.ask(a),
  },
  // The canary sessions' task read: a task as the control plane has it now, for the mint's and check's own assignment test.
  task: async (id: string) => {
    // A task gone (404) is closed; any other failed read throws, so a control-plane blip never reads as "closed" and never
    // ends a live test session (test-session.ts keeps it on a failed lookup).
    const r = await ownerApi("GET", `/api/issues/${encodeURIComponent(id)}`);
    if (r.status === 404) return undefined;
    if (r.status !== 200) throw new Error(`control plane GET task ${id} → ${r.status}`);
    const i = r.json as { id?: string; identifier?: string; status?: string; assigneeAgentId?: string | null };
    return typeof i?.id === "string" ? { id: i.id, identifier: i.identifier ?? null, status: i.status, assigneeAgentId: i.assigneeAgentId ?? null } : undefined;
  },
  log: accountLog,
}))
  .catch((e: Error) => (log("accounts off", { err: e.message }), undefined));
if (accounts) {
  // Apps come and go with applies (config/gate.json): a removed app's rows leave the gate's map within a minute; manifests
  // refresh, undelivered request wakes and a failed write retry on the same beat.
  void accounts.syncGate();
  every(() => void accounts.syncGate(), 60_000);
  // A test-user session ends with its task (and never outlives the setting): the sweep reads each open task once a minute.
  loop("test session sweep", () => accounts.test.sweep(), 60_000);
}
// The board's origins are the module UI origins a session may be handed to (/auth/handoff).
const uiOrigins = () => Object.fromEntries(boardOrigins.map((o) => [o, "board"]));
// Code review's optional GitHub App (github-app.ts), made from the admin pages while the github module is on: its id and key go
// into that module's own vault dir, which its process reads at /state.
const githubVault = path.join(secretsDir, "modules", "github");
// Read at each request (a getter below), so the first compile turning github on (hosted bootstrap) needs no restart.
const githubAppMade = {
  name: () => { const i = /^([a-z0-9-]+)\.aidenhq\.ai$/.exec(String(modulesFile().commit_domain ?? ""))?.[1]; return `AidenHQ review${i ? ` ${i}` : ""}`.slice(0, 34); },
  ready: () => existsSync(path.join(githubVault, "github-app", "key.pem")),
  convert: (code: string) => convertGithubApp(code),
  save: (app: MadeApp) => saveGithubApp(app, githubVault),
  remove: () => removeGithubApp(githubVault),
};
const githubApp = () => (Object.hasOwn(modulesFile().modules ?? {}, "github") ? githubAppMade : undefined);
// settings.login oidc (compile writes it to config/kernel/modules.json): the identity provider signs the owner in.
// Read at each use, so a login set by the first compile (hosted bootstrap) works without a restart; one Oidc per setting.
// The platform's offboarded state (ops routes) joins here as `offboarded:` once it exists.
let oidcMade: { key: string; oidc: ReturnType<typeof createOidc> } | undefined;
const oidc = accounts ? () => {
  const login = modulesFile().login;
  if (!login) return undefined;
  const key = JSON.stringify(login);
  if (oidcMade?.key !== key) oidcMade = { key, oidc: createOidc({ issuer: login.issuer, clientId: login.client_id, ownerSubject: login.owner_subject, redirectUri: login.redirect_uri, origin: adminUrl?.origin ?? "", relayKey: () => secret("relay_key"), secret: () => secret("oidc_client_secret"), requireMfa: () => login.require_mfa !== false, signIn: (who, req) => accounts.signInOidc(req, who) }) };
  return oidcMade.oidc;
} : undefined;
const admin = accounts && createAdmin({ ...(hosted ? { ready: hostedReady(sandbox.secretsDir, () => applyHost.generations()) } : {}), accounts, ...(oidc ? { oidc } : {}), firstRun, model, get githubApp() { return githubApp(); }, uiOrigins, updates, doorSource: () => doorSource(gateInfo()), boardUrl: () => boardOrigins[0], ownerMessage: async (b) => ({ task: (await channels.ownerMessageAs("web", b, () => chiefOfStaff(grantsTable().agents))).task! }), owner: ownerApi, hosts: () => adminHosts, origins: () => adminOrigins, frameOrigins: () => boardOrigins, log });

// Claimed records a restart left without an outcome: their executors say how they went (never replayed). Executors may
// still be starting at boot, so once, a minute in.
// Run once the previous kernel has exited (afterPrevious: it finishes what it was executing), and only on records it claimed.
// Once the previous kernel has exited and a minute in (executors may still be starting at boot), then every 10 minutes while
// an executor's status couldn't be read (writes.ts reconcile: an hour, then unknown).
const reconcile = () => void writes.reconcile(undefined, new Date(started).toISOString(), freeze.frozen()).then((u) => u.length && log("records left unknown", { records: u }), (e: Error) => log("reconcile failed", { err: e.message }));
// Not gated by the freeze: frozen, it only settles claimed writes from their executors' status, so the cutover's wait ends.
afterPrevious(() => { timers.push(setTimeout(reconcile, 60_000).unref(), setInterval(reconcile, 10 * 60_000).unref()); });
// Approved records not yet run (a restart between the decision and the claim, a check that failed transiently): every minute.
every(() => writes.retryApproved(), 60_000);
once(() => writes.retryApproved(), 60_000);
// Open records past their 7 days are cancelled here, not on a read of the lists (records.ts expire).
const expireRecords = () => { try { records.expire(); } catch (e) { log("records expiry failed", { err: errText(e) }); } };
every(expireRecords, 60_000);
once(expireRecords, 5_000);

// The model providers (config/providers.json, the modules' providers.models): each module's adapter, the default one first.
const adapters = await loadAdapters(path.join(configDir, "providers.json"), repo, providerDeps);
const gw = createGateway({
  dbFile: path.join(dataDir, "kernel", "kernel.db"),
  stateFile: path.join(dataDir, "kernel", "provider.json"),
  adapters,
  // A plan limit that cleared, or a sign-in that came back: parked tasks go again (wakes for the jobs the pause cut off).
  onUnpause: (was) => { log("model provider unpaused: parked work goes again at dispatch's next tick"); if (was.kind !== "switch") wakeCutOff(Date.parse(was.at)); },
  legacyDbFile: path.join(dataDir, "gateway", "usage.db"), // the old ledger: merged in at every start while it is there
  grantsFile,
  settingsFile: path.join(configDir, "gateway.json"),
  // The instance App's bot login, read from GitHub by the code host (its PRs are a member's in the CI tier).
  appLogin: () => codehost.appLogin(),
  asCaller: createAsCaller({ whoami, connections, asserter, log }), // a module's model calls for its caller (cp.ts)
  secret,
  paperclipUrl: controlUrl,
  // Past a spend limit (no model call: the owner's notice path); past a task's cap, whoever asked for the task hears it.
  notifyOwner: (text) => toOwner("alert")(text),
  tellDelegator: async (task, text) => {
    const issue = await issueOf(task);
    const asked = requestedParentOf(issue);
    if (asked && (await wakeNotice(ownerApi, asked, `**${issue?.identifier ?? task}:** ${text}`).catch(() => "retry")) === "posted") return;
    toOwner("alert")(`${issue?.identifier ?? task}: ${text}`);
  },
  jobLive: (id) => ["admitted", "running"].includes(String(admittedJob(records.db, id)?.state)),
  jobProfile: (id) => admittedJob(records.db, id)?.authority?.profile,
  log,
});
meterGateway = { hold: gw.hold, settleHold: gw.settleHold, charge: gw.charge, classify: (text) => gw.adapter().classify(0, text), pause: gw.pause };
// Running jobs are adopted only now, with the meter's gateway up (all of start-up above runs without an await, so nothing starts or
// stops a job before this): a run that ended or finished a turn while no kernel followed it settles its hold and, on a vendor
// error, pauses the provider (boxes.ts tend's sweep settles the holds of jobs that ended with none settled).
jobs.adopt();
// Hosted: the first start's setup (kube/bootstrap.ts), in the background while the kernel serves.
hosted?.bootstrap(dataDir);
providerSwitch.recover(); // a switch that died with its kernel left a pause nothing probes
// The previous kernel's check runs are its own until it has exited (it hands their box runs on as it drains); then this one
// follows those again to their end, and what never reached its box is lost. Asked only after the gateway exists: with no
// previous kernel alive afterPrevious runs at once, and a lost run's cost is read from the gateway (spent).
afterPrevious(() => void checkJobs.recover().catch((e) => log("WARNING: adopted checks failed outside their own handling", { err: errText(e) })));
// Retention (retention.ts): finished rows lose their big text after 14 days, Paperclip prunes its runs; ten minutes after start, then daily.
const retention = createRetention({ db: records.db, log, stopping: () => draining, ...(hosted ? { exec: { run: kubeRun, runSync: kubeRunSync } } : {}) });
afterPrevious(() => { once(() => void retention.run(), 10 * 60_000); every(() => void retention.run(), 864e5); });

// host:port pairs. Each binds on its own: the backplane address exists only once compose is up, so a failed bind is retried
// (backoff up to a minute) while the others keep serving (a draining kernel's ports included). One process owns a port at a
// time: never SO_REUSEPORT, which would let any process of this user take a share of the model calls and their credentials.
const servers: http.Server[] = [];
function listen(addr: string, ci = false, handler: http.RequestListener = (req, res) => (ops.offboarded() ? void res.writeHead(403, { "content-type": "text/plain" }).end("this instance is offboarded") : gw.handle(req, res, { ci }))) {
  const i = addr.lastIndexOf(":");
  const server = http.createServer(handler);
  servers.push(server);
  // A model stream can run for many minutes (requestTimeout covers receiving the request, not the answer). The CI listener
  // faces jobs that run untrusted code: a request must arrive within a minute, and few connections at once.
  server.requestTimeout = ci ? 60_000 : 0;
  if (ci) server.maxConnections = 32;
  let wait = 1000;
  const bind = () => { if (!draining) server.listen(Number(addr.slice(i + 1)), addr.slice(0, i)); };
  server.on("listening", () => { wait = 1000; log("listening", { addr }); });
  server.on("error", (e) => {
    log("listen failed; retrying", { addr, err: e.message, inMs: wait });
    opsEvent("error", { component: "listen", code: (e as NodeJS.ErrnoException).code ?? "listen" });
    setTimeout(bind, wait);
    wait = Math.min(wait * 2, 60_000);
  });
  bind();
}
for (const addr of env("AIDENHQ_GATEWAY_LISTEN", "127.0.0.1:8201,10.231.0.1:8201").split(",").map((s) => s.trim()).filter(Boolean)) listen(addr);
// The backplane listener: containers on the backplane reach it (Codex in the control plane, modules); jobs never do.
// An offboarded instance answers modules and channels nothing (a paired channel could otherwise still speak as the owner), except a module's state save (ops.ts offboardedAllows): a disconnect saves before it revokes.
// Hosted: the code host reads job bundles here (kube/files.ts serveBundle).
const backplaneHandler: http.RequestListener = (req, res) => void backplane(req, res);
listen(backplaneAddr, false, (req, res) => (ops.offboarded() && !offboardedAllows(req.method, req.url) ? void res.writeHead(403, { "content-type": "text/plain" }).end("this instance is offboarded") : hosted ? void hosted.files.serveBundle(req, res).then((hit) => { if (!hit) backplaneHandler(req, res); }) : backplaneHandler(req, res)));
// Hosted: the launcher the Claude adapter asks to start its box (AIDENHQ_LAUNCHER_URL, the chart points it here) is this process, on loopback.
if (hosted) listen("127.0.0.1:8199", false, (req, res) => void (req.method === "POST" && req.url === "/claude/start" ? hosted.computers.call("/claude/start", {}).then((j) => [200, j] as const, (e: Error & { status?: number }) => [e.status ?? 500, { error: e.message }] as const) : Promise.resolve([404, { error: "not found" }] as const)).then(([code, j]) => sendJson(res, code, j)));
// Hosted: what a job pod reaches (kube/box.ts), on the one port the chart's network policy opens to job pods.
if (hosted) listen(env("AIDENHQ_BOX_LISTEN", "0.0.0.0:8200"), false, (req, res) => (ops.offboarded() ? void res.writeHead(403, { "content-type": "text/plain" }).end("this instance is offboarded") : boxListener({ gateway: (q, r) => gw.handle(q, r, { ci: false }), backplane: backplaneHandler, files: hosted.files })(req, res)));

// The admin listener: loopback only; the front door reaches it there.
// The ops routes come first (they answer with accounts off, and while offboarded); nothing else answers an offboarded instance.
const adminHandler: http.RequestListener = admin ?? ((_req, res) => void res.writeHead(503, { "content-type": "text/plain" }).end("accounts are off: see the kernel's log"));
listen(env("AIDENHQ_KERNEL_ADMIN", "127.0.0.1:3120"), false, (req, res) => void ops.handle(req, res).then((done) => {
  if (done) return;
  // The probes stay answerable (an offboarded pod that reads unready leaves the Service, and its ops routes with it).
  if (ops.offboarded() && !/^\/(healthz|readyz)(\?|$)/.test(String(req.url ?? ""))) return void res.writeHead(403, { "content-type": "text/plain" }).end("this instance is offboarded");
  adminHandler(req, res);
}).catch((e: Error) => { log("ops route failed", { err: errText(e) }); if (!res.headersSent) res.writeHead(500).end(); }));

// The sign-in listener: loopback only; the gate (host network) reaches it there with its secret.
const signinHandler: http.RequestListener = accounts ? createSignin({ accounts, hosts: signinHosts, gate: gateInfo, log: accountLog }) : ((_req, res) => void res.writeHead(503, { "content-type": "text/plain" }).end("accounts are off: see the kernel's log"));
listen(env("AIDENHQ_KERNEL_SIGNIN", "127.0.0.1:3129"), false, (req, res) => (ops.offboarded() ? void res.writeHead(403, { "content-type": "text/plain" }).end("this instance is offboarded") : signinHandler(req, res)));

// The metrics scrape (ops-events.ts), only where the platform asks for one. It is bearer `metrics_token` by default, so a listener an
// operator set up by hand (AIDENHQ_METRICS_LISTEN in the environment) keeps the auth it was documented with. Hosted, the chart sets
// AIDENHQ_METRICS_NO_AUTH: its NetworkPolicy admits the platform's scraper alone and the series are content-free, so it carries no token.
const metricsAddr = env("AIDENHQ_METRICS_LISTEN", "");
const lastGeneration = () => { const g = work.generations(); return "error" in g ? undefined : g.generations[0]; };
if (metricsAddr) {
  const rows = (sql: string, ...a: (string | number)[]) => records.db.prepare(sql).all(...a) as Record<string, string | number>[];
  const spend = (period: "day" | "month") => { const { day, month } = (() => { const d = ownerDay(Date.now(), zone(modulesFile().owner?.timezone)); return { day: d, month: d.slice(0, 7) }; })(); try { return rows(`SELECT agent_id AS agent, COALESCE(SUM(cost_usd), 0) AS usd FROM calls WHERE agent_id IS NOT NULL AND status NOT IN ('cap_reached', 'reserved') AND ${period === "day" ? "day = ?" : "day >= ?"} GROUP BY agent_id`, period === "day" ? day : `${month}-01`).map((r) => ({ agent: String(r.agent), period, usd: Math.round(Number(r.usd) * 1e4) / 1e4 })); } catch { return []; } };
  const source: MetricsSource = {
    running: () => rows("SELECT agent, COUNT(*) AS n FROM jobs WHERE state IN ('admitted', 'running') GROUP BY agent").map((r) => ({ agent: String(r.agent), n: Number(r.n) })),
    // Finished jobs only: a counter never falls, and a job moving from running to done would make one fall.
    jobs: () => rows("SELECT agent, state, COUNT(*) AS n FROM jobs WHERE state NOT IN ('admitted', 'running') GROUP BY agent, state").map((r) => ({ agent: String(r.agent), state: String(r.state), n: Number(r.n) })),
    spend: () => [...spend("day"), ...spend("month")],
    paused: () => ops.paused(),
    modelState: () => { const k = gw.paused()?.kind; return k === "quota" || k === "auth" ? k : "ready"; },
    applyHealth: () => { const g = lastGeneration(); return g?.health ? (g.health === "good" ? 1 : 0) : undefined; },
  };
  const noAuth = env("AIDENHQ_METRICS_NO_AUTH", "") === "true";
  listen(metricsAddr, false, noAuth ? metricsHandler(source) : metricsHandler(source, () => secret("metrics_token")));
}
// The newest apply generation, as an ops event when it changes (the apply script records it; nothing here applies).
{ let seen: number | null | undefined; every(() => { const g = lastGeneration(); if (g && g.n !== seen) { if (seen !== undefined) opsEvent("apply.generation", { n: g.n ?? undefined, health: g.health ?? undefined }); seen = g.n; } }, 60_000); }
// Started paused (the chart's `paused`, AIDENHQ_PAUSED=true): admission refuses from the first request, and once the previous kernel is
// gone and the control plane answers, the routines and workloads are paused too (retried until it works; a resume ends it for good).
if (ops.startPaused(env("AIDENHQ_PAUSED", "") === "true")) afterPrevious(() => {
  // The next attempt is 30 s after the last one ended, so a slow one never queues behind itself.
  const enforce = () => { if (!draining) ops.enforce().catch((e: Error) => { log("pause not yet enforced; retrying", { err: errText(e) }); const t = setTimeout(enforce, 30_000); t.unref(); timers.push(t); }); };
  enforce();
});
// An apply may add active routines while paused: every five minutes a paused instance holds them again (recorded, so resume restores them).
every(() => { if (ops.paused() && !ops.offboarded()) ops.enforce().catch((e) => log("pause not enforced", { err: errText(e) })); }, 5 * 60_000);
// The apps' listener, on the bridge only apps join (ops/units/aidenhq-apps-tools-net.service lets that bridge reach this port only,
// and nothing else reach it): an app's own calls and records (app-principal.ts). Bound once some app calls connections (checked
// every minute, like CI's); a credential whose app has gone is dropped on the same tick.
// Hosted names its own address (none by default: the pod has no such bridge).
const appsAddr = env("AIDENHQ_APPS_TOOLS_LISTEN", hosted ? "" : "10.231.7.1:3133");
let appsBound = false;
const appsListener = createAppsListener({ principal: appPrincipal, proxy: (req, res, c, as) => proxy(req, res, c, as), record: (id) => records.current(id), log });
const appsCheck = () => {
  try { appPrincipal.prune(); } catch (e) { log("app credentials not pruned", { err: errText(e) }); }
  if (!appsBound && appsAddr && Object.values(appGrants()).some((g) => Object.keys(g?.calls ?? {}).length)) { appsBound = true; listen(appsAddr, false, (req, res) => (ops.offboarded() ? void res.writeHead(403, { "content-type": "text/plain" }).end("this instance is offboarded") : void appsListener(req, res))); }
};
appsCheck();
every(appsCheck, 60_000);
// The CI listener, on the CI runners' bridge address (modules/ci; ops/units/aidenhq-ci-net.service lets that bridge reach this
// port only): CI routes and CI tokens only (lib.ts). Bound once config/gateway.json turns CI on (checked every minute, so
// an apply that enables the ci module needs no restart); a host without the CI network never tries.
const ciAddr = env("AIDENHQ_GATEWAY_CI_LISTEN", "10.231.4.1:8201");
let ciBound = false;
const ciCheck = () => { if (!ciBound && ciAddr && gw.ciEnabled()) { ciBound = true; listen(ciAddr, true); } };
ciCheck();
every(ciCheck, 60_000);

// The monitoring module's metrics (lib.ts metricsText, and the event loop's health below): node-exporter textfiles every 30
// seconds, written only while the module's directory exists. Files, not a route: nothing new listens, and a stale file shows
// the kernel is down.
const textfile = path.join(dataDir, "modules", "monitoring", "textfile");
// The event loop's delay (p99 and max) and utilization over each 30-second window: the histogram starts over at each write.
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
let loopUse = performance.eventLoopUtilization();
const loopText = () => {
  const use = performance.eventLoopUtilization();
  const busy = performance.eventLoopUtilization(use, loopUse).utilization;
  loopUse = use;
  const p99 = loopDelay.percentile(99) / 1e9, max = loopDelay.max / 1e9;
  loopDelay.reset();
  const gauge = (name: string, help: string, v: number) => `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name} ${Math.round(v * 1e4) / 1e4}\n`;
  // Ingest and every read answer 503 while this is 0, so the alert on it needs no other signal.
  return gauge("aidenhq_kernel_event_loop_delay_p99_seconds", "The kernel's event loop delay, 99th percentile over the last 30 seconds.", p99)
    + gauge("aidenhq_kernel_event_loop_delay_max_seconds", "The kernel's longest event loop delay over the last 30 seconds.", max)
    + gauge("aidenhq_kernel_event_loop_utilization", "The share of the last 30 seconds the kernel's event loop was busy.", busy)
    + `# HELP aidenhq_kernel_event_log_active Whether the kernel's event log takes and serves events (1) or refuses them (0).\n# TYPE aidenhq_kernel_event_log_active gauge\naidenhq_kernel_event_log_active ${events.active() ? 1 : 0}\n`;
};
const writeProm = (name: string, text: string) => {
  const tmp = path.join(textfile, `.${name}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, path.join(textfile, name));
};
every(() => {
  const loop = loopText();
  if (!existsSync(textfile)) return;
  try {
    writeProm("gateway.prom", gw.metricsText());
    writeProm("kernel.prom", loop);
  } catch (e) {
    log("metrics write failed", { err: String((e as Error).message).slice(0, 200) });
  }
}, 30_000);

// A restart (ops/run-draining.sh): the next kernel is starting. This one stops its jobs' watchers (offsets saved: the next one adopts
// them), stops following its checks' box runs (the next one follows them from their rows), its timers and its listeners, so
// the next one can bind them; then it serves only the calls it holds (idle connections
// closed, so callers reconnect to the next one) and exits when its model calls, the checks still before or after their box run and the job launches it had in
// flight have finished (a launch that gets its box now gives it back: boxes.ts `stopping`), or at DRAIN_MS (the next kernel settles what
// is left: lib.ts sweep and true-up, afterPrevious above).
drain = () => {
  if (draining) return;
  draining = true;
  const t0 = Date.now();
  log("draining: the next kernel takes new calls; model calls in flight finish here", { inflight: gw.inflight(), jobs: jobs.running() });
  jobs.detach();
  checkJobs.detach();
  stopTending();
  for (const t of timers) clearTimeout(t);
  drainSignal.abort();
  wakes.close(); // events still gathering are the next kernel's poll's
  events.close(); // the next kernel sweeps and wakes the log's readers
  // The ledger's own timers stop now; it closes once the calls it holds and the true-up in flight have settled.
  let truedUp = false;
  void gw.stop().finally(() => { truedUp = true; });
  for (const s of servers) if (s.listening) s.close();
  const done = () => {
    for (const s of servers) s.closeIdleConnections();
    const t = Date.now() - t0;
    if ((gw.inflight() > 0 || !truedUp || wakeWrites > 0 || admission.inflight() > 0 || writes.inflight() > 0 || checkJobs.inflight() > 0 || notices.inflight() || eventsStore.pending().events > 0) && t < DRAIN_MS) return;
    log("drained: exiting", { inflight: gw.inflight(), launches: admission.inflight(), writes: writes.inflight(), wake_writes: wakeWrites, checks: checkJobs.inflight(), notices: notices.inflight(), ms: t });
    if (gw.inflight() === 0 && truedUp) gw.close();
    process.exit(0);
  };
  done();
  setInterval(done, 1000);
};
// Once the kernel is fully up: a release the host's own check prepared is filed, and a filed one's ended record followed, within
// seconds (updates.poll), not at the next pass.
if (selfHosted) every(() => void updates.poll().catch((e) => log("update pass failed", { err: errText(e) })), 2_000);
