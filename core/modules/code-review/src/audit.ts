// A repository audit on request: one run per lens over the whole tree at one commit (the recipe's `tree` target). It posts
// nothing and gates nothing; the PR number is 0 and the runs are `oneoff`, so the merge rubric never reads them.
import type { HostApi } from "@aidenhq/core-sdk";
import { LENSES } from "../recipe/catalog.ts";
import { DEFAULT_MODEL, type Combo } from "./config.ts";
import { runId } from "./state.ts";
import { SLUG } from "./findings.ts";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const COMBO: Combo = { engine: "codex", model: DEFAULT_MODEL, effort: "medium", mandatory: false };

export async function audit(input: unknown, ctx: HostApi) {
  const repo = isMap(input) && typeof input.repo === "string" ? input.repo.toLowerCase() : "";
  const commit = isMap(input) && typeof input.commit === "string" ? input.commit : "";
  if (!SLUG.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("give repo (owner/name) and commit (the full 40-character sha)");
  const asked = isMap(input) && Array.isArray(input.lenses) ? input.lenses : LENSES;
  const lenses = asked.filter((l): l is (typeof LENSES)[number] => LENSES.some((k) => k === l));
  if (!lenses.length) throw new Error(`lenses are some of ${LENSES.join(", ")}`);
  return ctx.db.tx(async ({ query }) => {
    const runs: { run: string; lens: string }[] = [];
    for (const lens of lenses) {
      const id = runId({ repo, number: 0, head: commit, moment: "open", kind: `oneoff:${lens}` }, COMBO);
      await query(
        `insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why) values ($1, $2, 0, $3, 'open', 'oneoff', $4, $5, $6, false, 'queued', $7) on conflict (id) do nothing`,
        [id, repo, commit, COMBO.engine, COMBO.model, COMBO.effort, `audit:${lens}`],
      );
      runs.push({ run: id, lens });
    }
    return { repo, commit, runs };
  });
}
