// A repository audit on request: one run per lens, or per catalog option, over the whole tree at one commit (the recipe's `tree` target). It posts
// nothing and gates nothing; the PR number is 0 and the runs are `oneoff`, so the merge rubric never reads them.
import type { HostApi } from "@aidenhq/core-sdk";
import { LENSES } from "../recipe/catalog.ts";
import { DEFAULT_MODEL, ENGINES, MODEL, RUN_EFFORTS, type RunEngine } from "./config.ts";
import { eventRoom, startQueued } from "./runs.ts";
import { runId } from "./state.ts";
import { SLUG } from "./findings.ts";
import { CATALOG, modelOf, whyNot } from "./catalog.ts";
import { isMap, text } from "@aidenhq/core-sdk";

type AuditCombo = { engine: RunEngine; model: string; effort: string; mandatory: false };
const COMBO: AuditCombo = { engine: "codex", model: DEFAULT_MODEL, effort: "medium", mandatory: false };

export async function audit(input: unknown, ctx: HostApi) {
  const repo = isMap(input) && typeof input.repo === "string" ? input.repo.toLowerCase() : "";
  const commit = isMap(input) && typeof input.commit === "string" ? input.commit : "";
  if (!SLUG.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("give repo (owner/name) and commit (the full 40-character sha)");
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
  // An explicit `options` list is taken as asked: an empty or malformed one is refused, never read as "all the lenses".
  if (isMap(input) && input.options !== undefined && (!Array.isArray(input.options) || !input.options.length || !input.options.every((x) => typeof x === "string"))) throw new Error("options is a list of option ids (code_review_catalog lists them); leave it out for the lenses");
  const ids = isMap(input) ? strings(input.options) : undefined;
  const paths = isMap(input) ? strings(input.paths) : undefined;
  // Each target is a run: a catalog option (its own reviewer, checked against the repo's paths when given) or a lens (the default reviewer).
  const targets: { key: string; combo: AuditCombo; why: string }[] = [];
  if (ids?.length) {
    for (const id of ids) {
      const o = CATALOG.find((x) => x.id === id);
      if (!o) throw new Error(`no review option ${id} (code_review_catalog lists them)`);
      const no = whyNot(o, paths, "one_off");
      if (no) throw new Error(`${id} can't run here: ${no}; nothing was queued`);
      // Only a review engine (and deepsec, which an audit runs) runs as the code-review check today; a skill, a tool, and the
      // engines that need inputs the kernel doesn't serve yet (ui-review's screens) need their own wiring.
      const engine = o.kind === "engine" ? isEngine(o.run.engine) : undefined;
      if (!engine) throw new Error(`${id} is ${o.kind === "engine" ? `the ${o.run.engine ?? ""} engine` : `a ${o.kind}`}, which a repository audit can't run yet; nothing was queued`);
      targets.push({ key: id, why: `audit:${id}`, combo: { engine, model: modelOf(o).model ?? DEFAULT_MODEL, effort: modelOf(o).effort ?? "medium", mandatory: false } });
    }
  } else {
    const asked = isMap(input) && Array.isArray(input.lenses) ? input.lenses : LENSES;
    const lenses = asked.filter((l): l is (typeof LENSES)[number] => LENSES.some((k) => k === l));
    if (!lenses.length) throw new Error(`lenses are some of ${LENSES.join(", ")}`);
    for (const lens of lenses) targets.push({ key: lens, why: `audit:${lens}`, combo: COMBO });
  }
  // The owner's one model and effort for every check that calls one, in place of each option's own (an agent keeps the options' own).
  const pick = isMap(input) && input.combo !== undefined ? input.combo : undefined;
  if (pick !== undefined) {
    if (ctx.call.ref) throw new Error("combo is the owner's to choose from the board: an agent's audit runs each option's own model");
    const model = isMap(pick) ? text(pick.model) : "";
    const effort = isMap(pick) ? text(pick.effort) : "";
    if (!MODEL.test(model)) throw new Error("combo.model is a model id (e.g. ~deepseek/deepseek-flash-latest) or a role (role:checker)");
    // Every target is checked before any run is queued, so a refused override leaves nothing half asked.
    for (const t of targets) {
      const efforts = RUN_EFFORTS[t.combo.engine];
      if (!efforts.includes(effort)) throw new Error(`${t.key} runs on ${t.combo.engine}, whose efforts are ${efforts.join(", ")}: combo.effort ${effort || "(empty)"} is none of them; nothing was queued`);
      t.combo = { ...t.combo, model, effort };
    }
  }
  const out = await ctx.db.tx(async ({ query }) => {
    const runs: { run: string; target: string }[] = [];
    for (const t of targets) {
      // deepsec's scan is asked for again on request: a settled run (done, failed or skipped) never answers it (its set-up PR may have been
      // refused), while one still going does, so a repeated ask never runs two at once. Each ask is the next numbered run id.
      const idOf = (n: number) => runId({ repo, number: 0, head: commit, moment: "open", kind: n ? `oneoff:${t.key}:${n}` : `oneoff:${t.key}` }, t.combo);
      let id = idOf(0);
      if (t.combo.engine === "deepsec") {
        for (let n = 0; n < 100; n++) {
          id = idOf(n);
          const found = (await query("select status from runs where id = $1", [id])).rows[0];
          if (!found) break;
          if (found.status === "queued" || found.status === "running") {
            runs.push({ run: id, target: t.key });
            id = "";
            break;
          }
        }
        if (!id) continue;
      }
      await query(
        `insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why, audit) values ($1, $2, 0, $3, 'open', 'oneoff', $4, $5, $6, false, 'queued', $7, $8) on conflict (id) do nothing`,
        [id, repo, commit, t.combo.engine, t.combo.model, t.combo.effort, t.why, t.key],
      );
      runs.push({ run: id, target: t.key });
    }
    return { repo, commit, runs };
  });
  await startQueued(ctx, undefined, eventRoom(Date.now()));
  return out;
}

/** Whether a repository audit can run a catalog option today (a review engine, or deepsec): an audit refuses the whole ask when one ticked option can't. */
export const auditRunnable = (o: { kind: string; run: { engine?: string | undefined } }): boolean => o.kind === "engine" && isEngine(o.run.engine) !== undefined;

/** A catalog engine's id when the review runs it as its own combo engine, or as deepsec. */
const isEngine = (id: string | undefined): RunEngine | undefined => (id === "deepsec" ? id : id !== undefined && Object.hasOwn(ENGINES, id) ? (id as RunEngine) : undefined); // as: hasOwn just checked it is an ENGINES key
