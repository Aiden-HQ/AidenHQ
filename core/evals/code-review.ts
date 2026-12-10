import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { reviewWorld } from "../modules/code-review/test/world.ts";
import { STORE_DIR } from "./run.ts";
import { batches, share, storeLines, windowDays } from "./store-lines.ts";

// Code review's own decisions on recorded traffic, with no model call: the window's recorded GitHub pull request events are
// delivered in order to the real code-review module (its test world), each head answered with the files the store recorded for
// it, under the owner's `code_review` setting as legacy had it. What it queued per head (engine, model, effort) and the risk tier
// it gave each head are compared with legacy's `review` records. Findings quality needs the reviewer engines in a computer box,
// like the coding eval: not here.
//
//   bun run evals/code-review.ts --from 2026-12-06 --to 2026-12-07 --settings <code_review.json> [--out <report.json>]
//
// Only PRs opened inside the window are scored: an older PR's earlier reviews are not in the window, so its opening review
// would be owed again. A head the store recorded no files for is classified on the PR's nearest recorded head (`approx_files`);
// `runs_exact_files` scores only the PRs with none of those. Events are delivered in batches (`batches`). Not replayed: a push
// whose diff equals the reviewed head's carries that review forward in production; it needs the patches and a finished,
// posted review, which the capture does not hold, so here such a head is reviewed again. Counts only in the report; `--dump` writes the per-head pairs (no text) where you say.

const KINDS = new Set(["pull_request.opened", "pull_request.ready_for_review", "pull_request.reopened", "pull_request.synchronize", "pull_request.edited", "pull_request.converted_to_draft", "pull_request.closed"]);

// A recorded PR event's body, as the code-review subscriber reads it (its other fields pass through).
const Body = z.looseObject({ resource: z.string(), data: z.looseObject({ number: z.number(), head: z.string() }) });
type Ev = { at: number; position: string; kind: string; body: z.infer<typeof Body> };
type File = { filename: string; additions: number; deletions: number };
type Legacy = { repo: string; number: number; head: string; engine: string; model: string; effort: string; tier: string; at: number };

/** Files of the head this PR's events showed last before `e` (else first after) that has recorded files. */
function nearest(byHead: Map<string, File[]> | undefined, events: readonly Ev[], e: Ev): File[] | undefined {
  if (!byHead) return undefined;
  const mine = events.filter((x) => x.body.resource === e.body.resource && x.body.data.number === e.body.data.number);
  const at = mine.indexOf(e);
  const before = mine.slice(0, at).reverse().find((x) => byHead.has(x.body.data.head));
  const after = mine.slice(at + 1).find((x) => byHead.has(x.body.data.head));
  return byHead.get((before ?? after)?.body.data.head ?? "") ?? [...byHead.values()][0];
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function read(days: string[], repos: Set<string>, from: string, to: string) {
  const events: Ev[] = [];
  // repo#number → head → files, as the warehouse recorded each head's files.
  const files = new Map<string, Map<string, File[]>>();
  const legacy: Legacy[] = [];
  // repo#number@head → how many files GitHub said the PR changed at that head (the warehouse's `pr_stat`).
  const counts = new Map<string, number>();
  await storeLines(STORE_DIR, days, ['"flow":"source_event"', '"table":"src_github.pr_file"', '"table":"src_github.pr_stat"', '"flow":"review"'], (day, r) => {
    if (!isMap(r.input)) return;
    const i = r.input;
    if (r.flow === "source_event" && day >= from && day <= to && typeof i.kind === "string" && KINDS.has(i.kind) && isMap(i.body) && repos.has(String(i.resource).toLowerCase())) {
      const body = Body.safeParse(i.body);
      if (body.success) events.push({ at: Number(r.at), position: String(i.seq), kind: i.kind, body: body.data });
    } else if (r.flow === "source_row" && i.table === "src_github.pr_file" && isMap(r.expected) && isMap(r.expected.row)) {
      const row = r.expected.row;
      const key = `${String(row.repo).toLowerCase()}#${Number(row.pr_number)}`;
      const byHead = files.get(key) ?? new Map<string, File[]>();
      const list = byHead.get(String(row.head_sha)) ?? [];
      if (!list.some((f) => f.filename === row.path)) list.push({ filename: String(row.path), additions: Number(row.additions) || 0, deletions: Number(row.deletions) || 0 });
      byHead.set(String(row.head_sha), list);
      files.set(key, byHead);
    } else if (r.flow === "source_row" && i.table === "src_github.pr_stat" && isMap(r.expected) && isMap(r.expected.row)) {
      const row = r.expected.row;
      counts.set(`${String(row.repo).toLowerCase()}#${Number(row.pr_number)}@${String(row.head_sha)}`, Number(row.changed_files));
    } else if (r.flow === "review" && day >= from && day <= to && i.kind === "auto" && i.option === null && repos.has(String(i.repo).toLowerCase()) && isMap(r.expected) && r.expected.status !== "skipped") {
      legacy.push({ repo: String(i.repo).toLowerCase(), number: Number(i.number), head: String(i.head), engine: String(i.engine), model: String(i.model), effort: String(i.effort), tier: String(i.tier ?? ""), at: Number(r.at) });
    }
  });
  events.sort((a, b) => a.at - b.at || Number(a.position) - Number(b.position));
  // A head's recorded list short of what GitHub counted for it is incomplete: dropped, so the head counts as approximate.
  for (const [pr, byHead] of files) for (const [head, list] of byHead) if ((counts.get(`${pr}@${head}`) ?? list.length) !== list.length) byHead.delete(head);
  return { events, files, legacy };
}

async function codeReviewEval(o: { from: string; to: string; settings: { code_review: unknown }; prs?: number[]; log?: (m: string) => void }) {
  const repos = new Set((isMap(o.settings.code_review) && Array.isArray(o.settings.code_review.repos) ? o.settings.code_review.repos : []).map((r) => String(isMap(r) ? r.repo : "").toLowerCase()));
  const { events, files, legacy } = await read(windowDays(o.from, o.to), repos, o.from, o.to);
  o.log?.(`read ${events.length} events, ${legacy.length} legacy reviews`);
  const opened = new Set(events.filter((e) => e.kind === "pull_request.opened" && (!o.prs || o.prs.includes(e.body.data.number))).map((e) => `${e.body.resource.toLowerCase()}#${e.body.data.number}`));
  const scored = events.filter((e) => opened.has(`${e.body.resource.toLowerCase()}#${e.body.data.number}`));
  if (!scored.length) throw new Error("no pull request opened in the window on a watched repo: nothing to compare");

  const dir = mkdtempSync(join(tmpdir(), "ahq-cr-eval-"));
  const path = join(dir, "files.json");
  writeFileSync(path, "{}");
  const h = await reviewWorld(o.settings, path);
  o.log?.(`world up; delivering ${scored.length} events of ${opened.size} PRs`);
  // Each head's tier as the module gave it, and the heads with no recorded files (classified on an empty diff: not comparable).
  const tierAt = new Map<string, string>();
  const noFiles = new Set<string>();
  try {
    for (const batch of batches(scored)) {
      // Each PR's files at the head its last event in the batch names: the head the module reads (earlier ones are overtaken).
      const answer: Record<string, File[]> = {};
      for (const e of batch) {
        const pr = `${e.body.resource.toLowerCase()}#${e.body.data.number}`;
        const byHead = files.get(pr);
        // The PR's nearest recorded head: its newest one recorded before this event, else its first one after.
        answer[pr] = byHead?.get(e.body.data.head) ?? nearest(byHead, scored, e) ?? [];
        if (!byHead?.has(e.body.data.head)) noFiles.add(`${pr}@${e.body.data.head}`);
      }
      writeFileSync(path, JSON.stringify(answer));
      const r = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events: batch.map((e) => ({ position: e.position, kind: e.kind, body: e.body })) }, 60_000, {});
      if (!("ok" in r)) throw new Error(`delivery ${batch[0]?.position}: ${r.why}`);
      // The handler only records what is due: the work passes it asks for (`code-review.due`) classify and queue with this batch's
      // files, until nothing is due (a pass stops at its room or effect budget).
      for (let i = 0; ; i++) {
        const due = Number((await h.db.owner.pool.query(`select count(*)::int as n from "mod_code_review".due`)).rows[0]?.n);
        if (!due) break;
        if (i === 20) throw new Error(`work passes after ${batch[0]?.position} left ${due} PRs due`);
        const pass = await h.host.workers.invoke("code-review", "subscriber:code-review.on_post_outcome", { events: [{ position: `due:${batch[0]?.position ?? ""}:${i}`, kind: "code-review.due", body: {} }] }, 60_000, {});
        if (!("ok" in pass)) throw new Error(`work pass after ${batch[0]?.position}: ${pass.why}`);
      }
      // The started reviews' checks never run here, so their envelopes would hold spend until the install limit refuses every read.
      await h.core.store.pool.query("update core.spend set reserved_usd = 0 where status = 'reserved'");
      for (const e of batch) {
        const row = (await h.db.owner.pool.query(`select tier, tier_head from "mod_code_review".prs where repo = $1 and number = $2`, [e.body.resource.toLowerCase(), e.body.data.number])).rows[0];
        if (row?.tier_head === e.body.data.head && typeof row.tier === "string") tierAt.set(`${e.body.resource.toLowerCase()}#${e.body.data.number}@${e.body.data.head}`, row.tier);
      }
    }
    const runs = (await h.db.owner.pool.query(`select repo, number, head, moment, engine, model, effort from "mod_code_review".runs where kind = 'auto'`)).rows.map((r) => ({ repo: String(r.repo), number: Number(r.number), head: String(r.head), engine: String(r.engine), model: String(r.model), effort: String(r.effort), moment: String(r.moment) }));
    const key = (x: { repo: string; number: number; head: string; engine: string; model: string; effort: string }) => `${x.repo}#${x.number}@${x.head} ${x.engine}/${x.model}/${x.effort}`;
    const inScope = (x: { repo: string; number: number; head: string }) => scored.some((e) => e.body.resource.toLowerCase() === x.repo && e.body.data.number === x.number && e.body.data.head === x.head);
    const was = new Set(legacy.filter(inScope).map(key));
    const now = new Set(runs.map(key));
    const both = [...now].filter((k) => was.has(k));
    const coreOnly = [...now].filter((k) => !was.has(k));
    const legacyOnly = [...was].filter((k) => !now.has(k));
    const tiers = legacy.filter(inScope).flatMap((l) => {
      const at = `${l.repo}#${l.number}@${l.head}`;
      const t = tierAt.get(at);
      return t && l.tier ? [{ at, legacy: l.tier, core: t, approx: noFiles.has(at) }] : [];
    });
    const sameTier = tiers.filter((t) => t.legacy === t.core).length;
    // Run agreement on the PRs every head of which had its own recorded files: a substitute diff can pick other reviewers.
    const approxPrs = new Set([...noFiles].map((x) => x.split("@")[0]));
    const exactPr = (k: string) => !approxPrs.has(k.split("@")[0]);
    const xWas = [...was].filter(exactPr), xNow = [...now].filter(exactPr), xBoth = both.filter(exactPr);
    const exact = tiers.filter((t) => !t.approx);
    const exactSame = exact.filter((t) => t.legacy === t.core).length;
    const report = {
      workload: "code-review",
      window: { from: o.from, to: o.to },
      prs: opened.size,
      events: scored.length,
      heads: new Set(scored.map((e) => `${e.body.resource}#${e.body.data.number}@${e.body.data.head}`)).size,
      approx_files: noFiles.size,
      runs: { legacy: was.size, core: now.size, agree: both.length, core_only: coreOnly.length, legacy_only: legacyOnly.length, agreement: share(2 * both.length, was.size + now.size) },
      // The PRs whose every head had recorded files: the score to trust. The rest classify some heads on another head's diff.
      runs_exact_files: { prs: opened.size - approxPrs.size, legacy: xWas.length, core: xNow.length, agree: xBoth.length, agreement: share(2 * xBoth.length, xWas.length + xNow.length) },
      tiers: { compared: tiers.length, agree: sameTier, rate: share(sameTier, tiers.length), exact_files: exact.length, exact_agree: exactSame },
    };
    return { report, detail: { coreOnly, legacyOnly, tierDiffs: tiers.filter((t) => t.legacy !== t.core), approxFiles: [...noFiles], runs: runs.map((r) => `${key(r)} ${r.moment}`), legacy: legacy.filter(inScope).map((l) => `${key(l)} ${l.tier}`) } };
  } finally {
    await h.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" }, settings: { type: "string" }, pr: { type: "string" }, out: { type: "string" }, dump: { type: "string" } } });
  if (!values.from || !values.to || !values.settings) throw new Error("--from YYYY-MM-DD --to YYYY-MM-DD --settings <code_review.json>");
  const { report, detail } = await codeReviewEval({ from: values.from, to: values.to, settings: { code_review: JSON.parse(readFileSync(values.settings, "utf8")) }, ...(values.pr ? { prs: values.pr.split(",").map(Number) } : {}), log: (m) => console.error(m) });
  if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  if (values.dump) writeFileSync(values.dump, `${JSON.stringify(detail, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify(report));
  process.exit(0);
}
