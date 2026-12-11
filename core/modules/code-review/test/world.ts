// Loads the real code-review module beside stand-ins for the modules it names, the owner's saved `code_review` setting, and a github stand-in whose `github_pr_files` answers from a file the test writes.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { bindCheckFns, codePart } from "../../../src/code/index.ts";
import { checkResult, resultHash, runCheck, signReceipt, verifyReceipt, type CodeHost } from "../../../src/sandbox/index.ts";
import { drainModule, holdModule, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { append } from "../../../src/events/index.ts";

const here = new URL("..", import.meta.url).pathname;

const STUBS: Record<string, { manifest: string; main?: string; skills?: string[]; agent?: string }> = {
  "chief-of-staff": { manifest: "agents:\n  chief-of-staff: { name: Aiden }", agent: "chief-of-staff" },
  tasks: { manifest: "", skills: ["delegate-work"] },
  apps: { manifest: "connections:\n  apps:\n    transport: { kind: worker }\n    tools: { read: [app_view] }\nworker: { entry: src/main.ts }" },
  github: {
    manifest: `settings:
  github_fleet_org:
    title: Fleet org
    default: ""
    read_by: [code-review]
    writers: [owner]
connections:
  github:
    transport: { kind: worker }
    tools:
      read: [github_pr_files, github_pr_threads, repo_permission, repo_head, github_issue_read, pr_facts, setup_pending, pr_review_runs]
      write: [github_pr_review, github_pr_line_comment, github_issue_comment, github_commit_status, pr_setup, github_pr_thread_resolve]
    sends:
      github_pr_review: { none: "a stand-in with no effect" }
      github_pr_line_comment: { none: "a stand-in with no effect" }
      github_issue_comment: { none: "a stand-in with no effect" }
      github_commit_status: { none: "a stand-in with no effect" }
      pr_setup: { none: "a stand-in with no effect" }
      github_pr_thread_resolve: { none: "a stand-in with no effect" }
migrations: true
worker: { entry: src/main.ts }`,
    main: `import { readFileSync } from "node:fs";
// The answers are the test's: one row in the stand-in's schema, rewritten per journey.
const ans = async (ctx) => (await ctx.db.query("select f from answers")).rows[0].f;
export default { tools: { github: {
  // A list answers for every PR; a path is read at each call, as \`{ "<repo>#<number>": [file, …] }\` (the evals' replay rewrites it per event).
  github_pr_files: async (a, ctx) => {
    await ctx.db.query("insert into reads (tool) values ('github_pr_files')");
    const answer = await ans(ctx);
    if (answer.slow) await new Promise((r) => setTimeout(r, Number(answer.slow)));
    if (Array.isArray(answer.pages)) return a.patches ? { files: answer.pages.flatMap((x) => x.files ?? []) } : answer.pages[Number(a.offset) || 0] ?? { files: [] };
    if (answer.files_fail) throw new Error("GitHub is down");
    // A journey may hold a classification between its row read and its write: the file read waits on a named advisory lock.
    if (answer.hold) await ctx.db.query("select pg_advisory_xact_lock($1)", [Number(answer.hold)]);
    const FILES = answer.files;
    return { files: Array.isArray(FILES) ? FILES : JSON.parse(readFileSync(FILES, "utf8"))[String(a.repo).toLowerCase() + "#" + a.number] ?? [] };
  },
  repo_permission: (a) => ({ member: a.login === "maya" }),
  repo_head: (a) => ({ repo: a.repo, branch: "main", sha: a.ref ?? "f".repeat(40), truncated: false, paths: [["src/a.ts", "package.json"][a.from ?? 0]], ...((a.from ?? 0) === 0 ? { next_from: 1 } : {}) }),
  github_pr_threads: async (a, ctx) => {
    await ctx.db.query("insert into reads (tool) values ('github_pr_threads')");
    const f = await ans(ctx);
    if (f.thread_slow) await new Promise((r) => setTimeout(r, Number(f.thread_slow)));
    if (Array.isArray(f.thread_pages)) return f.thread_pages[Number(a.offset) || 0] ?? { threads: [] };
    return f.threads;
  }, github_issue_read: async (_a, ctx) => (await ans(ctx)).pr,
  // A PR the test names in \`live\` (\`{ "<number>": facts }\`, or "fail" for a failing read) answers as GitHub has it now; any other answers from \`pr\`.
  pr_facts: async (a, ctx) => {
    await ctx.db.query("insert into reads (tool) values ('pr_facts')");
    const f = await ans(ctx);
    const live = (f.live ?? {})[String(a.number)];
    if (live === "fail") throw new Error("GitHub is down");
    if (live) return { state: "OPEN", base: "e".repeat(40), base_ref: "main", draft: false, fork: false, author: "dev", merged: false, merge_parent: null, ...live };
    const x = f.pr ?? {}; const pull = x.pull_request ?? {};
    return { state: x.state === "open" ? "OPEN" : "CLOSED", head: pull.head_sha, base_ref: pull.base, merged: pull.merged === true, merge_parent: pull.merge_parent ?? null, ...(pull.changed_files === undefined ? {} : { changed_files: pull.changed_files }) };
  },
  github_pr_review: () => ({}), github_pr_line_comment: () => ({}), github_issue_comment: () => ({}), github_commit_status: () => ({}), github_pr_thread_resolve: () => ({}),
  // A journey may have GitHub refuse the setup PR (\`refuse_setup\`), so its word never says delivered.
  pr_setup: async (_a, ctx) => { if ((await ans(ctx)).refuse_setup) throw new Error("nothing to add"); return {}; },
  // The review and line-comment markers on the PR, as the test names them ({ reviews: [{ run, commit }], comments: [...] }); \`fail\` makes the read fail.
  pr_review_runs: async (_a, ctx) => { await ctx.db.query("insert into reads (tool) values ('pr_review_runs')"); const m = (await ans(ctx)).markers ?? { reviews: [], comments: [] }; if (m.fail) throw new Error("GitHub is down"); return m; },
  // The open setup PR the test names (or none): { pr: { number, files } }.
  setup_pending: async (_a, ctx) => {
    await ctx.db.query("insert into reads (tool) values ('setup_pending')");
    const f = await ans(ctx);
    if (f.setup_slow) await new Promise((r) => setTimeout(r, Number(f.setup_slow)));
    return f.pending;
  }
} } };`,
  },
};

export type ReviewWorld = HostWorld;

type FileStat = { filename: string; previous_filename?: string; additions: number; deletions: number; patch?: string };

/** `files`: what the github stand-in answers for every PR (the module reads them to classify the head), or a JSON file's path read at each call, keyed `<repo>#<number>`; `pr`: its github_issue_read answer. */
export async function reviewWorld(settings: Record<string, unknown>, files: FileStat[] | string = [], pr: unknown = {}, pending: unknown = { pr: null }, threads: unknown = {}): Promise<ReviewWorld> {
  const h = await bootReviewWorld();
  await resetReviewWorld(h, settings, files, pr, pending, threads);
  return h;
}

/** A file's journeys share one world: the same arguments as `reviewWorld`, applied to a world `sharedWorld` has put back (`sharedWorld(bootReviewWorld, resetReviewWorld)`). */
export async function resetReviewWorld(h: ReviewWorld, settings: Record<string, unknown>, files: FileStat[] | string = [], pr: unknown = {}, pending: unknown = { pr: null }, threads: unknown = {}): Promise<void> {
  seen.delete(h);
  keptFiles.clear();
  // The module's tick heals PRs by itself each minute: a journey delivers it when it means to (`tick`), never at random.
  await h.core.store.pool.query("update core.module_ticks set next_at = 'infinity' where module = 'code-review'");
  await h.db.owner.pool.query("insert into mod_github.answers (f) values ($1)", [JSON.stringify({ files, pr, pending, threads })]);
  // The owner's save is the real settings path: the module reads its setting through `settings.read`.
  const current = (await h.core.settings.read(h.ws, [{ kind: "setting", key: "code_review" }]))[0];
  const saved = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "setting", key: "code_review" }, value: settings.code_review ?? { repos: [] }, base: current?.rev ?? 0 }], "board");
  if ("code" in saved) throw new Error(`could not save code_review: ${saved.code}`);
  if (typeof settings.github_fleet_org === "string") {
    const fleet = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "setting", key: "github_fleet_org" }, value: settings.github_fleet_org, base: 0 }], "board");
    if ("code" in fleet) throw new Error(`could not save github_fleet_org: ${fleet.code}`);
  }
  // The saves' `settings.changed` is delivered now, while the journey has no PR: a later `drain` must not mark its PRs due with it.
  await drain(h);
}

export async function bootReviewWorld(): Promise<ReviewWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-code-review-"));
  cpSync(here, join(dir, "code-review"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    if (name === "github") {
      mkdirSync(join(dir, name, "migrations"), { recursive: true });
      writeFileSync(join(dir, name, "migrations", "0001_stub.sql"), "create table answers (f jsonb not null);\n-- Each GitHub read the module made, so a test can see the event path makes none.\ncreate table reads (tool text not null);\n");
    }
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    writeFileSync(join(dir, name, "src", "main.ts"), (s.main ?? "export default { tools: {} };\n"));
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
    for (const skill of s.skills ?? []) {
      mkdirSync(join(dir, name, "skills", skill), { recursive: true });
      writeFileSync(join(dir, name, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: A stand-in skill.\n---\nStand-in.\n`);
    }
  }
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 30_000, parts: { code: codePart } });
  // The module's tick heals PRs by itself each minute: a journey delivers it when it means to (`tick`), never at random.
  await h.core.store.pool.query("update core.module_ticks set next_at = 'infinity' where module = 'code-review'");
  const refused = h.host.registry.refused.get("code-review");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("code-review")) throw new Error(`code-review did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  // The Board registers `page` with its page routes; this world has no Board.
  h.host.registerOpNamespace("page", z.string().regex(/^[a-z][a-z0-9-]{0,30}$/));
  // The kernel's real check host functions and check rows, with no launcher: a test ends a check as the reconciler would (finishCheck).
  const store = h.core.store, limits = h.core.settings.limits;
  const reach: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => r, openPulls: async () => [] };
  bindCheckFns(h.host, { store, ws: h.ws, codeHost: reach, listed: () => true, checks: { run: (b) => runCheck(store, b, { limits }), result: checkResult, verify: (r, b) => verifyReceipt(SIGNER, r, b), kept: async (id) => {
    const slow = keptSlow.get(id);
    if (slow) await new Promise((r) => setTimeout(r, slow));
    return keptFiles.has(id) ? Buffer.from(keptFiles.get(id)!, "utf8") : undefined;
  } } });
  // Journeys hand the module its events themselves: the kernel delivers to it only when one says so (`drain`).
  await holdModule(h, "code-review");
  return h;
}

/** The kernel delivers what the module's subscriptions are owed (the events tools and handlers logged since the last drain), with
 *  its real effects (calls filed, sent, their outcomes delivered back), until nothing is moving. */
export const drain = (h: HostWorld): Promise<void> => drainModule(h, "code-review");

/** The file a check left at /aidenhq-out/keep, by check id: a test sets it before the check ends. */
export const keptFiles = new Map<string, string>();
/** How long a check's kept records take to be read, as a slow host does. */
export const keptSlow = new Map<string, number>();
const SIGNER = "receipt-signer-for-tests";
const seen = new WeakMap<HostWorld, Set<string>>();

/** The review runs started as checks since the last call, as the work markers a delivery used to file. */
export async function newRuns(h: HostWorld): Promise<{ kind: "create_task"; markers: string[] }[]> {
  const s = seen.get(h) ?? new Set<string>();
  seen.set(h, s);
  const { rows } = await h.db.owner.pool.query(`select id from "mod_code_review".runs where check_id is not null order by created_at, id`);
  const fresh = rows.map((r) => String(r.id)).filter((id) => !s.has(id));
  for (const id of fresh) s.add(id);
  return fresh.map((id) => ({ kind: "create_task", markers: [`review:${id}`] }));
}

// The deadline the kernel gives a subscriber's call: a work pass keeps its reserve out of it, so a shorter one leaves less room.
const CALL_MS = 30_000;
let position = 900_000;
let outcomePosition = 600_000;
/** Ends a run's check as the kernel's reconciler does (the row's record and a receipt signed with the test key, or another key
 *  when `forged`), then delivers its `check.finished` to the module. Returns what the module filed. */
export async function finishCheck(h: HostWorld, run: string, review: unknown, o: { verdict?: "pass" | "fail"; forged?: boolean; summary?: string; position?: string; settle?: boolean } = {}): Promise<unknown> {
  const r = (await h.db.owner.pool.query(`select check_id, repo, head from "mod_code_review".runs where id = $1`, [run])).rows[0];
  if (!r?.check_id) throw new Error(`run ${run} has no check`);
  const spec = z.object({ recipe: z.object({ hash: z.string() }) }).parse((await h.core.store.pool.query("select spec from core.sandboxes where id = $1", [r.check_id])).rows[0]?.spec);
  const text = JSON.stringify(review);
  const receipt = signReceipt(o.forged ? "not-the-kernels-key-0123456789" : SIGNER, {
    check: String(r.check_id), repo: String(r.repo), head: String(r.head), run: "code-review", judge: null, policy: null, hash: spec.recipe.hash,
    verdict: o.verdict ?? "pass", ran: true, summary: o.summary ?? (o.verdict === "fail" ? "no finder finished" : "the code review came out"), at: new Date().toISOString(), result: resultHash(text),
  });
  await h.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now(), result = $2, receipt = $3 where id = $1", [r.check_id, JSON.stringify({ exitCode: 0, timedOut: false, verdict: null, result: text, log: "" }), JSON.stringify(receipt)]);
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_check_finished", { events: [{ position: o.position ?? String(position++), kind: "check.finished", body: { sandbox: r.check_id, verdict: receipt.verdict } }] }, CALL_MS, {});
  if (!("ok" in res)) throw new Error(res.why);
  // The handler only records the check: the work passes it asks for settle it and file the post.
  if (o.settle === false) return [];
  return settle(h);
}

let ticks = 0;
let duePosition = 700_000;
const noEmit = (v: unknown) => (Array.isArray(v) ? v.filter((e) => !(typeof e === "object" && e !== null && "kind" in e && e.kind === "emit")) : v);
/** One work pass, as a `code-review.due` hands it to the module: what it filed, and whether it asked for another pass. */
async function pass(h: HostWorld, deadlineMs = CALL_MS): Promise<{ filed: unknown[]; again: boolean }> {
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_post_outcome", { events: [{ position: String(duePosition++), kind: "code-review.due", body: {} }] }, deadlineMs, {});
  if (!("ok" in res)) throw new Error(res.why);
  const all = Array.isArray(res.value) ? res.value : [];
  const out = noEmit(all);
  return { filed: Array.isArray(out) ? out : [], again: all.length !== (Array.isArray(out) ? out.length : 0) };
}
/** The work pass an event handler asks for with its `code-review.due` (the next one the kernel would deliver). */
export async function workPass(h: HostWorld, deadlineMs = CALL_MS): Promise<unknown[]> {
  return (await pass(h, deadlineMs)).filed;
}
/** Work passes for as long as each asks for another (its own `code-review.due`: something is owed now), as the kernel would deliver
 *  them one after another. Returns what they filed. */
export async function settle(h: HostWorld): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let n = 0; n < 50; n++) {
    const p = await pass(h);
    out.push(...p.filed);
    if (!p.again) return out;
  }
  throw new Error("the work pass still asks for another after 50 passes");
}

/** Sets what the github stand-in's `pr_facts` answers for each PR named (`{ <number>: facts | "fail" }`), GitHub's state now. */
export async function setLive(h: HostWorld, live: Record<number, Record<string, unknown> | "fail">): Promise<void> {
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{live}', $1::jsonb)", [JSON.stringify(live)]);
}

/** Makes the github stand-in's `github_pr_files` fail (or answer again). */
export async function setFilesFail(h: HostWorld, fail: boolean): Promise<void> {
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{files_fail}', $1::jsonb)", [JSON.stringify(fail)]);
}

/** A batch of `github.pr_state` snapshots on the state subscription, then the work passes it asks for: the effects of all. */
export async function deliverState(h: HostWorld, events: unknown[]): Promise<unknown[]> {
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_state", { events }, CALL_MS, {});
  if (!("ok" in res)) throw new Error(res.why);
  const first = noEmit(res.value);
  return [...(Array.isArray(first) ? first : []), ...(await settle(h))];
}

/** A batch of pull request events, then the work passes it asks for: the effects of all, the passes' after the batch's. */
export async function deliverPr(h: HostWorld, events: unknown[]): Promise<unknown[]> {
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events }, CALL_MS, {});
  if (!("ok" in res)) throw new Error(res.why);
  const first = noEmit(res.value);
  return [...(Array.isArray(first) ? first : []), ...(await settle(h))];
}

/** The module's tick, delivered as the kernel's scheduler does on the module's own subscription. Returns what it filed.
 *  `deadlineMs`: how long the tick's call has. */
export async function tick(h: HostWorld, deadlineMs = CALL_MS): Promise<unknown> {
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_post_outcome", { events: [{ position: String(800_000 + ticks++), kind: "code-review.tick", body: { name: "heal" } }] }, deadlineMs, {});
  if (!("ok" in res)) throw new Error(res.why);
  return res.value;
}

/** A `call.outcome`, the kernel's word on a call the module filed (`body`: its ref, connection, tool, outcome, why), delivered to
 *  the module as the kernel does. Returns what it filed. */
export async function callOutcome(h: HostWorld, body: { ref: string; connection: string; tool: string; outcome: "delivered" | "failed" | "refused" | "unknown"; why?: string; position?: string }): Promise<unknown[]> {
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_post_outcome", { events: [{ position: String(outcomePosition++), kind: "call.outcome", body: { position: "0", ...body } }] }, CALL_MS, {});
  if (!("ok" in res)) throw new Error(res.why);
  const out = noEmit(res.value);
  return Array.isArray(out) ? out : [];
}

/** The kernel's `call.outcome` for a run's review post (once the post was delivered, failed or refused). Returns what it filed. */
export async function postOutcome(h: HostWorld, run: string, outcome: "delivered" | "failed" | "refused" | "unknown" = "delivered", why?: string): Promise<unknown[]> {
  // The post's ref names its send (`run@tries`): the outcome answers the newest one.
  const tries = Number((await h.db.owner.pool.query(`select post_tries from "mod_code_review".runs where id = $1`, [run])).rows[0]?.post_tries ?? 0);
  return callOutcome(h, { ref: `${run}@${tries}`, connection: "github", tool: "github_pr_review", outcome, ...(why ? { why } : {}) });
}

/** The same word on the post, logged as the kernel does and delivered by it (`drain`): the module's subscription to it, the pass
 *  it asks for and the calls that pass files (the head's status) all take the kernel's path. */
export async function postOutcomeLogged(h: HostWorld, run: string, outcome: "delivered" | "failed" | "refused" | "unknown", why?: string): Promise<void> {
  const tries = Number((await h.db.owner.pool.query(`select post_tries from "mod_code_review".runs where id = $1`, [run])).rows[0]?.post_tries ?? 0);
  const body = { position: "0", ref: `${run}@${tries}`, connection: "github", tool: "github_pr_review", outcome, ...(why ? { why } : {}) };
  await h.tx((w) => append(w.tx, w.ws, { source: "code-review", sourceId: `sub:test:${run}:${outcomePosition++}:call.outcome`, kind: "call.outcome", actor: { kind: "system" }, body }));
  await drain(h);
}

/** Makes `github_pr_files` answer these pages, one per offset, as GitHub does a large change. */
export async function setPages(h: HostWorld, pages: unknown[]): Promise<void> {
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{pages}', $1::jsonb)", [JSON.stringify(pages)]);
}

/** Makes every `github_pr_files` read take `ms`, as a slow code host answers a large diff. */
export async function setSlow(h: HostWorld, ms: number): Promise<void> {
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{slow}', $1::jsonb)", [JSON.stringify(ms)]);
}

/** Sets what the github stand-in's `pr_review_runs` answers: the markers on the PR (or a failing read). */
export async function setMarkers(h: HostWorld, markers: { reviews?: { run: string; commit: string }[]; comments?: { run: string; finding: string; comment?: number }[]; fail?: boolean }): Promise<void> {
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{markers}', $1::jsonb)", [JSON.stringify({ reviews: [], comments: [], ...markers })]);
}

/** Makes `github_pr_threads` answer these pages, one per offset, as GitHub does a PR with many review threads. */
export async function setThreadPages(h: HostWorld, pages: unknown[]): Promise<void> {
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{thread_pages}', $1::jsonb)", [JSON.stringify(pages)]);
}

/** Makes every `github_pr_threads` read take `ms`, as a slow code host does. */
export async function setThreadSlow(h: HostWorld, ms: number): Promise<void> {
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{thread_slow}', $1::jsonb)", [JSON.stringify(ms)]);
}

/** Makes every `setup_pending` read take `ms`, as a slow code host does. */
export async function setSetupSlow(h: HostWorld, ms: number): Promise<void> {
  await h.db.owner.pool.query("update mod_github.answers set f = jsonb_set(f, '{setup_slow}', $1::jsonb)", [JSON.stringify(ms)]);
}

/** How many GitHub reads the stand-in answered for `tool`. */
export async function reads(h: HostWorld, tool: string): Promise<number> {
  return Number((await h.db.owner.pool.query("select count(*)::int as n from mod_github.reads where tool = $1", [tool])).rows[0]?.n ?? 0);
}

/** Whether the due row for this PR is ready now. */
export async function dueNow(h: HostWorld, repo: string, number: number): Promise<boolean> {
  return Number((await h.db.owner.pool.query(`select 1 from "mod_code_review".due where repo = $1 and number = $2 and ready_at <= now()`, [repo, number])).rowCount ?? 0) > 0;
}
