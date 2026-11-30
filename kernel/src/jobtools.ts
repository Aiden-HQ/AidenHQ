// A running job's own requests for its task's next turn (POST /v1/jobtools/<cmd>, the in-box `aidenhq reset|engine|cleanup`):
// a fresh session, another engine or model, the workspace removed when the turn ends. The caller is a kernel job's token
// (boxes.ts: `ahqj_` kind job, naming its job); the job is that one, live, on the token's own agent and task, never one the
// body names. Each request is recorded on the job. `cleanup` happens when the asking job's box is released (boxes.ts); the
// next turn's admission (admission.ts) applies `reset` and `engine`, checking the engine and model against the agent's grants
// then, and the requests go once that turn has started (taken), so a deferred or failed start keeps them for the next try.
// It also counts a job's prechecks (`aidenhq review`, backplane.ts and main.ts): a reviewer call each, PRECHECKS a job.
import { request } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { Asserter } from "./assert.ts";
import { verifyToken } from "./gateway/token.ts";
import type { Whoami } from "./identity.ts";
import type { Resolver } from "./net.ts";

export const JOB_TOOLS = ["reset", "engine", "cleanup"] as const;
/** A job's prechecks (`aidenhq review`): each is a reviewer call. */
export const PRECHECKS = 3;
/** A reviewer call's failures (reviews.ts) before any reviewer took the request: none installed, no key, its module refused or
 * unreachable. A timeout or a failed review may have spent: never refunded. */
const NOT_REVIEWED = ["no_reviewer", "no_service_key", "bad_reviewer"];
export type NextTurn = { job: string; fresh: boolean; engine: { kind: string; model?: string } | null; cleanup: boolean };

export class JobToolError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) { super(message); this.name = "JobToolError"; this.status = status; this.code = code; }
}

const KIND = /^[a-z][a-z0-9-]{0,40}$/;
const MODEL = /^~?[\w.-]{1,60}\/[\w.:-]{1,100}$/;

export function createJobTools({ db, secret, engines, orgs = () => [], reach = () => false, autonomy = () => "full", isolation = () => undefined, now = Date.now }: {
  db: DatabaseSync;
  /** The kernel's gateway_job_secret, read fresh. */
  secret: () => string;
  /** The engine kinds the compiled registry provides that run in an agent computer (config/engines.json `box: true`). */
  engines: () => string[];
  /** The agents orgs (one per enabled code host): the only orgs a job's `repo-checkout` may name. */
  orgs?: () => string[];
  /** Whether the code host's merge rules reach this repo (the agents orgs, the product, the listed repos: the Maintainer's and Ship's; never the instance repo, which only Apply writes): the repos an agent job's git token may reach. */
  reach?: (repo: string) => boolean;
  /** The owner's autonomy setting: `off` binds agent jobs, so no git token is given then. */
  autonomy?: () => string;
  /** The isolation an agent's module declared (grants table `isolation`): `untrusted` gets no git token, whatever its task. */
  isolation?: (agent: string) => string | undefined;
  now?: () => number;
}) {
  db.exec("CREATE TABLE IF NOT EXISTS jobtools (job TEXT PRIMARY KEY, fresh INTEGER NOT NULL DEFAULT 0, engine TEXT, cleanup INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS jobtool_reviews (job TEXT PRIMARY KEY, n INTEGER NOT NULL)");
  // Tasks whose jobs fetched code from outside the repository (a fork's PR head, through `aidenhq ship checkout`): the code runs
  // in that box, so no job on the task gets a git token afterwards (gitToken, backplane.ts `/v1/jobtools/clone`).
  db.exec("CREATE TABLE IF NOT EXISTS job_untrusted (task TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  if (!(db.prepare("PRAGMA table_info(jobtool_reviews)").all() as { name: string }[]).some((c) => c.name === "refunds")) db.exec("ALTER TABLE jobtool_reviews ADD COLUMN refunds INTEGER NOT NULL DEFAULT 0");
  const save = db.prepare(`INSERT INTO jobtools (job, fresh, engine, cleanup, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (job) DO UPDATE SET fresh = MAX(fresh, excluded.fresh), engine = COALESCE(excluded.engine, engine), cleanup = MAX(cleanup, excluded.cleanup), at = excluded.at`);

  /** The live job this token names, on the token's own agent and task. */
  function jobOf(token: string): string {
    const p = verifyToken(secret(), token, now());
    if (p?.k !== "job" || !p.id) throw new JobToolError(401, "unauthorized", "a kernel job's own token is required");
    const r = db.prepare("SELECT agent, task, state FROM jobs WHERE id = ?").get(p.id) as { agent: string; task: string; state: string } | undefined;
    if (!r || r.agent !== p.a || r.task !== p.i || !["admitted", "running"].includes(r.state)) throw new JobToolError(409, "job-ended", "this job has ended");
    return p.id;
  }

  /**
   * Why an engine request can't run now, or undefined. `a`: the agent's authority (its engine, the engines and models its grant
   * allows): the kind must be one of its engines that the registry runs in a computer, and a change of engine names its model,
   * one of the agent's models.
   */
  function refusal(e: { kind: string; model?: string }, a: { engine: string; engines: string[]; models: string[] }): string | undefined {
    if (!engines().includes(e.kind) || !a.engines.includes(e.kind)) return `engine "${e.kind}" isn't one this agent may run (${a.engines.filter((k) => engines().includes(k)).join(", ") || "none"})`;
    if (e.kind !== a.engine && e.model === undefined) return `a change of engine names its model too (aidenhq engine ${e.kind} <model>)`;
    if (e.model !== undefined && !a.models.includes(e.model)) return `model ${e.model} isn't one this agent may use (${a.models.join(", ") || "none"})`;
  }

  return {
    /** One command from a job's box: what it prints. */
    run(token: string, cmd: string, b: { engine?: unknown; model?: unknown }): string {
      if (!(JOB_TOOLS as readonly string[]).includes(cmd)) throw new JobToolError(404, "no-command", `no command ${cmd} (${JOB_TOOLS.join(", ")})`);
      const job = jobOf(token);
      if (cmd === "reset") return (save.run(job, 1, null, 0, now()), "The next turn starts with a fresh session.");
      if (cmd === "cleanup") return (save.run(job, 0, null, 1, now()), "The workspace is removed when this turn ends.");
      const kind = String(b?.engine ?? ""), model = b?.model == null || b.model === "" ? undefined : String(b.model);
      if (!KIND.test(kind)) throw new JobToolError(400, "bad-engine", `"${kind}" isn't an engine name`);
      if (model !== undefined && !MODEL.test(model)) throw new JobToolError(400, "bad-model", `"${model}" isn't a model id (vendor/model)`);
      // Told now, against this job's own authority; the next admission checks again against the agent's grants then.
      const r = db.prepare("SELECT authority FROM jobs WHERE id = ?").get(job) as { authority: string | null } | undefined;
      const why = refusal({ kind, ...(model ? { model } : {}) }, r?.authority ? JSON.parse(r.authority) : { engine: "", engines: [], models: [] });
      if (why) throw new JobToolError(400, "not-allowed", why);
      save.run(job, 0, JSON.stringify({ kind, ...(model ? { model } : {}) }), 0, now());
      return `The next turn runs on ${kind}${model ? ` (${model})` : ""}.`;
    },
    /**
     * A job's `repo-checkout`: the code host snapshot to ask for, once this live job holds the `kernel.repo-checkout` role (frozen at
     * its admission) and names a repo of an agents org at a full commit sha (none: the default branch).
     */
    checkout(token: string, b: { repo?: unknown; sha?: unknown }): { repo: string; ref: string } {
      const r = db.prepare("SELECT authority FROM jobs WHERE id = ?").get(jobOf(token)) as { authority: string | null } | undefined;
      if (!(r?.authority ? JSON.parse(r.authority).roles ?? [] : []).includes("kernel.repo-checkout")) throw new JobToolError(403, "no-role", "repo-checkout needs the kernel.repo-checkout role");
      const m = /^([\w.-]+)\/([\w.-]+)$/.exec(String(b?.repo ?? "").trim()), allowed = orgs();
      if (!m || /^\.+$/.test(m[1]!) || /^\.+$/.test(m[2]!)) throw new JobToolError(400, "bad-repo", "give the repository as org/name");
      if (!allowed.some((o) => o.toLowerCase() === m[1]!.toLowerCase())) throw new JobToolError(403, "not-allowed", `only repositories in the agents orgs (${allowed.join(", ") || "none configured"})`);
      const sha = String(b?.sha ?? "").trim().toLowerCase();
      if (sha && !/^[0-9a-f]{40}$/.test(sha)) throw new JobToolError(400, "bad-sha", "give the full 40-character commit SHA (e.g. the PR's head), or none for the default branch");
      return { repo: `${m[1]}/${m[2]!.replace(/\.git$/, "")}`, ref: sha || "HEAD" };
    },
    /**
     * A live agent job's git credential (`git-credential-aidenhq`, `gh`): the repo to ask the code host's `app_token` for, once it
     * names a repo the merge rules reach. Never a check job's (it runs a change's code, credential-free), an untrusted agent's (its
     * module reads outside text: no roles, no write tools), a task's marked untrusted (a fork's PR: outside code runs there) or one
     * whose box fetched such a head, nor a scoped recipe run's
     * (it gets only the tools its recipe declares). Its writes skip the kernel's records: own agents are trusted (owner, 2026-11-29).
     * The token itself is the code host's, narrowed to that repo, and lasts at most an hour (codehost.ts appToken); the owner's never leaves it.
     */
    gitToken(token: string, b: { repo?: unknown }): { repo: string } {
      const r = db.prepare("SELECT task, agent, authority FROM jobs WHERE id = ?").get(jobOf(token)) as { task: string; agent: string; authority: string | null } | undefined;
      const a = (r?.authority ? JSON.parse(r.authority) : {}) as { profile?: string; scope?: string };
      if (!a.profile || a.profile === "check") throw new JobToolError(403, "no-role", "a check job gets no git token");
      // An untrusted module's agent reads outside text by design: the compiler gives it no roles and no write tools, and a git
      // token is a write reach outside those grants (docs/design/sandboxing.md, module isolation).
      if (isolation(r!.agent) === "untrusted") throw new JobToolError(403, "untrusted-agent", "this agent's module is untrusted: its jobs get no GitHub token");
      // A task its filer marked as running outside code (ship's task for a fork's PR; modtasks.ts `untrusted`).
      if ((db.prepare("SELECT untrusted FROM task_filers WHERE task = ?").get(r!.task) as { untrusted: number } | undefined)?.untrusted) throw new JobToolError(403, "untrusted", "this job runs a fork's code: GitHub reads go through the github tools");
      // A job that fetched a head from outside the repository (a fork's PR, on any task): the box has that code in it now.
      if (db.prepare("SELECT 1 AS x FROM job_untrusted WHERE task = ?").get(r!.task)) throw new JobToolError(403, "untrusted", "this job's box holds code from outside the repository: GitHub reads go through the github tools");
      if (a.scope) throw new JobToolError(403, "no-role", "a scoped recipe run gets no git token: it has only its recipe's tools");
      if (autonomy() === "off") throw new JobToolError(403, "autonomy-off", "autonomy is off: an agent job gets no git token until the owner turns it on");
      const m = /^([\w.-]+)\/([\w.-]+)$/.exec(String(b?.repo ?? "").trim());
      if (!m || /^\.+$/.test(m[1]!) || /^\.+$/.test(m[2]!)) throw new JobToolError(400, "bad-repo", "give the repository as org/name");
      const repo = `${m[1]}/${m[2]!.replace(/\.git$/, "")}`;
      if (!reach(repo)) throw new JobToolError(403, "not-allowed", `${repo} isn't a repository the code host merges in (the agents orgs, the product, a repo listed for the Maintainer or Ship)`);
      return { repo };
    },
    /**
     * A job's `aidenhq clone`: a repository for an engineer job's box to clone, or to fetch into the clone it has, from the
     * bundle of its default branch (every branch, on this server) the kernel serves under the job's dispatcher's clone grant
     * (codehost.ts bundle): the same repos its task's clones at admission come from (boxes.ts).
     */
    clone(token: string, b: { repo?: unknown; head?: unknown }): { repo: string; module: string; head?: string } {
      const r = db.prepare("SELECT module, authority FROM jobs WHERE id = ?").get(jobOf(token)) as { module: string; authority: string | null } | undefined;
      if ((r?.authority ? JSON.parse(r.authority).profile : undefined) !== "engineer") throw new JobToolError(403, "no-role", "aidenhq clone is an Engineer's");
      const m = /^([\w.-]+)\/([\w.-]+)$/.exec(String(b?.repo ?? "").trim());
      if (!m || /^\.+$/.test(m[1]!) || /^\.+$/.test(m[2]!) || m[2]!.endsWith(".git")) throw new JobToolError(400, "bad-repo", "give the repository as <org>/<name>");
      // `head`: one commit of the repo instead of its default branch (a fork PR's head, reachable as refs/pull/<n>/head).
      if (b?.head !== undefined && !(typeof b.head === "string" && /^[0-9a-f]{40}$/.test(b.head))) throw new JobToolError(400, "bad-head", "head is a 40-character commit sha");
      return { repo: `${m[1]}/${m[2]}`, module: r!.module, ...(typeof b?.head === "string" ? { head: b.head } : {}) };
    },
    /**
     * This live job's box now holds code from outside its repository: the task is marked untrusted, so this job and every later one
     * on it gets no git token (gitToken). Called by the backplane's clone route when the code host says the fetched head is no
     * branch's tip of the repo (`x-aidenhq-own: 0`), whatever task the checkout ran on.
     */
    untrust(token: string) {
      const job = jobOf(token);
      const r = db.prepare("SELECT task FROM jobs WHERE id = ?").get(job) as { task: string } | undefined;
      if (!r) throw new JobToolError(409, "job-ended", "this job has ended");
      db.prepare("INSERT OR IGNORE INTO job_untrusted (task, at) VALUES (?, ?)").run(r.task, now());
    },
    /**
     * One of this live job's prechecks, counted before its reviewer call: at most PRECHECKS a job. Returns its refund, for a
     * reviewer call that never reached a reviewer (none installed, or its module refused or couldn't be reached before it
     * took the request): that precheck cost nothing. At most PRECHECKS refunds a job, so the reviewer is never asked unbounded.
     */
    review(token: string): (failure: unknown) => void {
      const job = jobOf(token);
      const got = db.prepare("INSERT INTO jobtool_reviews (job, n) VALUES (?, 1) ON CONFLICT (job) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n").get(job, PRECHECKS);
      if (!got) throw new JobToolError(429, "precheck-limit", `this job has had its ${PRECHECKS} prechecks: publish, and the AI reviewer decides`);
      let refunded = false;
      return (failure) => { if (!refunded && NOT_REVIEWED.includes(String((failure as { type?: unknown })?.type))) (refunded = true, db.prepare("UPDATE jobtool_reviews SET n = n - 1, refunds = refunds + 1 WHERE job = ? AND n > 0 AND refunds < ?").run(job, PRECHECKS)); };
    },
    /** What the task's last ended job asked of its next turn, if anything (read in the admission transaction). */
    pending(task: string): NextTurn | undefined {
      const r = db.prepare(`SELECT t.job, t.fresh, t.engine, t.cleanup FROM jobtools t JOIN jobs j ON j.id = t.job
        WHERE j.task = ? AND j.state NOT IN ('admitted', 'running') ORDER BY t.at DESC LIMIT 1`).get(task) as { job: string; fresh: number; engine: string | null; cleanup: number } | undefined;
      return r && { job: r.job, fresh: r.fresh === 1, engine: r.engine ? JSON.parse(r.engine) : null, cleanup: r.cleanup === 1 };
    },
    /** The task's next turn has started: its ended jobs' requests are spent. */
    taken(task: string) {
      db.prepare("DELETE FROM jobtools WHERE job IN (SELECT id FROM jobs WHERE task = ? AND state NOT IN ('admitted', 'running'))").run(task);
    },
    /** Whether this job asked for its workspace to go when it ends. */
    cleanup: (job: string) => (db.prepare("SELECT cleanup FROM jobtools WHERE job = ?").get(job) as { cleanup: number } | undefined)?.cleanup === 1,
    refusal,
  };
}
export type JobTools = ReturnType<typeof createJobTools>;

/** A module's job tools (module.yaml providers.jobtools, compiled into modules.json `jobtools`). */
export type ModuleJobToolsDecl = { url: string; auth_secret: string; ops: string[] };
/** The caller a module's job tool hears: the kernel's own reading of the job and its task, never the box's. */
export type JobToolCaller = { agent: string; roles: string[]; task: string; task_module: string | null; task_source: string | null };
/** The `tool` claim of a module job tool's caller assertion: it never equals a connection's `<connection>.<tool>`. */
export const JOBTOOL_CLAIM = (module: string, op: string) => `jobtool:${module}/${op}`;
const OP = /^[a-z][a-z0-9-]{0,40}$/;
/** The box's body, and the module's answer: at most these. */
export const JOBTOOL_BODY_MAX = 16 * 1024;
const ANSWER_MAX = 64 * 1024;
const TIMEOUT_S = 60;

/**
 * POST /v1/jobtools/module/:module/:op: a module's own job tool, for a kernel job's box (`ui-review login`). The caller is the
 * job's own token, read by whoami (live, on its own agent and task); the op is one the module lists. The kernel POSTs
 * `{op, body, caller}` to the module's `providers.jobtools.url` with the module's key and a caller assertion for the job,
 * in flight while the module answers. The assertion opens only a module+assertion route that accepts a job tool's call
 * (assert.ts `inFlight` with `jobtool: true`), for this job and no other: only POST /v1/test-session, from the module's own `app-session` op. `task_module` and `task_source` are the module and source the kernel recorded when that module filed the task
 * (modtasks.ts `task_filers`), never the task's text, which its assignee may edit; null for any other task. The module decides
 * what to release; its status and answer go back to the box as they came (bounded).
 */
export function createModuleTool({ db, whoami, decl, asserter, resolver, secret, log = () => {} }: {
  /** The kernel's database: its `task_filers` rows (modtasks.ts). */
  db: DatabaseSync;
  whoami: Whoami;
  decl: (module: string) => ModuleJobToolsDecl | undefined;
  asserter: Asserter;
  resolver: Resolver;
  secret: (name: string) => string;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  function taskOrigin(task: string): { task_module: string | null; task_source: string | null } {
    const r = db.prepare("SELECT filer, source FROM task_filers WHERE task = ?").get(task) as { filer: string; source: string | null } | undefined;
    const module = /^module:([\w-]+)$/.exec(r?.filer ?? "")?.[1];
    return module && r?.source ? { task_module: module, task_source: r.source } : { task_module: null, task_source: null };
  }
  /** The live kernel job this token names (whoami: on its own agent and task, admitted or running), or 401. */
  const liveJob = async (token: string) => {
    const who = await whoami(token).catch(() => undefined);
    if (who?.kind !== "run" || !who.job || !who.task || !who.agent) throw new JobToolError(401, "unauthorized", "a kernel job's own token is required");
    return who as typeof who & { job: string; task: string; agent: string };
  };

  return async function call(token: string, module: string, op: string, body: unknown): Promise<{ status: number; body: string }> {
    // A recipe's run reaches only its declared tools: no module job tool is one.
    if ((await liveJob(token)).scope) throw new JobToolError(403, "scoped", "a recipe's run uses only the tools its recipe declares");
    const d = decl(module);
    if (!d || !OP.test(op) || !d.ops.includes(op)) throw new JobToolError(404, "no-tool", `${module} serves no job tool ${op.slice(0, 60)}`);
    const key = secret(d.auth_secret);
    if (!key) throw new JobToolError(503, "no_service_key", `${module}'s service key is missing`);
    const to = await resolver.resolve(d.url).catch((e: Error) => { throw new JobToolError(502, "bad_upstream", e.message); });
    // Read again after the wait: a job that ended meanwhile sends nothing.
    const who = await liveJob(token);
    const caller: JobToolCaller = { agent: who.key ?? "", roles: [...who.roles], task: who.task, ...taskOrigin(who.task) };
    const payload = JSON.stringify({ op, body: body ?? {}, caller });
    const signed = asserter.signCaller({ agent: who.agent, key: who.key ?? "", name: who.name ?? "", roles: who.roles, task: who.task, tool: JOBTOOL_CLAIM(module, op), aud: module, kind: who.kind });
    asserter.begin(signed.jti, { credential: "", bearer: token, job: who.job, aud: module, kind: who.kind, jobtool: true }, TIMEOUT_S);
    try {
      const out = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        let deadline: NodeJS.Timeout | undefined;
        const ok = (v: { status: number; body: string }) => { clearTimeout(deadline); resolve(v); };
        const no = (e: JobToolError) => { clearTimeout(deadline); reject(e); };
        const req = request({ host: to.host, port: to.port, path: to.path, method: "POST", headers: { authorization: `Bearer ${key}`, "x-aidenhq-caller": signed.jwt, "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, (res) => {
          const chunks: Buffer[] = [];
          let n = 0;
          res.on("data", (c: Buffer) => { if ((n += c.length) > ANSWER_MAX) { res.destroy(); no(new JobToolError(502, "too_large", `${module}'s answer is over ${ANSWER_MAX} bytes`)); } else chunks.push(c); });
          res.on("end", () => ok({ status: res.statusCode ?? 502, body: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", () => no(new JobToolError(502, "bad_upstream", `${module} broke off its answer`)));
        });
        req.on("error", (e) => { resolver.forget(d.url); no(new JobToolError(502, "bad_upstream", `${module} is unreachable (${e.message})`)); });
        // One deadline for the whole answer, not an idle timer: a module trickling bytes can't hold the call (and its assertion) open.
        deadline = setTimeout(() => { req.destroy(); no(new JobToolError(504, "timeout", `${module} didn't answer within ${TIMEOUT_S} s`)); }, TIMEOUT_S * 1000);
        req.end(payload);
      });
      // The module's own refusal (a 4xx with its reason) reaches the box; its failure is the kernel's 502.
      const status = out.status >= 500 || out.status < 200 ? 502 : out.status;
      log("module job tool", { module, op, agent: caller.agent, task: who.task, job: who.job, status });
      return { status, body: out.body };
    } finally {
      asserter.end(signed.jti);
    }
  };
}
export type ModuleTool = ReturnType<typeof createModuleTool>;
