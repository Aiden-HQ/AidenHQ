import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { entryOf, readConfig } from "../src/config.ts";
import { POST_CONFIRM_MS } from "../src/coverage.ts";
import { callOutcome, deliverPr, drain, finishCheck, newRuns, postOutcome, postOutcomeLogged, setLive, setMarkers, settle, tick, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";


export const A = "a".repeat(40);
export const B = "b".repeat(40);
export const C = "c".repeat(40);
export const BASE = "e".repeat(40);
export const REPO = "acme/app";
// These tests are about the engine's behaviour, not the default preset: they pin the trivial and standard tiers to explicit reviewers (a codex opening review, a codex-native push review).
export const STANDARD = {
  on_open: [{ engine: "codex", model: "~deepseek/deepseek-flash-latest", effort: "medium", mandatory: true }],
  on_push: [{ engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "low", mandatory: true }],
  push_rounds: 1,
};
export const TRIVIAL = { on_open: STANDARD.on_open, on_push: [], push_rounds: 0 };
export const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { trivial: TRIVIAL, standard: STANDARD } }] };

export const AGENT = randomUUID();
export async function tool(x: HostWorld, name: string, args: unknown, as: "agent" | "owner" | "external" = "agent") {
  const ref = as !== "owner" ? { ws: x.ws, agent: AGENT, task: randomUUID(), attempt: "a1", fence: 1, authority: as === "external" ? "external" : "owner" } : undefined;
  // as: the module's own reply, whose shape this test world's stand-ins fix
  const r = await x.host.workers.invoke("code-review", `tool:code_review.${name}`, args, 20_000, { bound: { connection: "code_review", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}
export async function op(x: HostWorld, name: string, input: unknown) {
  const r = await x.host.workers.invoke("code-review", name, input, 20_000, {});
  if (!("ok" in r)) throw new Error(`${name}: ${r.why}`);
  return r.value;
}
export const T = '"mod_code_review"';
export const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

let pos = 10_000_000;
/** The next event position: every journey hands the module events under positions of its own. */
export const nextPos = () => pos++;

export const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({
  position: String(nextPos()), kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base: BASE, base_ref: "main", author_kind: "owner", draft: false, fork: false, ...over } },
});
export type Effects = { kind: string; markers: string[]; title: string; agent: string; tool: string; args: { sha: string; context: string; state: string; description: string } }[];
// as: the module's own reply, whose shape this test world's stand-ins fix
export const deliverAll = (x: HostWorld, ...events: { position: string; kind: string; body: unknown }[]) => deliverPr(x, events) as Promise<Effects>;
// The work a delivery files and the review runs it started as checks; its head's status call is the other effect.
export const deliver = async (x: HostWorld, ...events: { position: string; kind: string; body: unknown }[]) => {
  const filed = (await deliverAll(x, ...events)).filter((e) => e.kind === "create_task");
  return [...filed, ...(await newRuns(x))];
};
/** A tool only queues and asks for the work pass: the kernel delivers it, and the pass lays the run's check. */
export const checked = async (x: HostWorld, run: string) => {
  await drain(x);
  expect(await rows(x, `select 1 from ${T}.runs where id = '${run}' and check_id is not null`)).toHaveLength(1);
};
/**
 * Fails a mandatory review, then the retry the work pass starts for it at once: the review then waits its 5-minute backoff,
 * its failure shown. Returns the retry's id and what its failure's pass filed.
 */
export const failTwice = async (x: HostWorld, run: string, o: { summary?: string; position?: string } = {}) => {
  await finishCheck(x, run, {}, { verdict: "fail", ...(o.summary ? { summary: o.summary } : {}) });
  await settle(x);
  const retry = String((await rows(x, `select r.id from ${T}.runs r, ${T}.runs f where f.id = '${run}' and r.repo = f.repo and r.number = f.number and r.head = f.head and r.engine = f.engine and r.model = f.model and r.id <> f.id and r.status = 'running' and r.check_id is not null`))[0]?.id);
  await newRuns(x);
  // as: the module's own reply, whose shape this test world's stand-ins fix
  const filed = (await finishCheck(x, retry, {}, { verdict: "fail", ...o })) as { tool?: string; ref?: string; position?: string; args?: { body: string; state?: string } }[];
  await settle(x);
  return { retry, filed };
};
/** The calls a handler returned, its own `code-review.due` asks left out. */
export const callsOf = <E extends { kind?: string }>(effects: E[]) => effects.filter((e) => e.kind !== "emit");
// as: the module's own reply, whose shape this test world's stand-ins fix
export const gate = async (x: HostWorld, head: string) => (await tool(x, "code_review_gate", { repo: REPO, number: 7, head })) as { ok: { verdict: string; reasons: { code: string }[]; requires_review: boolean } };
/** The whole report: every page of it, read as an agent does. */
export const wholeReport = async (x: HostWorld, repo: string, commit: string) => {
  let from = 0;
  let markdown = "";
  for (let i = 0; i < 20; i++) {
    // as: the module's own reply, whose shape this test world's stand-ins fix
    const r = (await tool(x, "code_review_report", { repo, commit, from })) as { ok?: { verdict: string; markdown: string; next_from: number | null; total_chars: number }; error?: string };
    if (!r.ok) return r;
    markdown += r.ok.markdown;
    if (r.ok.next_from === null) return { ok: { ...r.ok, markdown } };
    from = r.ok.next_from;
  }
  throw new Error("a report of more than 20 pages");
};
export const finish = async (x: HostWorld, run: string, findings: unknown[]) => {
  await finishCheck(x, run, { findings });
  await postOutcome(x, run);
};
export const imp = (id: string, over: Record<string, unknown> = {}) => ({ id, severity: "important", path: "src/a.ts", line: 3, ...over, title: `bug ${id}`, why: "w", evidence: "e" });

export const SMALL = [
  { filename: "src/a.ts", additions: 3, deletions: 0 },
  { filename: "src/b.ts", additions: 3, deletions: 0 },
  { filename: "src/c.ts", additions: 2, deletions: 0 },
];

/** The id of the trivial tier's opening review once a tick has started it as a check: a tick with too little of its call left
 *  leaves it queued for the next one. */
export async function startedTrivial(x: HostWorld): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const r = (await rows(x, `select id, check_id from ${T}.runs where engine = 'codex'`))[0];
    // as: the module's own reply, whose shape this test world's stand-ins fix
    if (typeof r?.check_id === "string") return r.id as string;
    await tick(x);
  }
  throw new Error("the trivial tier's opening review never started");
}

export async function headChanged(x: HostWorld, position: string) {
  // as: the module's own reply, whose shape this test world's stand-ins fix
  const raw = (await op(x, "subscriber:code-review.on_head_changed", { events: [{ position, kind: "code_review.head_changed", body: { resource: REPO, data: { repo: REPO, number: 7, head: A } } }] })) as { kind?: string }[];
  expect(raw.filter((e) => e.kind === "call")).toEqual([]);
  // as: the module's own reply, whose shape this test world's stand-ins fix
  return (await settle(x)) as { tool?: string; args?: { state: string; description?: string } }[];
}

/** The work pass at a position of the test's choosing (a replay delivers the same one again). */
// as: the module's own reply, whose shape this test world's stand-ins fix
export const passAt = (x: HostWorld, position: string, kind = "code-review.due") => op(x, "subscriber:code-review.on_post_outcome", { events: [{ position, kind, body: kind === "code-review.tick" ? { name: "heal" } : {} }] }) as Promise<{ tool?: string; args?: { body: string } }[]>;
/** The work pass position whose stored effects hold a call of `ref`. */
export const storedAt = async (x: HostWorld, ref: string) => String((await rows(x, `select position from ${T}.deliveries where effects @> '[{"ref": "${ref}"}]'::jsonb`))[0]?.position);

export const comment = (text: string, over: Record<string, unknown> = {}) => ({
  position: String(nextPos()), kind: "issue_comment.created", body: { resource: REPO, author: "maint", text, data: { number: 7, pr: true, author_kind: "owner", ...over } },
});

export const started = async (x: HostWorld) => (await newRuns(x)).map((e) => e.markers[0]!.replace("review:", ""));

export const idsOf = (effects: { markers: string[] }[]) => effects.map((e) => e.markers[0]!.replace("review:", ""));
export const ageClaim = (x: HostWorld, run: string) => x.db.owner.pool.query(`update ${T}.runs set post_claimed_at = now() - ($1::double precision * interval '1 millisecond') where id = '${run}'`, [POST_CONFIRM_MS + 60_000]);

export const TWO_OPENING = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: {
  on_open: [{ engine: "codex", model: "m/one", effort: "medium", mandatory: true }, { engine: "codex-native", model: "m/two", effort: "medium", mandatory: true }],
  on_push: [], push_rounds: 0,
} } }] };

export const SETUP_FILES = { ".deepsec/deepsec.config.ts": "export default {};\n", ".deepsec/package.json": "{}\n", "src/evil.ts": "not a setup path" };
export const deepsecRun = async (x: HostWorld, commit = A) => {
  // as: the module's own reply, whose shape this test world's stand-ins fix
  const out = (await tool(x, "code_review_audit", { repo: REPO, commit, options: ["sec.deepsec"], paths: ["go.mod"] }, "owner")) as { ok: { runs: { run: string }[] } };
  // The tool only queues: the pass it asks for starts the check.
  await checked(x, out.ok.runs[0]!.run);
  return out.ok.runs[0]!.run;
};
export const setupCalls = (effects: unknown) => (Array.isArray(effects) ? effects : []).filter((e) => e.tool === "pr_setup");
export const specOf = async (x: HostWorld, run: string) => {
  const id = (await rows(x, `select check_id from ${T}.runs where id = '${run}'`))[0]?.check_id;
  const spec = (await x.core.store.pool.query("select spec from core.sandboxes where id = $1", [id])).rows[0]?.spec;
  // as: the module's own reply, whose shape this test world's stand-ins fix
  return spec as { spec: Record<string, string> };
};

export const markerReads = async (x: HostWorld) => Number((await rows(x, "select count(*)::int as n from mod_github.reads where tool = 'pr_review_runs'"))[0]?.n);
const owePost = (x: HostWorld, run: string) => x.db.owner.pool.query(`update ${T}.runs set status = 'done', posted = 'pending', why = null, post_position = null, post_claimed_at = null, post_tries = 0 where id = '${run}'`);

// What a PR's close does to a review whose post is owed or sent (the PR's markers say whether a sent one landed).
const CLOSED_WHY = "the PR was closed before the review was posted";
export const closeRows: { name: string; findings: unknown[]; merged: boolean; seed: (x: HostWorld, run: string) => Promise<unknown>; want: Record<string, unknown>; sends: boolean }[] = [
  { name: "owed and never sent: skipped, nothing sent", findings: [imp("f1", { place: "line" })], merged: false, seed: (x, run) => owePost(x, run), want: { status: "skipped", posted: null, why: CLOSED_WHY, post_tries: 0 }, sends: false },
  { name: "sent, and its markers show it never landed: skipped, not sent again", findings: [imp("f1")], merged: false, seed: async (x, run) => { await setMarkers(x, { reviews: [] }); await postOutcome(x, run, "unknown"); }, want: { status: "skipped", posted: null, why: CLOSED_WHY, post_tries: 1 }, sends: false },
  { name: "sent, and its markers show it landed: posted", findings: [], merged: false, seed: async (x, run) => { await setMarkers(x, { reviews: [{ run, commit: A }] }); await postOutcome(x, run, "unknown"); }, want: { status: "done", posted: "posted" }, sends: false },
  { name: "closed merged: the finished review is still posted", findings: [], merged: true, seed: (x, run) => owePost(x, run), want: { status: "done", posted: "pending" }, sends: true },
];
