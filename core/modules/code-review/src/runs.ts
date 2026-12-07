// Review runs as checks: a queued run is started as the module's `code-review` check (the kernel's `checks.run`, in a
// credential-free box with a model token of its own), and a finished one is recorded only from the kernel's record of that
// check, after its receipt verifies against this module's recipe, that head and that result's exact bytes. Nothing an agent
// says becomes a review. Ported from the legacy state service's runner (`kernelRunner`, `checkSpec`).
import { createHash } from "node:crypto";
import { text, type HostApi } from "@aidenhq/core-sdk";
import { LENSES } from "../recipe/catalog.ts";
import { readConfig } from "./config.ts";
import { readSetting } from "./settings.ts";
import { statusCall, type CallEffect } from "./status.ts";
import { fit, renderPost, type PostArgs } from "./post.ts";
import { failRun, recordReview, settlePost, type Tx } from "./state.ts";

const CHECK = "code-review";
// A run claimed but never given its check (the worker stopped between the two) is claimed again after this long.
const STRANDED = "15 minutes";
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The previous findings ride in six json spec fields of at most ~15 KB each (legacy `shards`); one that fits none stays open, counted in `cut`. */
function shards(findings: unknown[]): Record<string, string> {
  const out: unknown[][] = Array.from({ length: 6 }, () => []);
  let at = 0, size = 0, cut = 0;
  for (const f of findings) {
    const n = JSON.stringify(f).length + 1;
    if (size + n > 15_000 && out[at]?.length) {
      if (at === 5) {
        cut++;
        continue;
      }
      at++;
      size = 0;
    }
    out[at]?.push(f);
    size += n;
  }
  return Object.fromEntries(out.map((l, i) => [i ? `previous_${"bcdef"[i - 1] ?? ""}` : "previous", JSON.stringify(i ? { findings: l } : { findings: l, cut })]));
}

type RunRow = { id: string; repo: string; number: number; head: string; kind: string; engine: string; model: string; effort: string; mandatory: boolean; why: string | null; base_sha: string | null; base_ref: string; intent: string };

/** The check's spec (every declared field, each a string of its kind): a PR's change against its base, or a whole tree for an audit. */
async function specOf(tx: Tx, ctx: HostApi, r: RunRow): Promise<Record<string, string>> {
  const tree = r.number === 0;
  // A PR's base branch by name: the kernel reads its tip from the code host when it lays the check, so the review diffs against
  // the PR's merge base as it stands now (a base merged into the head since the last event never reappears as the PR's change).
  const base = tree ? r.head : r.base_ref || r.base_sha;
  if (!base) throw new Error("the pull request's base is not known yet: its next event records it");
  const entry = readConfig(await readSetting(ctx, "code_review")).repos.find((x) => x.repo === r.repo);
  const target = tree && r.why?.startsWith("audit:") ? r.why.slice("audit:".length) : "";
  const lens = LENSES.find((l) => l === target) ?? "";
  // The still-open findings of the PR, rechecked by this review.
  // A gating one (important, from a mandatory review that was posted) is always rechecked.
  const open = tree
    ? []
    : (
        await tx.query(
          `select f.id, f.severity, f.path, f.line, f.title, f.why, f.evidence, (f.severity = 'important' and x.mandatory and x.posted = 'posted') as gating
           from findings f join runs x on x.id = f.run where f.repo = $1 and f.number = $2 and f.outcome is null order by f.id`,
          [r.repo, r.number],
        )
      ).rows;
  return {
    base, run: r.id, incremental_from: base, pr: tree ? "" : String(r.number), target: tree ? "tree" : "pr", option: lens ? "" : target, lens,
    combo: JSON.stringify({ engine: r.engine, model: r.model, effort: r.effort, ignore: entry?.ignore ?? [], max_nits: entry?.max_nits ?? 5, mandatory: r.mandatory }),
    focus: "", intent: tree ? "" : r.intent.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").slice(0, 2000), threads: "", area: "{}", area_map: "{}", unseen: "{}", ...shards(open),
  };
}

type Head = { repo: string; number: number; head: string };

/** The status calls the heads owe now (a subscriber's own effects: a subscriber call appends no events). */
export async function statusFor(ctx: HostApi, heads: Head[], position: string | undefined): Promise<CallEffect[]> {
  const prs = heads.filter((x) => x.number > 0);
  if (!position || !prs.length) return [];
  const cfg = readConfig(await readSetting(ctx, "code_review"));
  return ctx.db.tx(async (tx) => (await Promise.all(prs.map((x) => statusCall(tx, cfg.repos.find((r) => r.repo === x.repo), x, position)))).flat());
}

/** Starts every queued run as its check: claimed first, so two workers never start one twice; a run the kernel refuses fails with
 *  why, and one whose check already ended (its `check.finished` came before the link, so it found no run) is settled here.
 *  Returns the heads whose status changed, and the post tasks owed at `position` (an event's, when the caller has one). */
export async function startQueued(ctx: HostApi, position?: string): Promise<{ heads: Head[]; posts: PostCall[] }> {
  const claimed = await ctx.db.tx(async (tx) =>
    (
      await tx.query(
        `update runs set status = 'running', started_at = now() where id in (
           select r.id from runs r where r.check_id is null and (r.status = 'queued' or (r.status = 'running' and r.started_at < now() - interval '${STRANDED}'))
           order by r.created_at limit 20 for update skip locked)
         returning id, repo, number, head, kind, engine, model, effort, mandatory, why, (select base_sha from prs p where p.repo = runs.repo and p.number = runs.number) as base_sha,
           (select base_ref from prs p where p.repo = runs.repo and p.number = runs.number) as base_ref,
           (select intent from prs p where p.repo = runs.repo and p.number = runs.number) as intent`,
      )
    ).rows.map((x): RunRow => ({ id: text(x.id), repo: text(x.repo), number: Number(x.number), head: text(x.head), kind: text(x.kind), engine: text(x.engine), model: text(x.model), effort: text(x.effort), mandatory: x.mandatory === true, why: typeof x.why === "string" ? x.why : null, base_sha: typeof x.base_sha === "string" ? x.base_sha : null, base_ref: typeof x.base_ref === "string" ? x.base_ref : "", intent: typeof x.intent === "string" ? x.intent : "" })),
  );
  const heads: Head[] = [], posts: PostCall[] = [];
  for (const r of claimed) {
    let check: { id: string; hash: string };
    try {
      const spec = await ctx.db.tx((tx) => specOf(tx, ctx, r));
      const started = await ctx.host("checks.run", { check: CHECK, repo: r.repo, sha: r.head, spec });
      if (!isMap(started) || typeof started.id !== "string" || typeof started.hash !== "string") throw new Error("the kernel did not start the check");
      check = { id: started.id, hash: started.hash };
      await ctx.db.tx((tx) => tx.query("update runs set check_id = $2, check_hash = $3 where id = $1", [r.id, check.id, check.hash]));
    } catch (e) {
      await ctx.db.tx((tx) => failRun(tx, r.id, `the review could not start: ${e instanceof Error ? e.message : String(e)}`));
      heads.push(r);
      continue;
    }
    const view = await ctx.host("checks.result", { id: check.id });
    if (isMap(view) && view.state === "exited") {
      posts.push(...(await settle(ctx, { ...r, check: check.id, hash: check.hash }, position)).filter(() => position !== undefined));
      heads.push(r);
    }
  }
  return { heads, posts };
}

/** A PR review's post: one `github_pr_review` the module makes itself (signed, with no agent and no AI review: the github module's
 *  `tools.review` none), named so its outcome comes back as `call.outcome`. */
type PostCall = { position: string; kind: "call"; connection: "github"; tool: "github_pr_review"; args: PostArgs; ref: string };
const postCall = (run: string, args: unknown, position: string, ref = `post:${run}`): PostCall[] =>
  isMap(args) ? [{ position, kind: "call", connection: "github", tool: "github_pr_review", args: args as PostArgs, ref }] : []; // as: renderPost wrote it

/** One finished check: the run's verified result is recorded (or the run fails with why), and a PR's review is rendered and posted. */
async function settle(ctx: HostApi, run: { id: string; repo: string; number: number; head: string; check: string; hash: string }, position = ""): Promise<PostCall[]> {
  const view = await ctx.host("checks.result", { id: run.check });
  const receipt = isMap(view) ? view.receipt : undefined;
  const result = isMap(view) && isMap(view.result) && typeof view.result.result === "string" ? view.result.result : undefined;
  // Only a run still waiting on its check fails: one the other path (the event, or the start after a late link) settled stays.
  const fail = async (why: string) => {
    await ctx.db.tx((tx) => tx.query("update runs set status = 'failed', why = $2, ended_at = now() where id = $1 and status = 'running'", [run.id, why.slice(0, 500)]));
    return [];
  };
  if (!isMap(receipt)) return fail("the review check ended with no receipt");
  if (receipt.verdict !== "pass" || result === undefined) return fail(`the review check failed: ${text(receipt.summary).slice(0, 300)}`);
  const binding = { repo: run.repo, head: run.head, run: CHECK, hash: run.hash, result: createHash("sha256").update(result).digest("hex") };
  const v = await ctx.host("checks.verify", { receipt, binding, id: run.check });
  if (!isMap(v) || v.ok !== true) return fail(`the review's receipt is refused: ${isMap(v) ? text(v.why) : "no answer"}`);
  let review: unknown;
  try {
    review = JSON.parse(result);
  } catch {
    return fail("the review's result is not JSON");
  }
  if (!isMap(review) || !Array.isArray(review.findings)) return fail("the review's result has no findings list");
  const post = await ctx.db.tx(async (tx) => {
    // A result that finishes after the PR moved on files its findings but closes none: a newer head may have brought one back.
    const current = run.number === 0 || (await tx.query("select head from prs where repo = $1 and number = $2", [run.repo, run.number])).rows[0]?.head === run.head;
    await recordReview(tx, run.id, review, { closes: current });
    await tx.query("update runs set receipt = $2 where id = $1", [run.id, JSON.stringify(receipt)]);
    // A review that withheld important findings did not finish (recordReview fails it): there is nothing to post. An audit posts nothing.
    const r = (await tx.query("select status, engine, model, effort, partial from runs where id = $1", [run.id])).rows[0];
    if (r?.status !== "done" || run.number === 0) return undefined;
    const args = renderPost({ ...run, engine: text(r.engine), model: text(r.model), effort: text(r.effort), partial: typeof r.partial === "string" ? r.partial : null }, review);
    await tx.query("update runs set post = $2 where id = $1", [run.id, JSON.stringify(args)]);
    return args;
  });
  return post && position ? postCall(run.id, post, position) : [];
}

/** `check.finished` (the kernel's, a trigger only): each of this module's runs whose check it names is settled from the kernel's record. */
export async function onCheckFinished(input: unknown, ctx: HostApi): Promise<(PostCall | CallEffect)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
  const out: (PostCall | CallEffect)[] = [];
  for (const e of events) {
    const position = text(e.position);
    const check = isMap(e.body) ? text(e.body.sandbox) : "";
    if (!position || !check) continue;
    const prior = await ctx.db.tx(async (tx) => (await tx.query("select effects from deliveries where position = $1", [position])).rows[0]);
    if (prior) {
      out.push(...(Array.isArray(prior.effects) ? prior.effects.filter((x): x is PostCall | CallEffect => isMap(x) && x.kind === "call") : []));
      continue;
    }
    const r = await ctx.db.tx(async (tx) => (await tx.query("select id, repo, number, head, check_hash, status, posted, receipt, post from runs where check_id = $1", [check])).rows[0]);
    const run = r ? { id: text(r.id), repo: text(r.repo), number: Number(r.number), head: text(r.head), check, hash: text(r.check_hash) } : undefined;
    // A run already settled from this check (a delivery replayed after its record) owes its stored post again: the same call at
    // the same event, which the write path's key makes one write.
    const posts = !run ? [] : r?.status === "running" ? await settle(ctx, run, position) : r?.status === "done" && r.posted === "pending" && r.receipt ? postCall(run.id, r.post, position) : [];
    // The head's status follows what the run came to.
    const mine = [...posts, ...(run ? await statusFor(ctx, [run], position) : [])];
    await ctx.db.tx((tx) => tx.query("insert into deliveries (position, effects) values ($1, $2) on conflict do nothing", [position, JSON.stringify(mine)]));
    out.push(...mine);
  }
  const last = events.at(-1) ? text(events.at(-1)?.position) || undefined : undefined;
  const started = await startQueued(ctx, last);
  out.push(...started.posts, ...(await statusFor(ctx, started.heads, last)));
  return out;
}

// GitHub refuses a review whose line comment it can't place on the diff (422 "Path/Line could not be resolved") and makes
// nothing: the review goes once more with every finding in its body. Any other refusal is final, never sent again.
const UNPLACED = /could not be resolved/i;

/** `call.outcome` (the module's own, for its named calls): a post that landed is posted; one GitHub couldn't place goes again
 *  with its line comments in the body; anything else is refused with why. Each receipt is handled once. */
export async function onCallOutcome(input: unknown, ctx: HostApi): Promise<(PostCall | CallEffect)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
  const out: (PostCall | CallEffect)[] = [];
  for (const e of events) {
    const position = text(e.position);
    const b = isMap(e.body) ? e.body : {};
    const m = /^post:([A-Za-z0-9_-]{1,64})(:body)?$/.exec(text(b.ref));
    if (!position || !m?.[1]) continue;
    const id = m[1], again = m[2] !== undefined;
    const prior = await ctx.db.tx(async (tx) => (await tx.query("select effects from deliveries where position = $1", [position])).rows[0]);
    if (prior) {
      out.push(...(Array.isArray(prior.effects) ? prior.effects.filter((x): x is PostCall | CallEffect => isMap(x) && x.kind === "call") : []));
      continue;
    }
    const mine = await ctx.db.tx(async (tx) => {
      const r = (await tx.query("select repo, number, head, posted, post from runs where id = $1 for update", [id])).rows[0];
      if (!r || r.posted !== "pending") return [];
      const why = text(b.why);
      const comments = isMap(r.post) && Array.isArray(r.post.comments) ? r.post.comments.filter(isMap) : [];
      if (b.outcome !== "delivered" && !again && comments.length && UNPLACED.test(why)) return postCall(id, inBody(r.post), position, `post:${id}:body`);
      // An unknown delivery (sent, no answer) is not proof either way: it is said so, and `aiden review` posts a fresh one.
      const said = b.outcome === "unknown" ? "the post's delivery is unknown (sent, no answer from GitHub)" : `GitHub didn't take the review: ${why || text(b.outcome)}`;
      await settlePost(tx, id, b.outcome === "delivered" ? "posted" : "refused", b.outcome === "delivered" ? undefined : said);
      return [];
    });
    const run = await ctx.db.tx(async (tx) => (await tx.query("select repo, number, head from runs where id = $1", [id])).rows[0]);
    const all = [...mine, ...(run ? await statusFor(ctx, [{ repo: text(run.repo), number: Number(run.number), head: text(run.head) }], position) : [])];
    await ctx.db.tx((tx) => tx.query("insert into deliveries (position, effects) values ($1, $2) on conflict do nothing", [position, JSON.stringify(all)]));
    out.push(...all);
  }
  return out;
}

/** A stored post with its line comments moved into the body, each under the place it was meant for. */
function inBody(post: unknown): unknown {
  if (!isMap(post)) return post;
  const comments = Array.isArray(post.comments) ? post.comments.filter(isMap) : [];
  // Each finding keeps its place inside its own block (after its run marker), so a cut to fit never leaves a place without its finding.
  const moved = comments.map((c) => {
    const [first = "", ...rest] = text(c.body).split("\n");
    return `\n${[first, `_At \`${text(c.path).replace(/[`\r\n]/g, "")}:${Number(c.line)}\`:_`, ...rest].join("\n")}`;
  });
  const body = [text(post.body), "", "**Findings GitHub couldn't place on the diff:**", ...moved].join("\n");
  const rest = Object.fromEntries(Object.entries(post).filter(([k]) => k !== "comments"));
  return { ...rest, body: fit(body) };
}
