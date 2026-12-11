import { createHash } from "node:crypto";
import { z } from "zod";

// The one contract shared by the kernel, the launcher and the in-box runner. Every body that crosses a process boundary
// is parsed with one of these schemas; the types are derived from them.

export const SandboxKind = z.enum(["session", "check", "build", "claude"]);
export type SandboxKind = z.infer<typeof SandboxKind>;

export const RunId = z.string().regex(/^[a-z0-9_-]{1,64}$/, "a run id is 1-64 of [a-z0-9_-]");

export const Limits = z.object({ memoryMb: z.number().int().positive(), cpus: z.number().positive(), pids: z.number().int().positive() }).strict();
export type Limits = z.infer<typeof Limits>;

export const EvidenceName = z.enum(["typecheck", "test", "screenshots"]);
export type EvidenceName = z.infer<typeof EvidenceName>;

// A repo's `.aidenhq/computer.yaml`. Strict, so an unknown key fails loudly with the key named.
export const ComputerYaml = z
  .object({
    setup: z.string().min(1).optional(),
    cache_key: z.array(z.string().min(1)).optional(),
    services: z.array(z.object({ name: z.string().min(1), start: z.string().min(1), ready: z.string().min(1) }).strict()).optional(),
    evidence: z
      .object({
        typecheck: z.string().min(1).optional(),
        test: z.string().min(1).optional(),
        app: z.object({ start: z.string().min(1), url: z.string().min(1), pages: z.array(z.string()).min(1) }).strict().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ComputerYaml = z.infer<typeof ComputerYaml>;

// The setup marker's declaration hash (`<commit> <hash>` in /workspace/.aidenhq-setup): a prebuilt repo image writes it and
// the runner reads it, so setup reruns only when the setup command or its cache-key list changed.
export const setupDecl = (c: ComputerYaml) => createHash("sha1").update(JSON.stringify([c.setup, c.cache_key ?? null])).digest("hex");

// Every evidence name the declaration has. The caller never narrows it.
export const declaredEvidence = (c: ComputerYaml): EvidenceName[] => {
  const e = c.evidence ?? {};
  return EvidenceName.options.filter((n) => (n === "screenshots" ? e.app !== undefined : e[n] !== undefined));
};

const sha = z.string().regex(/^[0-9a-f]{40}$/, "a full commit sha");

// `session.json`, written by the launcher into the run's out folder and read by the runner.
// Anthropic's OAuth access and refresh tokens: a plan session's login is in reach of its shell, so any text kept from a box
// (logs, progress, the result) has them taken out, in the box and again at the kernel.
const OAUTH_TOKEN = /sk-ant-o[a-z]t\d{2}-[A-Za-z0-9_-]+/g;
export const redactTokens = (s: string) => s.replace(OAUTH_TOKEN, "[redacted]");

/** Where a plan session's box sees the claude box's login folder (legacy engine-claude's mount point). */
export const PLAN_LOGIN = "/claude-login";

// Where a coding session's replacement resumes: the session and its checkpoint.
const ResumeFrom = z.object({ sandbox: RunId, checkpoint: z.number().int().nonnegative() }).strict().optional();
// A coding session (ADR 0022): one repo, one branch, its declared evidence.
export const CodeSessionSpec = z
  .object({
    sandbox: RunId,
    mode: z.undefined().optional(),
    repo: z.string().min(1),
    branch: z.string().min(1),
    base: sha,
    also: z.array(z.string().min(1)).max(3),
    prompt: z.string(),
    preamble: z.string(),
    // The launching agent's name, for the commit trailer: commits are never unattributed.
    agent: z.string().min(1),
    harness: z.enum(["codex", "claude"]),
    model: z.string().min(1),
    effort: z.string().min(1),
    models: z.array(z.string().min(1)).min(1),
    skills: z.array(z.string().min(1)),
    // Read at launch from the repo's default-branch head, never from the session's own tree.
    computer: ComputerYaml,
    computerFrom: sha,
    declared: z.array(EvidenceName),
    deadlineAt: z.iso.datetime(),
    resumeFrom: ResumeFrom,
    kernelUrl: z.url(),
    // On the owner's Claude plan (the owner chose Claude as the model provider): the launcher mounts the plan login and the
    // unmodified CLI calls Anthropic itself, held to this budget (legacy engine-claude's --max-budget-usd).
    // `billedUsd`: what Claude Code had already reported for the conversation a continuation resumes (its total runs on).
    plan: z.object({ budgetUsd: z.number().positive(), billedUsd: z.number().nonnegative().optional() }).strict().optional(),
  })
  .strict()
  .refine((s) => !s.plan || s.harness === "claude", { message: "only a Claude Code session runs on the Claude plan", path: ["plan"] })
  .refine((s) => [...s.declared].sort().join() === declaredEvidence(s.computer).sort().join(), {
    message: "declared must be every evidence name computer.yaml declares",
    path: ["declared"],
  });
export type CodeSessionSpec = z.infer<typeof CodeSessionSpec>;

/** The most repos an agent run clones (legacy MAX_CLONES). */
export const AGENT_REPOS_MAX = 5;
/** A repo an agent run may name: `owner/name`, neither part starting with a dot. */
export const AGENT_REPO = /^[\w-][\w.-]{0,99}\/[\w-][\w.-]{0,99}$/;
/** The MCP tool names a harness registered for a thread's first turn: a digest of the sorted, deduplicated names and their count. */
export const ToolCatalog = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/), count: z.number().int().nonnegative() }).strict();
// An agent's own run (ADR 0024): one turn of its harness on the task's thread in its workspace volume, whose tools are its live
// attempt's over MCP. The harness is the one legacy ran on the provider: Codex on OpenRouter and the ChatGPT plan, Claude Code on
// the owner's Claude plan (legacy engine-claude), which calls Anthropic itself on the mounted login, held to `plan.budgetUsd`. `prompt` is the turn input on a resumed thread; `fullPrompt` the first-turn prompt when none resumes (absent: `prompt`).
// `handbook`: the AGENTS.md the kernel froze for the thread. `fresh`: start a new thread. `repos`: the task's named repos, cloned
// (or fetched) under /workspace/<name>. `web`: live web search (legacy's per-agent `web_search`, off for a recipe run that
// doesn't declare it).
const AgentSessionFields = z
  .object({
    sandbox: RunId,
    mode: z.literal("agent"),
    prompt: z.string(),
    fullPrompt: z.string().optional(),
    handbook: z.string(),
    fresh: z.boolean(),
    // Which tools this run's attempt was offered (a digest of their names): a thread resumes only under the set it began with.
    toolSet: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    // The MCP tool names the harness registered for the thread's first turn: a thread resumes only under that catalog, and a run
    // that would serve another starts a fresh thread.
    toolCatalog: ToolCatalog.optional(),
    // The box generation whose listing recorded `toolCatalog` (the kernel writes both onto the row as the box lists its tools).
    toolCatalogGen: z.number().int().positive().optional(),
    // The kernel replaced a box that went away: the thread its volume holds is resumed, never forgotten for `fresh`.
    replaced: z.boolean().optional(),
    repos: z.array(z.string().regex(AGENT_REPO, "owner/name")).max(AGENT_REPOS_MAX),
    // What the kernel has to say before the turn (legacy's "Before you build" push policy): each leads the prompt as a kernel note.
    notes: z.array(z.string().max(2000)).max(AGENT_REPOS_MAX).default([]),
    // Codex's own web search, as legacy's job had it: on unless the agent (`web_search: disabled`) or its recipe turned it off.
    web: z.boolean(),
    agent: z.string().min(1),
    harness: z.enum(["codex", "claude"]),
    model: z.string().min(1),
    // "": the pick names no reasoning effort, and Codex is given none (legacy's adapter).
    effort: z.string(),
    models: z.array(z.string().min(1)).min(1),
    skills: z.array(z.string().min(1)),
    deadlineAt: z.iso.datetime(),
    kernelUrl: z.url(),
    // `billedUsd`: what Claude Code already reported for the thread this run resumes (its running total).
    plan: z.object({ budgetUsd: z.number().positive(), billedUsd: z.number().nonnegative().optional() }).strict().optional(),
  })
  .strict();
const planOnlyClaude = { message: "an agent's Claude Code run is on the Claude plan, and only it", path: ["plan"] };
// Claude Code runs an agent only on the owner's plan, and the plan only runs Claude Code.
export const AgentSessionSpec = AgentSessionFields.refine((s) => (s.harness === "claude") === (s.plan !== undefined), planOnlyClaude);
export type AgentSessionSpec = z.infer<typeof AgentSessionSpec>;

/** The kernel's row keeps an agent run's long texts apart (`core.sandboxes.texts`), so a read of the small `spec` never detoasts them. */
const textsOf = { handbook: true, prompt: true, fullPrompt: true } as const;
/** An agent run's spec as the row's `spec` column holds it (a row from before the split still carries the texts, which parse away). */
const AgentSessionRow = z.object(AgentSessionFields.omit(textsOf).shape);
/** A session's row `spec` without its long texts: what a hot read needs (the mode, the models, the repos). */
export const SessionRow = z.union([CodeSessionSpec, AgentSessionRow]);
export type SessionRow = z.infer<typeof SessionRow>;
/** Why a stored session `spec` is no row its reader takes, field by field (its own variant's words, not the union's). */
export function sessionRowError(spec: unknown): string | undefined {
  const agent = typeof spec === "object" && spec !== null && "mode" in spec && spec.mode === "agent";
  const r = (agent ? AgentSessionRow : CodeSessionSpec).safeParse(spec);
  return r.success ? undefined : r.error.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`).join("; ");
}

/**
 * What the kernel may change on a session's stored `spec` after launch, each field by the spec's own schema; any other key is refused.
 * `patchedSpec` applies one: a patch the row's reader would refuse is never written.
 */
const SessionSpecPatch = {
  agent: z.object({ toolCatalog: AgentSessionFields.shape.toolCatalog, toolCatalogGen: AgentSessionFields.shape.toolCatalogGen, replaced: AgentSessionFields.shape.replaced }).strict(),
  code: z.object({ resumeFrom: ResumeFrom }).strict(),
};
type SessionSpecPatch = z.infer<(typeof SessionSpecPatch)["agent"]> | z.infer<(typeof SessionSpecPatch)["code"]>;
/**
 * The stored spec with `patch` applied: the patch by the fields the kernel may change on that mode's spec (any other key is refused),
 * the result read back as the row's reader reads it. Every other stored key is kept as it is (a row from before its texts moved apart
 * holds them inline). Throws on a patch or a result the reader would refuse, so neither is ever written.
 */
export function patchedSpec(stored: unknown, patch: SessionSpecPatch): Record<string, unknown> {
  const row = z.record(z.string(), z.unknown()).parse(stored);
  const checked = (row["mode"] === "agent" ? SessionSpecPatch.agent : SessionSpecPatch.code).parse(patch);
  const merged = { ...row, ...checked };
  const wrong = sessionRowError(merged);
  if (wrong !== undefined) throw new Error(`the patched session spec would not be read: ${wrong}`);
  return merged;
}

export const SessionSpec = z.union([CodeSessionSpec, AgentSessionSpec]);
export type SessionSpec = z.infer<typeof SessionSpec>;

// A long-running app (the apps platform's, or any caller's). Its run id is `appRunId(name)`; a deploy, a redeploy, a secret
// rotation and a rollback are each a new generation, and a rollback is the previous image digest at the next generation.
const AppName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "an app name is 1-40 of [a-z0-9-]");
export const appRunId = (name: string) => `app-${AppName.parse(name)}`;
// A registry digest (`name@sha256:…`) or a local image id (`sha256:…`, what a `build` run loads): content, never a moving tag.
export const PinnedImage = z.string().regex(/^(?:[a-z0-9][a-z0-9._/:-]*@)?sha256:[0-9a-f]{64}$/, "an image pinned by digest");
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "an environment or secret name");
// A compose service's name: a host name on the app's own network (every service's `--add-host`) and its container's suffix.
export const ServiceName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/, "a service name is 1-63 of [A-Za-z0-9_.-]");
const ContainerPath = z.string().regex(/^\/[A-Za-z0-9._/-]{0,200}$/).refine((t) => !t.split("/").includes(".."), "a plain path");
// A compose volume: a named one (the Docker volume `<run id>_<name>`, legacy compose's own name, kept across generations and
// removed with the app) or, with no name, an anonymous one of the container's own.
export const AppVolume = z.strictObject({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/).optional(), target: ContainerPath, readOnly: z.literal(true).optional() });
export type AppVolume = z.infer<typeof AppVolume>;
// The compose file's container settings (legacy ran each service as written): a read-only root with tmpfs mounts, the
// command and entrypoint after the image (an empty entrypoint clears the image's), the user and working directory, volumes.
const Settings = {
  readOnly: z.literal(true).optional(),
  tmpfs: z.array(z.string().regex(/^\/[A-Za-z0-9._/-]{0,200}(:(rw|ro|nosuid|nodev|noexec|size=[0-9]+[kmg]?|mode=[0-7]{3,4})(,(rw|ro|nosuid|nodev|noexec|size=[0-9]+[kmg]?|mode=[0-7]{3,4}))*)?$/).refine((t) => !t.split(":")[0]?.split("/").includes(".."), "a plain path")).max(8).optional(),
  command: z.array(z.string().max(4096)).max(256).optional(),
  entrypoint: z.array(z.string().max(4096)).max(256).optional(),
  user: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,31})?$/).optional(),
  workdir: ContainerPath.optional(),
  volumes: z.array(AppVolume).max(16).optional(),
};
// Another service of a multi-service app (a worker, a cache, a database): its own container of the generation, on the app's
// network only, with the app's limits, capabilities, isolation and secrets. `restart` is the file's (compose's default: no);
// `late`: it depends on the main service, so it starts after it; `needs`: the services it depends on being healthy (by their
// own healthcheck; the main service by answering on its port) or having finished well, waited for before it starts;
// `health`: its compose healthcheck.
export const Duration = z.string().regex(/^([0-9]{1,6}(ns|us|ms|s|m|h))+$/, "a duration like 10s or 1m30s");
// `cmd` null turns the image's healthcheck off; absent keeps the image's own command with these timings.
const Needs = z.array(z.strictObject({ service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/), condition: z.enum(["healthy", "completed"]) })).max(8);
export const AppHealthcheck = z.strictObject({ cmd: z.string().min(1).max(4096).nullable().optional(), interval: Duration.optional(), timeout: Duration.optional(), retries: z.number().int().min(0).max(1000).optional(), startPeriod: Duration.optional() });
export type AppHealthcheck = z.infer<typeof AppHealthcheck>;
export const AppService = z.strictObject({
  name: ServiceName,
  image: PinnedImage,
  env: z.record(EnvName, z.string()),
  ...Settings,
  restart: z.string().regex(/^(no|always|unless-stopped|on-failure(:[0-9]{1,3})?)$/).optional(),
  late: z.literal(true).optional(),
  needs: Needs.optional(),
  health: AppHealthcheck.optional(),
});
export type AppService = z.infer<typeof AppService>;
// An app network's container addresses (appnet.ts) hold one generation's services and the page renders that join it.
export const APP_SERVICES_MAX = 5;
export const AppSpec = z
  .object({
    image: PinnedImage,
    // The port the app listens on inside its container, and the path on it that answers 2xx when the app is healthy.
    port: z.number().int().min(1).max(65535),
    health: z.string().regex(/^\/[\x21-\x7e]*$/, "a path starting with /"),
    limits: Limits,
    // A volume of the app's own at /data, kept across generations and stops; only `remove` deletes it. A new volume takes the
    // image's /data owner and mode, so an image that runs as another user makes /data its own.
    stateful: z.boolean(),
    // Plain settings (visible to anyone who can inspect the container): never a secret.
    env: z.record(EnvName, z.string()),
    // The app's own secrets, AIDENHQ_APP_TOKEN included, read by the caller from the vault: each is the file /run/secrets/<NAME>.
    secrets: z.record(EnvName, z.string()),
    // The latest time (epoch ms) this generation may replace the running one. An image pull that ends later is refused
    // (`too_late`): the image is kept, the running generation untouched, and the next start is quick.
    startBy: z.number().int().positive().optional(),
    // Linux capabilities the app adds back after dropping all (its declaration's `caps`; official and local modules only).
    caps: z.array(z.string().regex(/^[A-Z][A-Z_]{1,31}$/, "a capability name like NET_ADMIN")).max(16).optional(),
    // Runs only under gVisor (its declaration's `isolation: untrusted`, and every third-party module's app): refused without it.
    untrusted: z.boolean().optional(),
    ...Settings,
    // A multi-service app: the main service's own name (the one the gate, health and requests reach) and the others, in the
    // order they start. Every service names every other by its name.
    service: ServiceName.optional(),
    services: z.array(AppService).max(APP_SERVICES_MAX - 1).optional(),
    // `health` answered by another port than `port` (a health listener of its own), or by another service on the app's
    // network (legacy's health alias): the probe goes there.
    healthPort: z.number().int().min(1).max(65535).optional(),
    healthService: ServiceName.optional(),
    // What the main service waits for before it starts (its depends_on conditions), as `AppService.needs`.
    needs: Needs.optional(),
  })
  .strict();
export type AppSpec = z.infer<typeof AppSpec>;

// One app's use of its limits, read once per health look (`docker stats`): CPU as a percent of one core, memory in bytes.
export const AppStats = z.object({ cpu_pct: z.number().nonnegative(), mem_bytes: z.number().nonnegative(), mem_limit_bytes: z.number().nonnegative() }).strict();
export type AppStats = z.infer<typeof AppStats>;

export const AppStatus = z
  .object({
    gen: z.number().int().positive(),
    state: z.enum(["running", "exited", "missing"]),
    // Running, and its health path answered 2xx just now.
    healthy: z.boolean(),
    // How often the restart policy restarted this generation: a climbing count is a crash loop.
    restarts: z.number().int().nonnegative(),
    exitCode: z.number().int().nullable(),
    oom: z.boolean(),
    // `ip:port` on the app's own network, where the gate reaches it; a new generation gets a new address.
    address: z.string().nullable(),
    startedAt: z.string().nullable(),
    // A multi-service app's services one by one (the main first); the fields above are the whole generation's.
    services: z.array(z.strictObject({ name: z.string(), state: z.enum(["running", "exited", "missing"]), restarts: z.number().int().nonnegative(), exitCode: z.number().int().nullable(), oom: z.boolean() })).optional(),
  })
  .strict();
export type AppStatus = z.infer<typeof AppStatus>;

// The deploy port the apps platform runs apps through: the launcher implements it on a host (`launcherApps`), a hosted
// deployer the same. An app reaches the launcher's members (LAUNCHER_APP_MEMBERS: the gate, Postgres) by role name.
export type AppPort = {
  // Idempotent per generation; a higher generation replaces the running one.
  start(name: string, gen: number, spec: AppSpec): Promise<AppStatus>;
  // Stops every generation up to `gen`, keeping its data; `remove` also deletes the container, network, secrets and data.
  stop(name: string, gen: number, o?: { remove?: boolean }): Promise<void>;
  status(name: string): Promise<AppStatus | null>;
  // `ref` pinned by its registry digest and on the deployer's host, so a start never waits on a download: the pinned reference.
  pull(ref: string): Promise<string>;
  // The newest `tail` lines (default 400) of `service`, or of every service of the generation when none is named; `since`: only
  // lines written in the last that many seconds.
  logs(name: string, o?: { service?: string; tail?: number; since?: number }): Promise<string>;
  // A start's verdict failed: generation `from` goes and the generation it replaced (kept stopped by the start) runs again at its
  // own addresses. Refused when nothing is kept, or another generation than `from` runs now.
  restore(name: string, gen: number, from: number): Promise<AppStatus>;
  // Generation `gen` is routed: every older one's containers go (their data and network stay).
  release(name: string, gen: number): Promise<void>;
  // Every running app's CPU and memory, by app name, in one read. A deployer that cannot read them leaves it out.
  stats?(): Promise<Record<string, AppStats>>;
  // `npm run <script>` once inside the running generation `gen`, killed at `timeoutMs`; argv only, no shell. A deployer that
  // cannot run commands in an app leaves it out.
  run?(name: string, gen: number, script: string, timeoutMs: number): Promise<AppRun>;
  // One HTTP request to the running generation `gen`, sent by the deployer from where the app's own network is reached, to the
  // address it inspects itself (never one the caller names).
  request(name: string, gen: number, req: AppRequest, o?: { timeoutMs?: number }): Promise<AppResponse>;
};
// What the kernel sends an app (`app_query`, `app_api`, app_check's schema probe) and what comes back, its body capped. The request
// carries the caller's own time budget (an app that commits a write and answers late is still answered); one that names none (a kernel
// from before the budget was sent) gets this default.
export const APP_REQUEST_TIMEOUT_MS = 30_000;
export const APP_BODY_CAP = 50_000;
// The launcher's limit on one request's JSON envelope, in bytes; the kernel refuses a larger one before sending.
export const APP_REQUEST_MAX = 4 * 1024 * 1024;
export const AppRequest = z
  .object({
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
    // A plain path with its query, always under the app's own origin.
    path: z.string().regex(/^\/(?!\/)[\x21-\x7e]*$/, "a path starting with a single /").max(2000),
    headers: z.record(z.string().regex(/^[a-z0-9-]{1,64}$/), z.string().max(8192)).refine((h) => Object.keys(h).length <= 8, "at most 8 headers"),
    body: z.string().max(1024 * 1024).optional(),
  })
  .strict();
export type AppRequest = z.infer<typeof AppRequest>;
export const AppResponse = z.object({ status: z.number().int(), headers: z.record(z.string(), z.union([z.string(), z.array(z.string())])), body: z.string(), cut: z.literal(true).optional(), interrupted: z.literal(true).optional() }).strict();
// `cut`: the body reached APP_BODY_CAP; `interrupted`: the app stopped sending partway (what arrived is the body).
export type AppResponse = z.infer<typeof AppResponse>;
/** The deployer refused the request before sending it (another generation runs, a bad path): the app never saw it. */
export class AppRequestRefused extends Error {}
export const AppRun = z.object({ exitCode: z.number().int().nullable(), timedOut: z.boolean(), output: z.string() }).strict();
export type AppRun = z.infer<typeof AppRun>;

// A one-shot program (a module's, such as the apps platform's page renderer) with no workspace and no credential of the box's
// own. Its input is one file the caller wrote (it may carry a short-lived credential: never argv, env or a label), its answer
// one file it writes (/aidenhq-in/input.json and /aidenhq-out/result.json). It runs non-root on a read-only root, on the boxes network (the public Internet:
// computer-net.sh keeps it off the host, the LAN and the tailnet) or as a peer on one app's own network, which must exist.
export const JOB_INPUT_MAX = 256 * 1024;
export const JobSpec = z
  .object({
    kind: z.literal("job"),
    image: z.string().min(1),
    command: z.array(z.string()).min(1).max(16),
    input: z.string().max(JOB_INPUT_MAX),
    timeoutMs: z.number().int().positive().max(10 * 60_000),
    // `canary`: app_page_canary's browser, on a network of its own whose one other member is the gate's test door.
    network: z.union([z.literal("boxes"), z.object({ app: AppName }).strict(), z.object({ canary: AppName }).strict()]),
  })
  .strict();
export type JobSpec = z.infer<typeof JobSpec>;

// A self-hosted GitHub Actions runner (the ci module's): one fresh container per job from the launcher's own runner image
// (LAUNCHER_CI_RUNNER_IMAGE, the release's), on the CI network, that registers ephemerally with `token` and runs one job.
// `token` is the org's one-hour registration token: it reaches the container only as a file copied in before it starts,
// which the entrypoint deletes before registering, never as argv, env, a label or a mount. `config` names the rest of the
// spec (the kernel's fingerprint), so a runner started under an older plan is found and replaced while idle.
export const RUNNER_PREFIX = "ci-";
export const RunnerOrg = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, "a GitHub org");
export const RunnerSpec = z
  .object({
    kind: z.literal("runner"),
    org: RunnerOrg,
    // The runner group it joins; absent only for the fleet org's (its Default group): the kernel decides.
    group: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/).optional(),
    // The job-started hook's allow list: `owner/*` or `owner/name`.
    allowed: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,100}\/(\*|[A-Za-z0-9._-]{1,100})$/)).min(1).max(200),
    token: z.string().regex(/^[A-Za-z0-9_.-]{10,200}$/, "a registration token"),
    config: z.string().regex(/^[0-9a-f]{16,64}$/),
  })
  .strict();
export type RunnerSpec = z.infer<typeof RunnerSpec>;
/** A runner's run id: `ci-<org lower-cased>-<slot>`, inside RunId's 64 characters for any org name GitHub allows. */
export const runnerRunId = (org: string, slot: number) => RunId.parse(`${RUNNER_PREFIX}${RunnerOrg.parse(org).toLowerCase()}-${slot}`);

/** Left on an agent's volume by the launcher's trim (kinds.ts TRIM_SCRIPT) and read once by its next run (runner agent.ts). */
export const TRIM_MARKER = ".aidenhq/trimmed";

export const LaunchSpec = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("session"),
      image: z.string().min(1),
      token: z.string().min(1),
      limits: Limits,
      deadlineAt: z.iso.datetime(),
      sessionJson: SessionSpec,
      volume: z.string().regex(/^ws-[0-9a-f]{12}$/).optional(),
      // The kernel's call: a box holding the owner's login, or code from outside the repositories, keeps its own package cache.
      ownCache: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("check"),
      image: z.string().min(1),
      command: z.array(z.string()).min(1),
      judge: z.string().min(1).optional(),
      timeoutMs: z.number().int().positive(),
      readOnly: z.boolean(),
      // What the workspace is a snapshot of, for the recipe (AIDENHQ_REPO, AIDENHQ_HEAD).
      repo: z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/).optional(),
      head: sha.optional(),
      // An SBOM of every image a running container uses, and of this check's own, read-only at /aidenhq-images.
      images: z.literal(true).optional(),
      // The scan's scope (the owner's rule: an install scans only what it can fix). `scanProduct`: the product's own images and repo
      // are in scope (the install may push to the product source repo); absent, each is a line with its reason, never a scan.
      // `productRepo`: this check's repo is that product repo.
      scanProduct: z.literal(true).optional(),
      productRepo: z.literal(true).optional(),
      // A model check's sandbox token: its only credential, which opens the box listener's model routes and nothing else.
      token: z.string().min(1).optional(),
      // The folder inside the workspace the recipe runs in.
      cwd: z.string().regex(/^(?!.*(^|\/)\.\.(\/|$))[\w.-]+(\/[\w.-]+)*$/, "a folder inside the workspace").optional(),
    })
    .strict(),
  // `base`: an image of the launcher's Docker the Dockerfile builds `FROM base` (laid as an OCI layout: a build box reaches no registry).
  z.object({ kind: z.literal("build"), builder: z.string().min(1), tag: z.string().min(1), timeoutMs: z.number().int().positive(), base: z.string().min(1).optional() }).strict(),
  z.object({ kind: z.literal("claude"), image: z.string().min(1), limits: Limits }).strict(),
  AppSpec.extend({ kind: z.literal("app") }).strict(),
  JobSpec,
  RunnerSpec,
]);
export type LaunchSpec = z.infer<typeof LaunchSpec>;

/** The disk the launcher's state lives on, which holds Docker's volumes too: bytes free to a user, and in all. */
export const DiskView = z.object({ free: z.number().nonnegative(), total: z.number().positive() });
export type DiskView = z.infer<typeof DiskView>;

export const PutRun = z.object({ gen: z.number().int().positive(), spec: LaunchSpec }).strict();
export type PutRun = z.infer<typeof PutRun>;

// The box's top processes by memory, a dot-file in its out folder (file sharing never attaches it): the runner writes it every
// few seconds (image/runner/sampler.ts) and the launcher reads it after a memory kill.
export const SAMPLE_FILE = ".memory-top.json";

export const RunView = z
  .object({
    id: RunId,
    gen: z.number().int().positive(),
    state: z.enum(["running", "exited", "missing"]),
    exitCode: z.number().int().nullable(),
    oom: z.boolean(),
    // After a memory kill: the box's top processes by memory at its last samples (`pid pgid RSS-kB command`), when its runner left them.
    topProcesses: z.array(z.string()).optional(),
    hasResult: z.boolean(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    // A runner's `config` (RunnerSpec): what it was started with, so the kernel replaces one started under an older plan.
    config: z.string().nullable().optional(),
  })
  .strict();
export type RunView = z.infer<typeof RunView>;

export const Evidence = z
  .object({
    name: EvidenceName,
    command: z.string(),
    at: z.string(),
    exitCode: z.number().int(),
    ms: z.number().nonnegative(),
    output: z.string().max(64 * 1024),
    files: z.array(z.string()),
  })
  .strict();
export type Evidence = z.infer<typeof Evidence>;

// `result.json`, written by the runner on every exit path.
export const SessionResult = z
  .object({
    exit: z.enum(["done", "timeout", "harness_failed", "stopped"]),
    base: z.string(),
    head: z.string().nullable(),
    dirty: z.boolean(),
    commits: z.number().int().nonnegative(),
    diffstat: z.object({ files: z.number().int(), added: z.number().int(), removed: z.number().int() }).strict(),
    final: z.string(),
    evidence: z.array(Evidence),
    checkpoint: z.number().int().nonnegative(),
    harnessSession: z.string().nullable(),
    steered: z.array(z.string()),
    why: z.string().optional(),
    // A plan session's cost as Claude Code reports it (an API-equivalent estimate the plan pays).
    costUsd: z.number().nonnegative().optional(),
    // The harness's own error text when its run failed (Claude Code's result error, never model output), for the kernel to read
    // a refused plan login from.
    harnessError: z.string().max(4000).optional(),
    // An agent run's work in its box (commands run, files changed, web searches), for the Engineer's no-work check.
    steps: z.number().int().nonnegative().optional(),
    // The slowest shell commands of that run (clipped command, start, milliseconds, exit), kept past the box's purge for fleet_status.
    commands: z.array(z.object({ cmd: z.string().max(200), at: z.iso.datetime(), ms: z.number().int().nonnegative(), exit: z.number().int().nullable() })).max(20).optional(),
    // When the plan's limit Claude Code met resets (its rate-limit event), for the run to wait it out.
    resetAt: z.iso.datetime().optional(),
    // An agent run's turn went on its thread (false: it began a new one, its harness had no record of the old): what Claude Code
    // reports as its cost includes the resumed thread's only when true.
    resumed: z.boolean().optional(),
  })
  .strict();
export type SessionResult = z.infer<typeof SessionResult>;

// `verdict` and `result` are the exact text of the check's `verdict.json` and `result.json` (null: not there), so the kernel
// judges and hashes what the box wrote; a file there but unreadable (a link, too large) is "", which never parses.
export const CheckResult = z
  .object({ exitCode: z.number().int().nullable(), timedOut: z.boolean(), verdict: z.string().nullable(), result: z.string().nullable(), log: z.string() })
  .strict();
export type CheckResult = z.infer<typeof CheckResult>;

// A job's completion record; its answer is the file it wrote (`files/result.json`), read with a cap of the caller's.
export const JobResult = z.object({ exitCode: z.number().int().nullable(), timedOut: z.boolean(), log: z.string() }).strict();
export type JobResult = z.infer<typeof JobResult>;

export const BuildResult = z.object({ exitCode: z.number().int().nullable(), tag: z.string().nullable(), log: z.string() }).strict();
export type BuildResult = z.infer<typeof BuildResult>;

// One checkpoint's `manifest.json`.
export const CheckpointManifest = z
  .object({ n: z.number().int().nonnegative(), at: z.iso.datetime(), head: z.string(), base: z.string(), dirtyHash: z.string() })
  .strict();
export type CheckpointManifest = z.infer<typeof CheckpointManifest>;

// `GET /runs/:id/result`: the runner's result (sessions), the completion record (checks and builds), and the latest
// checkpoint the run left.
export const RunResult = z
  .object({ result: z.unknown().nullable(), checkpoint: CheckpointManifest.nullable() })
  .strict();
export type RunResult = z.infer<typeof RunResult>;

// What the launcher POSTs to the kernel's `/sandbox/hint` when a container dies: a hint to look now, never the record.
export const Hint = z.object({ id: RunId, gen: z.number().int().positive(), exitCode: z.number().int().nullable() }).strict();
export type Hint = z.infer<typeof Hint>;

// An app image built from source (core/launcher/appbuild.ts): known by its build id (the kernel's key of app, repo, folder
// and commit) and tagged `aidenhq-app/<app>:<id>` by the launcher alone. Ready while that tag names an image, building
// while the launcher's build runs, failed while its log is kept, else missing.
export const APP_IMAGE = "aidenhq-app/";
export const BuildId = z.string().regex(/^ab-[0-9a-f]{40}$/, "an app build id");
// An app build's options from its compose file (legacy `compose up --build`): a Dockerfile inside the context, a stage, and
// literal build args (no secret is ever resolved into one). Sent as query parameters, each its own argv element.
const RelPath = z.string().max(200).refine((p) => p.split("/").every((x) => x !== "" && x !== "." && x !== ".." && !/[\0\\]/.test(x)), "a plain path inside the context");
export const AppBuildOptions = z.strictObject({
  dockerfile: RelPath.optional(),
  target: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "a build stage name").optional(),
  args: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "a build arg name"), z.string().max(4096).refine((v) => !v.includes("\0"), "no NUL")).refine((a) => Object.keys(a).length <= 64, "at most 64 build args")
    // They travel in the request's URL, whose line the HTTP parser caps at 16 KiB.
    .refine((a) => new URLSearchParams(Object.entries(a).map(([k, v]) => ["arg", `${k}=${v}`])).toString().length <= 8192, "the build args are over 8 KiB encoded")
    .default({}),
});
export type AppBuildOptions = z.infer<typeof AppBuildOptions>;
export const ImageApp = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "an app name");
export const AppBuildView = z.discriminatedUnion("state", [
  // The local image id on a server; on a hosted install the pullable reference the build service pushed (`repo@sha256:…`).
  z.object({ state: z.literal("ready"), image: PinnedImage }).strict(),
  z.object({ state: z.literal("building"), since: z.number() }).strict(),
  // `deterministic`: the build ran and one of its steps exited non-zero (the commit's own failure); a timeout, a build that could
  // not run or named no image may pass on another try.
  z.object({ state: z.literal("failed"), log: z.string(), deterministic: z.boolean().optional() }).strict(),
  z.object({ state: z.literal("missing") }).strict(),
]);
export type AppBuildView = z.infer<typeof AppBuildView>;
export const appImageTag = (app: string, id: string) => `${APP_IMAGE}${ImageApp.parse(app)}:${BuildId.parse(id)}`;

// Every prebuilt repo image's tag starts here: such an image is local only, never pulled.
export const REPO_IMAGE = "aidenhq-repo/";

// Rootless BuildKit, the build kind's builder (legacy services/computer/builder.ts's pin).
export const BUILDKIT_IMAGE = "docker.io/moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be";

// The pinned syft the launcher inventories a check's images with (legacy's SBOM pin): the box sees SBOMs, never layers.
export const SYFT_IMAGE = "anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a";

// What the host scan leaves out, relative to /: other projects' trees (homes), runtime and scratch trees, Docker's own storage,
// and cached .deb archives (installed once, not now: syft would catalogue them as packages).
export const HOST_SKIP = ["home", "root", "proc", "sys", "dev", "run", "tmp", "var/lib/docker", "var/lib/containerd", "var/cache/apt/archives"];

// Why a product target is not scanned (the fifth column of the SBOM batch's targets.tsv): only the product source's owner can fix
// it, and every other install gets those fixes by upgrading.
export const PRODUCT_OUT_OF_SCOPE = "product: shipped by the product, whose fixes this instance gets by upgrading (it opens no security PRs on the product repo)";

// The largest request a box may send through the launcher to the kernel (a model call's whole conversation).
export const BOX_BODY_MAX = 32 * 1024 * 1024;
// The most a run's context upload may be: the launcher refuses more, and the kernel never sends a check's that is.
export const CONTEXT_MAX = 2 * 1024 ** 3;

// Header names on the box route: the launcher's key proves the request came through the launcher.
export const LAUNCHER_HEADER = "x-aidenhq-launcher";
// Every answer of the kernel's box route carries this header: an answer without it (a proxy's 502 while the kernel restarts) is one the
// kernel never gave, which the launcher's box listener holds and resends only where nothing can have run twice (launcher/forward.ts).
export const KERNEL_ANSWER = "x-aidenhq-kernel";
// A box's session is over for good (its generation replaced, its work item gone, its record unreadable): the 410 the runner reads as
// terminal. A harness may still retry it a few times; the kernel's stop of that generation is what ends the box.
export const SANDBOX_ENDED = "sandbox_ended";
/**
 * One line of a runner's `progress.jsonl` beside its time: the liveness contract both harness adapters write and the kernel's judge
 * reads (src/sandbox/stall.ts). `step`: work that finished (a command that ended, an applied edit, an MCP call that succeeded, a web
 * search, a message). `busy`: output from work still running. `same`: a shell command's fingerprint, so a read repeated with the
 * same result counts once. A line with neither `step` nor `busy` is the runner's own words.
 */
export const ProgressFact = z.object({
  line: z.string(),
  step: z.literal(true).optional(),
  busy: z.literal(true).optional(),
  // A finished shell command's fingerprint (its command, exit and output): the same one again in a generation is no progress.
  same: z.string().regex(/^[0-9a-f]{16}$/).optional(),
});
export type ProgressFact = z.infer<typeof ProgressFact>;
// Label names: the launcher's only memory.
export const LABEL = { sandbox: "aidenhq.sandbox", gen: "aidenhq.gen", kind: "aidenhq.kind" } as const;
export const containerName = (id: string, gen: number) => `aidenhq-sbx-${id}-g${gen}`;

// ---- The claude box (core/launcher/claude-box.ts): one standing box of the launcher's own, where the unmodified `claude` binary is
// signed in with the owner's plan login. The kernel asks for one of these runs; the launcher builds every argument itself. ----

/** Claude Code's model aliases on a plan. Never Haiku: it can't drive the envelope. */
export const CLAUDE_MODELS = ["sonnet", "opus", "fable"] as const;
/** The most output any of them gives in one call. */
export const CLAUDE_OUTPUT_MAX = 32_000;
const Effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const ClaudeRun = z.discriminatedUnion("op", [
  // One `claude -p` reading one stream-json message: `tools` asks for the function-call envelope as its answer.
  z.object({ op: z.literal("call"), model: z.enum(CLAUDE_MODELS), effort: Effort.optional(), tools: z.boolean(), maxOutput: z.number().int().min(1).max(CLAUDE_OUTPUT_MAX) }).strict(),
  z.object({ op: z.literal("login") }).strict(),
  z.object({ op: z.literal("status") }).strict(),
  z.object({ op: z.literal("logout") }).strict(),
]);
export type ClaudeRun = z.infer<typeof ClaudeRun>;

/** The run as the exec route's query. */
export const claudeQuery = (r: ClaudeRun) => new URLSearchParams(Object.entries(r).map(([k, v]) => [k, String(v)])).toString();

// What the kernel may write to a run's stdin: a call's one user message (text and images only, never a control message of
// Claude Code's stream), or a login's one pasted code. The launcher writes it on itself, then closes stdin.
const ImageSource = z.discriminatedUnion("type", [
  z.object({ type: z.literal("base64"), media_type: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]), data: z.string().regex(/^[A-Za-z0-9+/=]+$/) }).strict(),
  z.object({ type: z.literal("url"), url: z.string().regex(/^https:\/\/\S+$/) }).strict(),
]);
const Block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }).strict(),
  z.object({ type: z.literal("image"), source: ImageSource }).strict(),
]);
export const UserMessage = z.object({ type: z.literal("user"), message: z.object({ role: z.literal("user"), content: z.array(Block).min(1) }).strict() }).strict();
export const LOGIN_CODE = /^[A-Za-z0-9_.~#-]{8,2048}$/;
/** The one line a run's stdin may carry, at most this long (a call's images included). */
export const STDIN_MAX = 64 * 1024 * 1024;

// The exec route's stream from the launcher: frames of [type u8][length u32 BE][payload], the exit frame last. To it, the
// kernel sends the stdin line.
export const FRAME = { stdout: 1, stderr: 2, exit: 3 } as const;
export const frame = (type: number, payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};
/** Hands each whole frame at the start of `buf` to `on`; the bytes after them, or null when a frame announces more than `max`. */
export const unframe = (buf: Buffer, max: number, on: (type: number, payload: Buffer) => void): Buffer | null => {
  while (buf.length >= 5) {
    const len = buf.readUInt32BE(1);
    if (len > max) return null;
    if (buf.length < 5 + len) break;
    on(buf.readUInt8(0), buf.subarray(5, 5 + len));
    buf = buf.subarray(5 + len);
  }
  return buf;
};
export const EXEC_UPGRADE = "aidenhq-claude";
export const ExitFrame = z.object({ code: z.number().int().nullable() }).strict();
