// Grades every candidate diff the arms produced against the item's reference (the merged PR's diff): three runs of the checker
// model and a majority vote, arm labels never shown. The candidate's status must also be a pass for its arm.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { fence } from "../../src/loop/index.ts";
import { ModelError, type Models } from "../../src/models/index.ts";
import { pool } from "../run.ts";
import type { ItemRun } from "./run.ts";
import type { Item } from "./build-set.ts";

const GRADER = readFileSync(join(import.meta.dirname, "grader.md"), "utf8");
const Verdict = z.object({ accomplishes: z.boolean(), regression: z.boolean(), reason: z.string() });
const DIFF_MAX = 60_000;
const RETRIES = 4;
// Candidates graded at once: three votes each, so this bounds the requests in flight.
const GRADING = 6;
// Only `done` passes: an item with no declared check (`unverified`) has no evidence [R:core.evidence-bound].
const PASSING = new Set(["done"]);
const clip = (s: string) => (s.length > DIFF_MAX ? `${s.slice(0, DIFF_MAX)}\n[cut]` : s);

export type Graded = { id: string; arm: ItemRun["arm"]; pass: boolean; votes: number; status: string; costUsd: number; wallMs: number; commits: number; relaunches: number; ungraded: number };

// A refused or timed-out request is retried with a growing wait; one that still fails leaves its vote ungraded, never the whole report.
async function request(models: Models, pick: ReturnType<Models["resolve"]>, input: { role: string; content: string }[], effectKey: string) {
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    try {
      return await models.turn(
        { model: pick.model, effort: pick.effort, instructions: GRADER, input, tools: [], affinity: "coding-grader", maxOutput: 4_000 },
        { signal: AbortSignal.timeout(300_000), effectKey, stamp: async () => undefined, release: async () => undefined },
      );
    } catch (e) {
      // Only a transient failure or a timeout is worth another try: a bad key, no credit or a refused request will fail again.
      const again = !(e instanceof ModelError) || e.kind === "transient";
      console.error(`grader request failed (${e instanceof Error ? e.name : "error"}${e instanceof ModelError ? ` ${e.kind}` : ""}), attempt ${attempt + 1}`);
      if (!again || attempt === RETRIES - 1) return undefined;
      await new Promise((r) => setTimeout(r, 2_000 * 2 ** attempt));
    }
  }
  return undefined;
}

async function vote(models: Models, text: string, key: string): Promise<z.infer<typeof Verdict> | undefined> {
  const pick = models.resolve("role:checker");
  // A malformed verdict is asked once more, then left out of the vote: it never counts as a pass.
  for (const again of [false, true]) {
    const input = [{ role: "user", content: text }, ...(again ? [{ role: "user", content: "Answer with the JSON object only." }] : [])];
    const r = await request(models, pick, input, key + (again ? ":again" : ""));
    // The provider failed: the format reminder cannot fix that.
    if (!r) return undefined;
    try {
      const v = Verdict.safeParse(JSON.parse(r.value.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")));
      if (v.success) return v.data;
    } catch {
      // asked again
    }
    console.error(`grader answer was not a verdict (${r.value.kind}, ${r.value.text.length} chars)`);
  }
  return undefined;
}

// One Models per vote: the eval cache is keyed by the request body, so three votes on one body would share one answer.
export async function grade(voters: readonly Models[], o: { items: Item[]; runs: ItemRun[]; mirror: string }): Promise<Graded[]> {
  const byId = new Map(o.items.map((i) => [i.id, i]));
  const scratch = mkdtempSync(join(tmpdir(), "reference-"));
  const reference = (i: Item) => {
    const f = join(scratch, `${i.id}.diff`);
    writeFileSync(f, execFileSync("git", ["diff", "--no-color", i.base, i.head], { cwd: o.mirror, encoding: "utf8", maxBuffer: 1 << 28 }));
    return clip(readFileSync(f, "utf8"));
  };
  const out = await pool(o.runs, GRADING, async (r): Promise<Graded> => {
      const item = byId.get(r.id);
      const base = { id: r.id, arm: r.arm, status: r.status, costUsd: r.costUsd, wallMs: r.wallMs, commits: r.commits, relaunches: r.relaunches };
      // No change at all, or an arm status that is not a pass, is a fail without asking the grader.
      if (!item || !PASSING.has(r.status) || r.diff.trim() === "") return { ...base, pass: false, votes: 0, ungraded: 0 };
      const text = [`The task:\n${fence(item.brief.slice(0, 40_000), "task")}`, `The reference diff:\n${fence(reference(item), "reference")}`, `The candidate diff:\n${fence(clip(r.diff), "candidate")}`].join("\n\n");
      const votes = await Promise.all(voters.map((m, n) => vote(m, text, `grade:${r.arm}:${r.id}:${n}`)));
      const good = votes.filter((v) => v?.accomplishes && !v.regression).length;
      return { ...base, pass: good * 2 > voters.length, votes: good, ungraded: votes.filter((v) => v === undefined).length };
  });
  return out;
}
