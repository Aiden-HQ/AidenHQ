// Loads the real ship module beside stand-ins for the modules it names. The github stand-in answers `pr_state` from a
// row the test rewrites and records every pr_state read; `repo_permission` says maya is a member and nobody else.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "@aidenhq/core-sdk";
import { holdModule, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

const stubs = (): Record<string, { manifest: string; main?: string; agent?: string }> => ({
  github: {
    manifest: `connections:
  github:
    transport: { kind: worker }
    tools:
      read: [pr_state, pr_changes, pr_head_moved, repo_permission, workflow_run, github_issue_read, branch_sweep, pr_repair_plan]
      write: [pr_retarget, pr_update, pr_note, pr_assign, pr_resolve_thread, pr_request_review]
      destructive: [pr_merge, pr_close, github_issue_comment, pr_update_branch, pr_rerun, branch_delete, pr_apply_repair]
      # The real gated writes are checked by their own rule (an http tool's recheck); this worker stand-in only records the ask.
      review: { pr_merge: none, pr_close: none, github_issue_comment: none, pr_update_branch: none, pr_rerun: none, branch_delete: none, pr_apply_repair: none }
    sends:
      pr_merge: { none: "merges a reviewed PR" }
      pr_apply_repair: { none: "writes a repair's merge commit" }
      github_issue_comment: { none: "posts a comment on a PR" }
      pr_close: { none: "closes a PR" }
      pr_update_branch: { none: "updates a branch" }
      pr_rerun: { none: "re-runs failed jobs" }
      branch_delete: { none: "deletes a branch" }
      pr_retarget: { none: "moves a pull request" }
      pr_update: { none: "edits a pull request title" }
      pr_note: { none: "posts a status note" }
      pr_assign: { none: "assigns a person" }
      pr_resolve_thread: { none: "resolves a review thread" }
      pr_request_review: { none: "asks people to review" }
  github_approve:
    transport: { kind: worker }
    tools:
      destructive: [pr_approve]
      review: { pr_approve: none }
    sends:
      pr_approve: { none: "approves a PR as the App" }
settings:
  github_fleet_org:
    title: Fleet org
    default: ""
    read_by: [ship]
    writers: [owner]
migrations: true
worker: { entry: src/main.ts }`,
    main: `export default { tools: { github: {
  // The test writes the facts; the stand-in answers in the code host's pr_state shape, and remembers what it was asked.
  pr_state: async (a, ctx) => {
    await ctx.db.query("insert into asked (args) values ($1)", [JSON.stringify(a)]);
    const f = (await ctx.db.query("select f from facts")).rows[0].f;
    // slowFor: a PR whose read takes slowMs (a huge PR's reads, live on 12-11): the rest answer at once.
    if (f.slowFor === a.number) await new Promise((r) => setTimeout(r, f.slowMs));
    if (f.readFails) {
      await ctx.db.query("update facts set f = jsonb_set(f, '{readFails}', to_jsonb(($1::int) - 1))", [f.readFails]);
      throw new Error("the read failed: a transient outage");
    }
    // A read the test makes slow: the first facts page by readDelayMs, a check page by pageDelayMs.
    const delay = a.checks_from === undefined ? f.readDelayMs : f.pageDelayMs;
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const names = f.failingNames ?? Array.from({ length: f.checks.failing }, (_, i) => "ci" + i);
    const base = f.checks.state === "red" ? names.map((name) => ({ name, status: "failure" })) : [{ name: "ci", status: f.checks.state === "pending" ? "in_progress" : "success" }];
    // The approval check, as the code host lists it: the required context, or its neutral observe twin.
    const holds = f.holds === "observe" ? [{ name: "aidenhq/approval-holds (observe)", status: "neutral" }] : f.holds ? [{ name: "aidenhq/approval-holds", status: f.holds === "pass" ? "success" : f.holds === "fail" ? "failure" : "in_progress" }] : [];
    // checksPages plays pr_state's paging: each page is answered from the name cursor the previous one ended at.
    const pages = f.checksPages;
    const start = pages === undefined ? 0 : a.checks_from === undefined ? 0 : pages.findIndex((pg) => pg.some((c) => c.name === String(a.checks_from).replace(/^run:/, ""))) + 1;
    const checks = pages === undefined ? [...base, ...holds] : (pages[start] ?? []);
    const cut = f.checksCut === true || f.checksCutAt === start;
    const stuck = f.checksStuck === true && a.checks_from !== undefined ? a.checks_from : undefined;
    const next_checks_from = !cut && pages !== undefined && start + 1 < pages.length ? \`run:\${checks.at(-1)?.name}\` : undefined;
    const head = f.checksPagesMove && a.checks_from !== undefined ? "h2" : f.head;
    const ready = f.review.passed && f.checks.state === "green" && !f.retarget && !f.needsApproval && !f.settling;
    return { state: f.state.toUpperCase(), head, head_ref: f.headRef ?? "agent/1/x", title: f.title ?? "feat: a change", author: f.author ?? "zed", draft: f.draft, fork: f.fork, head_repo: f.fork ? "zed/api" : "acme/api", can_modify: f.canModify ?? false, labels: f.labels, merge_state: f.dirty ? "DIRTY" : f.behind ? "BEHIND" : f.settling ? "BLOCKED" : null, ...(f.base ? { base_ref: f.base } : {}), review_requested: f.reviewRequested ?? false, changes_requested: f.changesRequested ?? false, task: f.task ?? null, published: f.published ?? false, author_bot: f.authorBot ?? false, checks, ...((stuck ?? next_checks_from) ? { next_checks_from: stuck ?? next_checks_from } : {}), ...(cut ? { checks_cut: true } : {}), open_findings: f.review.open_findings, tier: f.tier ?? null, member_comments: f.member_comments, approved: f.approved ?? false, stale_app_approval: f.staleApproval ?? false, app_approved_here: f.appApproved ?? false, open_threads: (f.threads ?? []).map((t) => ({ id: t.id, comment: t.comment, path: t.path ?? "a.ts", author: "maya", can_resolve: t.canResolve ?? true })), merge: f.mergeFail ? { do: "fail", why: f.mergeFail } : ready ? (f.queue ? { do: "merge", via: "queue" } : { do: "merge" }) : f.retarget ? { do: "wait", retarget: "main" } : f.needsApproval ? { do: "wait", approval: true, ...(f.appMayApprove === false ? { appApprove: false } : {}) } : f.settling ? { do: "wait", why: "GitHub has not said it can merge it yet (it reads BLOCKED)", settling: true } : { do: "wait" } };
  },
  // The PR's net change: \`changes\` in the facts (none by default), with what the base changed since \`since_base\`.
  pr_changes: async (a, ctx) => { const c = (await ctx.db.query("select f from facts")).rows[0].f.changes ?? { base: "b".repeat(40), files: [] }; return { base: c.base, files: c.files, cut: false, ...(a.since_base ? { base_changed: c.base_changed ?? [] } : {}) }; },
  // Whether the head moved only by a base merge: \`mergesOnly\` in the facts (no by default: someone's own push).
  pr_head_moved: async (a, ctx) => { await ctx.db.query("insert into asked (args) values ($1)", [JSON.stringify({ moved: a })]); return { merges_only: (await ctx.db.query("select f from facts")).rows[0].f.mergesOnly === true }; },
  github_issue_read: () => ({}),
  repo_permission: (a) => ({ member: a.login === "maya" }),
  workflow_run: async (_a, ctx) => { const r = (await ctx.db.query("select f from facts")).rows[0].f.regenRun; return { run: r && r !== "none" ? { status: r === "running" ? "in_progress" : "completed", conclusion: r === "done" ? "success" : r === "failed" ? "failure" : null } : null }; },
  branch_sweep: async (_a, ctx) => { const f = (await ctx.db.query("select f from facts")).rows[0].f; if (f.sweepDelayMs) await new Promise((resolve) => setTimeout(resolve, f.sweepDelayMs)); return { branches: [{ branch: "agent/1/done", tip: "d".repeat(40), pr: 1 }] }; },
  pr_repair_plan: async (_a, ctx) => { const f = (await ctx.db.query("select f from facts")).rows[0].f; return { state: f.state, head: f.head, fork: f.fork, base_ref: "main", base: "b".repeat(40), globs: ["gen/**"], commands: [{ dir: ".", cmd: "make generate" }] }; },
  pr_apply_repair: () => ({}),
  pr_resolve_thread: async (a, ctx) => { await ctx.db.query("insert into resolves (args) values ($1)", [JSON.stringify(a)]); return {}; },
  pr_merge: async (a, ctx) => { await ctx.db.query("insert into merges (args) values ($1)", [JSON.stringify(a)]); return { merged: true }; },
  github_issue_comment: () => ({}), pr_close: () => ({}), pr_update_branch: () => ({}), pr_rerun: () => ({}),
  branch_delete: () => ({}), pr_retarget: () => ({}), pr_update: () => ({}), pr_note: () => ({}), pr_assign: () => ({}), pr_request_review: () => ({}),
}, github_approve: { pr_approve: () => ({}) } } };`,
  },
  // The one-off review Ship asks of a fork's PR; the test plays the call's outcome.
  "code-review": { manifest: `connections:\n  code_review:\n    transport: { kind: worker }\n    tools:\n      read: [code_review_runs]\n      write: [code_review_run]\n    sends:\n      code_review_run: { none: "queues a one-off review" }\nmigrations: true\nworker: { entry: src/main.ts }`, main: "export default { tools: { code_review: { code_review_run: () => ({ runs: [] }), code_review_runs: async (_a, ctx) => { const f = (await ctx.db.query('select f from answers')).rows[0].f; if (f.delayMs) await new Promise((resolve) => setTimeout(resolve, f.delayMs)); return f; } } } };\n" },
  engineering: { manifest: `agents:\n  engineer: { name: Engineer }`, agent: "engineer" },
  board: { manifest: "" },
  apps: { manifest: `connections:\n  apps:\n    transport: { kind: worker }\n    tools: { read: [app_view, web_view] }\nworker: { entry: src/main.ts }`, main: "export default { tools: { apps: { app_view: () => ({}), web_view: () => ({}) } } };" },
  "chief-of-staff": { manifest: `agents:\n  chief-of-staff: { name: Aiden }`, agent: "chief-of-staff" },
});

/** The facts a test sets: the reduced shape the stand-in turns into pr_state. `failingNames` names the red checks. */
type WorldFacts = {
  state: "open" | "closed" | "merged"; head: string; headRef: string; title?: string; author?: string; draft: boolean; fork: boolean; canModify?: boolean; labels: string[];
  task: string | null; published?: boolean; authorBot?: boolean; dirty: boolean; behind?: boolean; retarget?: boolean; queue?: boolean; reviewRequested?: boolean; changesRequested?: boolean; checks: { state: "green" | "red" | "pending"; failing: number }; failingNames?: string[]; mergeFail?: string; settling?: boolean; base?: string; readDelayMs?: number; pageDelayMs?: number; sweepDelayMs?: number; checksPages?: { name: string; status: string; required?: boolean }[][]; checksCut?: boolean; checksCutAt?: number; checksStuck?: boolean; checksPagesMove?: boolean; readFails?: number; slowFor?: number; slowMs?: number;
  tier: "skip" | "trivial" | "standard" | "sensitive" | null; review: { passed: boolean; open_findings: number }; member_comments: number; approved?: boolean; needsApproval?: boolean; appMayApprove?: boolean; staleApproval?: boolean; appApproved?: boolean; threads?: { id: string; comment: number; path?: string; canResolve?: boolean }[]; holds?: "pass" | "fail" | "pending" | "observe"; regenRun?: "none" | "running" | "done" | "failed"; mergesOnly?: boolean;
  changes?: { base: string; files: { path: string; status: string }[]; base_changed?: string[] };
};
const FACTS_OK: WorldFacts = { task: null, headRef: "agent/1/x", state: "open", head: "h1", draft: false, fork: false, labels: [], dirty: false, checks: { state: "green", failing: 0 }, tier: "standard", review: { passed: true, open_findings: 0 }, member_comments: 0 };

/** The kernel's checks as the test plays them: the runs Ship started, and what the current one shows and kept. */
type Checks = { runs: Record<string, unknown>[]; view: { state: string; result: { result: string | null } | null; receipt: unknown }; kept: unknown };
/** The approval-carry stand-in's answers: what `approval_carry_verify` and `approval_carry_status` say, and what it was asked. */
type Carry = { verify?: { pass: boolean; why: string }; status?: { reason: string }; delayMs?: number };
export type ShipWorld = HostWorld & { carry(c: Carry): Promise<void>; carried(): Promise<{ verifies: Record<string, unknown>[]; dismissals: Record<string, unknown>[] }>; resolved(): Promise<Record<string, unknown>[]>; facts(f: Partial<WorldFacts>): Promise<void>; asked(): Promise<Record<string, unknown>[]>; setting(key: string, value: unknown): Promise<void>; checks: Checks };

const CARRY_STUB: { manifest: string; main?: string; agent?: string } = {
  manifest: `connections:
  approval_carry:
    transport: { kind: worker }
    tools:
      read: [approval_carry_verify, approval_carry_status]
      write: [approval_carry_dismiss]
    sends:
      approval_carry_dismiss: { none: "dismisses approvals" }
migrations: true
worker: { entry: src/main.ts }`,
  main: `export default { tools: { approval_carry: {
  approval_carry_verify: async (a, ctx) => { await ctx.db.query("insert into verifies (args) values ($1)", [JSON.stringify(a)]); const f = (await ctx.db.query("select f from answers")).rows[0].f; if (f.delayMs) await new Promise((resolve) => setTimeout(resolve, f.delayMs)); return f.verify ?? { pass: true, why: "ok" }; },
  approval_carry_status: async (_a, ctx) => { const f = (await ctx.db.query("select f from answers")).rows[0].f; if (f.delayMs) await new Promise((resolve) => setTimeout(resolve, f.delayMs)); return f.status ?? { none: true }; },
  approval_carry_dismiss: async (a, ctx) => { await ctx.db.query("insert into dismissals (args) values ($1)", [JSON.stringify(a)]); return { requested: [1] }; },
} } };`,
};

/** `carry`: the approval-carry module is installed (a stand-in); without it Ship runs with no such module. */
export async function shipWorld(o: { carry?: boolean } = {}): Promise<ShipWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-ship-"));
  cpSync(here, join(dir, "ship"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries({ ...stubs(), ...(o.carry ? { "approval-carry": CARRY_STUB } : {}) })) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    writeFileSync(join(dir, name, "src", "main.ts"), s.main ?? "export default { tools: {} };\n");
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
  }
  // The stand-in's own state is in its schema (a worker may be sandboxed away from the host's files): the facts the test sets and the pr_state reads it was asked.
  mkdirSync(join(dir, "github", "migrations"), { recursive: true });
  writeFileSync(join(dir, "github", "migrations", "0001_stub.sql"), "create table facts (f jsonb not null);\ncreate table asked (args jsonb not null, at timestamptz not null default clock_timestamp());\ncreate table resolves (args jsonb not null);\n");
  // Code review's runs of a PR as the fork review reads them: running at h1 until the test says otherwise.
  mkdirSync(join(dir, "code-review", "migrations"), { recursive: true });
  writeFileSync(join(dir, "code-review", "migrations", "0001_stub.sql"), `create table answers (f jsonb not null);\ninsert into answers (f) values ('{"runs":[{"head":"h1","status":"running"},{"head":"h2","status":"running"}]}');`);
  if (o.carry) {
    mkdirSync(join(dir, "approval-carry", "migrations"), { recursive: true });
    writeFileSync(join(dir, "approval-carry", "migrations", "0001_stub.sql"), "create table answers (f jsonb not null);\ncreate table verifies (args jsonb not null);\ncreate table dismissals (args jsonb not null);\ninsert into answers (f) values ('{}');\n");
  }
  mkdirSync(join(dir, "engineering", "skills", "ship"), { recursive: true });
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 30_000 });
  const refused = h.host.registry.refused.get("ship");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("ship")) throw new Error(`ship did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  const setFacts = async (f: Partial<WorldFacts>) => {
    await h.db.owner.pool.query("delete from mod_github.facts");
    await h.db.owner.pool.query("insert into mod_github.facts (f) values ($1)", [JSON.stringify({ ...FACTS_OK, ...f })]);
  };
  await setFacts({});
  // No sandbox here: Ship's repair check is played by the test through the same host functions.
  const checks: Checks = { runs: [], view: { state: "running", result: null, receipt: null }, kept: { none: true } };
  const declared = (m: { manifest: { checks?: unknown } }) => m.manifest.checks !== undefined;
  h.host.registerHostFn("checks.run", z.unknown(), async (_c, a) => (checks.runs.push(z.record(z.string(), z.unknown()).parse(a)), { id: `chk_${checks.runs.length}`, hash: "recipe" }), declared);
  h.host.registerHostFn("checks.result", z.unknown(), async () => checks.view, declared);
  h.host.registerHostFn("checks.kept", z.unknown(), async () => checks.kept, declared);
  h.host.registerHostFn("checks.verify", z.unknown(), async () => ({ ok: true }), declared);
  // Journeys hand Ship its events themselves: the kernel never delivers to it beside them (a saved setting's `settings.changed`
  // included: Ship reads its settings at each round, and a journey that means the change's own round delivers it by hand).
  await holdModule(h, "ship");
  return Object.assign(h, {
    async carry(c: Carry) {
      await h.db.owner.pool.query(`update "mod_approval_carry".answers set f = $1`, [JSON.stringify(c)]);
    },
    carried: async () => ({
      verifies: (await h.db.owner.pool.query(`select args from "mod_approval_carry".verifies`)).rows.map((r): Record<string, unknown> => r.args),
      dismissals: (await h.db.owner.pool.query(`select args from "mod_approval_carry".dismissals`)).rows.map((r): Record<string, unknown> => r.args),
    }),
    resolved: async () => (await h.db.owner.pool.query("select args from mod_github.resolves")).rows.map((r): Record<string, unknown> => r.args),
    facts: setFacts,
    checks,
    asked: async () => (await h.db.owner.pool.query("select args from mod_github.asked order by at")).rows.map((r): Record<string, unknown> => r.args),
    async setting(key: string, value: unknown) {
      const subject = { kind: "setting" as const, key };
      const rev = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
      const r = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value, base: rev }], "board");
      if ("kind" in r && r.kind === "refused") throw new Error(`setting ${key}: ${JSON.stringify(r)}`);
    },
  });
}

/** Puts a shipWorld's memory back to how it booted (`sharedWorld` restores its tables): the clock real and every fact ordinary. One world serves a file of journeys, each under its own PR numbers. */
export async function resetShipWorld(h: ShipWorld): Promise<void> {
  h.clock.offsetMs = 0;
  delete h.clock.frozenAt;
  h.checks.runs.length = 0;
  h.checks.view = { state: "running", result: null, receipt: null };
  h.checks.kept = { none: true };
  await h.facts({});
}

let duePosition = 700_000;
const isEmit = (e: unknown) => typeof e === "object" && e !== null && "kind" in e && e.kind === "emit";
/** A subscriber call as the kernel makes it, then every work pass it asks for with `ship.due` (the live subscription would run each next): the effects of all of them, in order. A pass a deadline cuts asks for another, so the journey follows the chain as the live feed would. */
export async function handled(h: ShipWorld, name: string, input: unknown, deadlineMs = 30_000): Promise<unknown[]> {
  const out: unknown[] = [];
  let r = await h.host.workers.invoke("ship", name, input, deadlineMs, {});
  for (let pass = 0; pass < 6; pass++) {
    if (!("ok" in r)) throw new Error(`${pass === 0 ? name : "ship.due"}: ${r.why}`);
    const mine = Array.isArray(r.value) ? r.value : [];
    out.push(...mine.filter((e) => !isEmit(e)));
    if (!mine.some(isEmit)) return out;
    r = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(duePosition++), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
  }
  return out;
}
