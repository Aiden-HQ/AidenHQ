// Loads the real approval-carry module beside stand-ins for the modules it names. The `github_checker` stand-in answers every read
// from rows the test writes and the module's writes are the effects its subscriber returns (`posts()` records them). The kernel's
// real check host functions and rows stand behind `checks.run`; a test ends a judge check as the reconciler would (`finishJudge`).
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindCheckFns } from "../../../src/code/index.ts";
import { checkResult, resultHash, runCheck, signReceipt, verifyReceipt, type CodeHost } from "../../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;
const SIGNER = "receipt-signer-for-tests";
export const REPO = "acme/api";
export const sha = (c: string) => c.repeat(40).slice(0, 40);

const STUBS: Record<string, { manifest: string; main?: string; agent?: string; migration?: string }> = {
  "chief-of-staff": { manifest: "agents:\n  chief-of-staff: { name: Aiden }", agent: "chief-of-staff" },
  github: {
    manifest: `sources:
  github:
    connection: github
    reads: [github_issue_read]
connections:
  github:
    transport: { kind: worker }
    tools: { read: [github_issue_read], write: [], destructive: [] }
  github_checker:
    transport: { kind: worker }
    tools:
      read: [checker_pr, checker_base_at, checker_open_prs, checker_reviews, checker_commits, checker_threads, checker_compare]
      write: [checker_check_run, checker_request_reviewers]
      destructive: [checker_dismiss_review]
      review: { checker_dismiss_review: none }
    sends:
      checker_check_run: { none: "a stand-in with no effect" }
      checker_request_reviewers: { none: "a stand-in with no effect" }
      checker_dismiss_review: { none: "a stand-in with no effect" }
migrations: true
worker: { entry: src/main.ts }`,
    migration: "create table answers (k text primary key, v jsonb not null); create table reads (k text not null);",
    main: `const answer = async (ctx, k) => { const r = (await ctx.db.query("select v from answers where k = $1", [k])).rows[0]; if (!r) throw new Error("the stand-in has no answer for " + k); return r.v; };
const seen = async (ctx, k) => { await ctx.db.query("insert into reads (k) values ($1)", [k]); };
const pause = async (ctx) => { const r = (await ctx.db.query("select v from answers where k = 'slow'")).rows[0]; if (r && Number(r.v) > 0) await new Promise((done) => setTimeout(done, Number(r.v))); };
export default { tools: { github: { github_issue_read: () => ({}) }, github_checker: {
  checker_pr: async (a, ctx) => { await seen(ctx, "checker_pr"); await pause(ctx); const v = await answer(ctx, "pr:" + a.number); if (v === "app_required") throw new Error("app_required: the checker App is not installed on " + a.repo + ", or is not set up"); return v; },
  checker_reviews: async (a, ctx) => ({ reviews: await answer(ctx, "reviews:" + a.number) }),
  checker_commits: async (a, ctx) => ({ commits: await answer(ctx, "commits:" + a.number).catch(() => []) }),
  checker_threads: async (a, ctx) => ({ comments: await answer(ctx, "threads:" + a.number).catch(() => []) }),
  checker_base_at: async (a, ctx) => ({ base_ref: await answer(ctx, "base_at") }),
  checker_open_prs: async (a, ctx) => { const v = await answer(ctx, "open_prs").catch(() => []); if (v === "app_required") throw new Error("app_required: the checker App is not installed on " + a.repo + ", or is not set up"); return { prs: v }; },
  checker_compare: (a, ctx) => answer(ctx, "compare:" + a.base + ">" + a.head),
  checker_check_run: () => ({ id: 1 }), checker_request_reviewers: () => ({}), checker_dismiss_review: () => ({}),
} } };`,
  },
};

type Review = { id: number; reviewer?: string; state?: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED"; commit: string; at?: string; writer?: boolean };
type Compare = { status: "ahead" | "behind" | "diverged" | "identical"; merge_base: string };
type Effect = { position: string; kind: string; connection?: string; tool?: string; args?: Record<string, unknown> };

export type ApprovalCarryWorld = HostWorld & {
  /** The PR's live facts (number 7 unless given). */
  pr(f: { head: string; base_ref?: string; state?: "OPEN" | "CLOSED" | "MERGED"; title?: string; body?: string }, n?: number): Promise<void>;
  reviews(list: Review[], n?: number): Promise<void>;
  /** `base>head` -> how head stands to base. Anything unnamed refuses loudly. */
  compare(map: Record<string, Compare>): Promise<void>;
  baseAt(ref: string): Promise<void>;
  openPrs(list: { number: number; head: string }[] | "app_required"): Promise<void>;
  setting(key: string, value: unknown): Promise<void>;
  /** The checker PR read takes `ms`, as a slow vendor does. */
  slow(ms: number): Promise<void>;
  /** How many GitHub checker reads the stand-in answered for `tool`. */
  reads(tool: string): Promise<number>;
  /** Delivers a feed event to the subscriber and returns the effects it owes. */
  github(kind: string, data: Record<string, unknown>, extra?: { author?: string; position?: string }): Promise<Effect[]>;
  /** Delivers a kernel or module event. */
  deliver(handler: "on_core" | "on_own" | "on_due", kind: string, body: Record<string, unknown>, position?: string): Promise<Effect[]>;
  /** Delivers one work-pass batch under a call deadline, as the kernel does. */
  duePass(events: { kind: string; body?: Record<string, unknown>; position?: string }[], deadlineMs?: number): Promise<Effect[]>;
  /** The call effects the subscriber returned so far (the module's writes). */
  posts(): Effect[];
  /** The judge checks started so far, as the check's own spec. */
  runs(): Promise<{ state: string; spec: Record<string, string> }[]>;
  /** Calls one of the module's tools as the board or an agent would (bound to its connection), under a call deadline. */
  tool(name: string, args: Record<string, unknown>, deadlineMs?: number): Promise<unknown>;
  /** Puts the world back to how it booted (no PR facts, ratings, effects or saved settings): one world serves a file of journeys. */
  reset(): Promise<void>;
  /** Ends the newest judge check still running with a result, as the kernel's reconciler does, and delivers `check.finished`. */
  finishJudge(result: Record<string, unknown>, o?: { verdict?: "pass" | "fail"; forged?: boolean; unbound?: boolean; missed?: boolean }): Promise<Effect[]>;
};

export async function approvalCarryWorld(): Promise<ApprovalCarryWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-approval-carry-"));
  cpSync(here, join(dir, "approval-carry"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    writeFileSync(join(dir, name, "src", "main.ts"), s.main ?? "export default { tools: {} };\n");
    if (s.migration) {
      mkdirSync(join(dir, name, "migrations"), { recursive: true });
      writeFileSync(join(dir, name, "migrations", "0001_stub.sql"), s.migration);
    }
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
  }
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 30_000 });
  const refused = h.host.registry.refused.get("approval-carry");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("approval-carry")) throw new Error(`approval-carry did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  // The world hands every handler its events itself (`github`, `deliver`, `finishJudge`). The kernel's own delivery of the same
  // events (a settings.changed, the module's own reevaluate request) raced it and, on a loaded runner, acted first, so the test's
  // delivery found nothing left to do: the module's subscriptions are parked (a resync keeps a row's state).
  // The kernel re-syncs the module's rows in the background (the start-up retry of the stand-in github's undeclared source), a
  // transaction that locks them one by one in `subscribes:` order. One statement over all of them took the locks in heap order and
  // deadlocked with it ("deadlock detected" on core.subscriptions, on main's CI): the park takes them in the same order.
  const handlers = Object.values(h.host.registry.modules.get("approval-carry")?.manifest.subscribes ?? {}).map((s) => s.handler);
  if (handlers.length !== 4) throw new Error(`approval-carry has ${handlers.length} subscriptions, not its four`);
  await h.core.store.tx(async (tx) => {
    for (const handler of handlers) {
      const parked = await tx.query("update core.subscriptions set state = 'behind' where owner_kind = 'module' and module = 'approval-carry' and handler = $1", [handler]);
      if (parked.rowCount !== 1) throw new Error(`approval-carry's ${handler} subscription is missing`);
    }
  });
  h.host.registerOpNamespace("page", (await import("zod")).z.string().regex(/^[a-z][a-z0-9-]{0,30}$/));
  const store = h.core.store, limits = h.core.settings.limits;
  const reach: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => r, openPulls: async () => [] };
  bindCheckFns(h.host, { store, ws: h.ws, codeHost: reach, listed: () => true, checks: { run: (b) => runCheck(store, b, { limits }), result: checkResult, verify: (r, b) => verifyReceipt(SIGNER, r, b), kept: async () => undefined } });

  const answer = (k: string, v: unknown) => h.db.owner.pool.query("insert into mod_github.answers (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v", [k, JSON.stringify(v)]);
  const sent: Effect[] = [];
  let pos = 1_000;
  const invoke = async (op: string, events: unknown[], deadlineMs = 30_000): Promise<Effect[]> => {
    const r = await h.host.workers.invoke("approval-carry", op, { events }, deadlineMs, {});
    if (!("ok" in r)) throw new Error(`${op}: ${r.why}`);
    const out = Array.isArray(r.value) ? r.value : [];
    sent.push(...out);
    return out;
  };
  // The kernel's own consumer runs the module's subscriptions; the world parks them so it never delivers (`state = 'behind'`).
  // A pass is still drained before each hand delivery: if the park were lost the kernel's copy would land first and the hand
  // delivery below would find nothing to do, so a regression fails the same way every run rather than once under load.
  return Object.assign(h, {
    async reset() {
      sent.length = 0;
    },
    pr: (f: Parameters<ApprovalCarryWorld["pr"]>[0], n = 7) => answer(`pr:${n}`, { state: "OPEN", base_ref: "main", title: "Add the export", body: "", ...f }).then(() => undefined),
    reviews: (list: Review[], n = 7) => answer(`reviews:${n}`, list.map((r) => ({ reviewer: "maya", state: "APPROVED", at: `2026-12-07T10:00:${String(r.id).padStart(2, "0")}Z`, writer: true, ...r }))).then(() => undefined),
    compare: async (map: Record<string, Compare>) => void (await Promise.all(Object.entries(map).map(([k, v]) => answer(`compare:${k}`, v)))),
    baseAt: (ref: string) => answer("base_at", ref).then(() => undefined),
    openPrs: (list: { number: number; head: string }[] | "app_required") => answer("open_prs", list).then(() => undefined),
    slow: (ms: number) => answer("slow", ms).then(() => undefined),
    reads: async (tool: string) => Number((await h.db.owner.pool.query("select count(*)::int as n from mod_github.reads where k = $1", [tool])).rows[0]?.n ?? 0),
    async setting(key: string, value: unknown) {
      const subject = { kind: "setting" as const, key };
      const rev = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
      const r = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value, base: rev }], "board");
      if ("kind" in r && r.kind === "refused") throw new Error(`setting ${key}: ${JSON.stringify(r)}`);
    },
    github: (kind, data, extra = {}) => invoke("subscriber:approval-carry.on_github", [{ position: extra.position ?? String(pos++), source: "github", kind, actor: { kind: "connector", connection: "github" }, body: { resource: REPO, ...(extra.author ? { author: extra.author } : {}), data } }]),
    deliver: async (handler, kind, body, position) => {
      await h.core.pass();
      return invoke(`subscriber:approval-carry.${handler}`, [{ position: position ?? String(pos++), source: "core", kind, actor: { kind: "system" }, body }]);
    },
    duePass: async (events, deadlineMs = 30_000) => {
      await h.core.pass();
      return invoke("subscriber:approval-carry.on_due", events.map((e) => ({ position: e.position ?? String(pos++), source: "core", kind: e.kind, actor: { kind: "system" }, body: e.body ?? {} })), deadlineMs);
    },
    posts: () => sent.filter((e) => e.kind === "call"),
    runs: async () => (await h.core.store.pool.query("select state, spec->'spec' as spec from core.sandboxes where kind = 'check' order by deadline_at, id")).rows.map((r) => ({ state: String(r.state), spec: r.spec })),
    async tool(name, args, deadlineMs = 30_000) {
      const r = await h.host.workers.invoke("approval-carry", `tool:approval_carry.${name}`, args, deadlineMs, { bound: { connection: "approval_carry", account: "default" } });
      if (!("ok" in r)) throw new Error(r.why);
      return r.value;
    },
    async finishJudge(result, o = {}) {
      const r = (await h.db.owner.pool.query(`select check_id, repo, head from "mod_approval_carry".ratings where state = 'running' and check_id is not null order by id desc limit 1`)).rows[0];
      if (!r) throw new Error("no judge run is running");
      const spec = (await h.core.store.pool.query("select spec from core.sandboxes where id = $1", [r.check_id])).rows[0]?.spec;
      const bound = (await h.db.owner.pool.query(`select head, approved, base_merged, approved_base, model, context from "mod_approval_carry".ratings where check_id = $1`, [r.check_id])).rows[0];
      const body = JSON.stringify(o.unbound ? result : { ...result, bound });
      const receipt = signReceipt(o.forged ? "not-the-kernels-key-0123456789" : SIGNER, {
        check: String(r.check_id), repo: String(r.repo), head: String(r.head), run: "approval-carry-judge", judge: null, policy: null, hash: String(spec.recipe.hash),
        verdict: o.verdict ?? "pass", ran: true, summary: o.verdict === "fail" ? "the judge failed" : "the judge answered", at: new Date().toISOString(), result: resultHash(body),
      });
      await h.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now(), result = $2, receipt = $3 where id = $1", [r.check_id, JSON.stringify({ exitCode: 0, timedOut: false, verdict: null, result: body, log: "" }), JSON.stringify(receipt)]);
      // `missed`: the check ended but its `check.finished` never reached the module.
      if (o.missed) return [];
      return invoke("subscriber:approval-carry.on_core", [{ position: String(pos++), source: "core", kind: "check.finished", actor: { kind: "system" }, body: { sandbox: r.check_id, verdict: receipt.verdict } }]);
    },
  } satisfies Omit<ApprovalCarryWorld, keyof HostWorld>);
}
