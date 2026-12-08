import { defineModule, objectSchema } from "@aidenhq/core-sdk";
import { audit } from "./audit.ts";
import { oneoff, runsOf } from "./oneoff.ts";
import { configure } from "./configure.ts";
import legacyImport from "./legacy-import.ts";
import { overview } from "./overview.ts";
import page from "./page.html" with { type: "text" };
import { codeReviewAvailable, codeReviewCatalog, codeReviewCombos, codeReviewConfig, codeReviewDismiss, codeReviewFindings, codeReviewGate, codeReviewResolve, gate, reviewModels } from "./tools.ts";
import { onCheckFinished } from "./runs.ts";
import { onHeadChanged, onPostOutcome, onPullRequest } from "./subscriber.ts";

const COMBO = objectSchema({ engine: { enum: ["codex", "claude-code", "codegenie", "codex-native"] }, model: { type: "string" }, effort: { type: "string" } }, ["engine", "model", "effort"]);
// The tools whose arguments an agent needs spelled out.
const DECLARED = {
  code_review: {
    code_review_run: {
      description: "Review one pull request now: { pr_url, combos? (each { engine, model, effort } is its own review; default the repo's opening reviewers for the head's tier where the repo is watched, else one cheap review), focus? (what to look at, a short text), head? (the commit the review is for: refused when the PR is at another) }. Any open or merged PR the sign-in can read (a merged one is a backtest: its change is read against the base it merged onto). Each review posts to the PR like a watched repo's review and never gates its merge. Returns each run's id and status; one summary comes back to your task once every run has settled. Each combo's model is one the presets offer (any effort), or exactly a combo a watched repo runs: any other is the owner's to choose.",
      input_schema: objectSchema({ pr_url: { type: "string" }, combos: { type: "array", maxItems: 4, items: COMBO }, focus: { type: "string", maxLength: 300 }, head: { type: "string", pattern: "^[0-9a-f]{40}$" } }, ["pr_url"]),
    },
    code_review_runs: {
      description: "A repo's review runs, newest first ({ repo: owner/name, number? }): head, moment, kind (auto, command, oneoff, carried), combo, status, whether and why it posted, and its findings by severity.",
      input_schema: objectSchema({ repo: { type: "string" }, number: { type: "integer" } }, ["repo"]),
    },
  },
};

export default defineModule({
  tools: {
    code_review: {
      code_review_config: codeReviewConfig,
      code_review_overview: overview,
      code_review_configure: configure,
      code_review_catalog: codeReviewCatalog,
      code_review_available: codeReviewAvailable,
      code_review_combos: codeReviewCombos,
      code_review_findings: codeReviewFindings,
      code_review_gate: codeReviewGate,
      code_review_resolve: codeReviewResolve,
      code_review_dismiss: codeReviewDismiss,
      code_review_audit: audit,
      code_review_run: oneoff,
      code_review_runs: runsOf,
    },
  },
  hooks: { tools: () => DECLARED },
  ops: {
    legacy_import: legacyImport,
    // The merge rule's one read: has the review gate passed for this repo, PR and head.
    review: (rest, input, ctx) => {
      if (rest === "models") return reviewModels(ctx);
      if (rest !== "gate") throw new Error(`code-review has no review op ${rest}`);
      return gate(input, ctx);
    },
    // `page:code-review`, the board's page as an MCP Apps resource (the frame inlines the shared page kit at its markers).
    page: (rest) => {
      if (rest !== "code-review") throw new Error(`code-review has no page ${rest}`);
      return { contents: [{ uri: "ui://code-review/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
    subscriber: (rest, input, ctx) => {
      if (rest === "code-review.on_pull_request") return onPullRequest(input, ctx);
      if (rest === "code-review.on_head_changed") return onHeadChanged(input, ctx);
      if (rest === "code-review.on_post_outcome") return onPostOutcome(input, ctx);
      if (rest === "code-review.on_check_finished") return onCheckFinished(input, ctx);
      throw new Error(`code-review has no subscriber ${rest}`);
    },
  },
});
