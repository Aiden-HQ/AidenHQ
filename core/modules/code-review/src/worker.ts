import { defineModule, objectSchema } from "@aidenhq/core-sdk";
import { COMBO_ENGINES } from "../recipe/engine-types.ts";
import { audit } from "./audit.ts";
import { oneoff, runsOf } from "./oneoff.ts";
import { configure, propose } from "./configure.ts";
import { report, runDetail } from "./detail.ts";
import legacyImport from "./legacy-import.ts";
import { overview } from "./overview.ts";
import page from "./page.html" with { type: "text" };
import { codeReviewAvailable, codeReviewCatalog, codeReviewCombos, codeReviewConfig, codeReviewRepoOptions, codeReviewDismiss, codeReviewFindings, codeReviewResolve, gate, reviewModels, reviewTargets } from "./tools.ts";
import { onCheckFinished } from "./checks.ts";
import { onHeadChanged, onPrState, onPullRequest } from "./events.ts";
import { reviewFork } from "./schedule.ts";
import { onPostOutcome } from "./work.ts";

const COMBO = objectSchema({ engine: { enum: COMBO_ENGINES }, model: { type: "string" }, effort: { type: "string" } }, ["engine", "model", "effort"]);
// The tools whose arguments an agent needs spelled out.
const REPO = { type: "string", description: "owner/name or the repository's GitHub address; a pull request's tools also take its full address (https://github.com/owner/name/pull/12), then number may be left out" };
const DECLARED = {
  code_review: {
    code_review_config: {
      description: "What code review is set to: the watched repos (each with its preset, class, drafts and forks switches and its tiers' combos per moment), any problem with the setting, and the engines a combo may name with the efforts each takes.",
      input_schema: objectSchema({}),
    },
    code_review_overview: {
      description: "The Reviews page's first read: each watched repo with its open pull requests (author, tier and why, the gate's verdict, whether the merge is blocked) and the important findings still open on each, and any problem with the setting.",
      input_schema: objectSchema({}),
    },
    code_review_findings: {
      description: "A pull request's findings, each with the id code_review_resolve takes and its outcome (open when none): { repo: owner/name, number?, run? (one recorded review's own findings, with the head it reviewed) }. The merge's wait reason lists ids too, but cuts long lists.",
      input_schema: objectSchema({ repo: REPO, number: { type: "integer", description: "the pull request's number; optional when repo is its full address" }, run: { type: "string", description: "a recorded review's run id (code_review_runs)" } }, ["repo"]),
    },
    code_review_combos: {
      description: "The reviews the gate runs on a change, for an Engineer's self-review: { repo: owner/name, base: the base branch, files: [{ path, previous?, additions, deletions }] } (the change from its merge base, renames detected). Returns { tier, ignore (the repo's globs), on_open, on_push }: the tier's mandatory combos { engine, model, effort } when a PR opens and on a push. A repo nobody watches gets the default entry's.",
      input_schema: objectSchema(
        {
          repo: REPO,
          base: { type: "string", description: "the base branch" },
          files: { type: "array", maxItems: 3001, items: objectSchema({ path: { type: "string" }, previous: { type: "string" }, additions: { type: "integer" }, deletions: { type: "integer" } }, ["path", "additions", "deletions"]) },
        },
        ["repo", "base", "files"],
      ),
    },
    code_review_catalog: {
      description: "Every ready-made reviewer a repo review may tick (id, name, what it does, lens, kind, the modes it runs in, whether it is recommended, its cost and what it needs): no arguments. code_review_available says which fit a repo's paths.",
      input_schema: objectSchema({}),
    },
    code_review_available: {
      description: "The catalog options a repo's file paths fit, which of them are ticked by default and why each other one cannot run: { paths: [the repo's file paths], mode? one_off (default, a whole-repo review) or continuous (pull requests) }.",
      input_schema: objectSchema({ paths: { type: "array", items: { type: "string" }, description: "the repo's file paths" }, mode: { enum: ["one_off", "continuous"] } }, ["paths"]),
    },
    code_review_repo_options: {
      description: "The Check a repo form's read: { repo: owner/name, commit? (the full sha; the default branch's head when left out) }. Returns the commit to review (`sha`) and every catalog option with whether it fits the repo's files, whether a repository audit can run it and whether it is ticked by default, for code_review_audit.",
      input_schema: objectSchema({ repo: REPO, commit: { type: "string", pattern: "^[0-9a-f]{40}$" } }, ["repo"]),
    },
    code_review_gate: {
      description: "Whether a pull request's head may merge, the verdict the merge rule and the aidenhq/review status read: { repo: owner/name, number?, head: the head's sha }. Returns pass or wait with each reason and what unblocks it, the head's risk tier and how many important findings are open.",
      input_schema: objectSchema({ repo: REPO, number: { type: "integer", description: "the pull request's number; optional when repo is its full address" }, head: { type: "string", pattern: "^[0-9a-f]{7,64}$", description: "the head's commit sha" } }, ["repo", "head"]),
    },
    code_review_resolve: {
      description: "Close an open code review finding in code review's own store, with no GitHub write: { repo: owner/name, number?, id (the finding's id: in the merge's wait reason, or `finding` on Aiden's thread in github_pr_threads), word: fixed | disputed | by design | won't fix, reason }. Say `fixed` only once the fix is published on the PR's branch, with what changed; `disputed` with why the finding is wrong (file:line). No role is needed beyond the grant; the call is recorded with your agent key.",
      input_schema: objectSchema({ repo: REPO, number: { type: "integer", description: "the pull request's number; optional when repo is its full address" }, id: { type: "string" }, word: { enum: ["fixed", "disputed", "by design", "won't fix"] }, reason: { type: "string" } }, ["repo", "id", "word", "reason"]),
    },
    code_review_dismiss: {
      description: "The owner's dismissal of an open finding, with the owner's reason (it no longer holds the PR's merge): { repo, number, id, reason }. The owner's own call; an agent answers a finding with code_review_resolve.",
      input_schema: objectSchema({ repo: REPO, number: { type: "integer", description: "the pull request's number; optional when repo is its full address" }, id: { type: "string" }, reason: { type: "string" } }, ["repo", "id", "reason"]),
    },
    code_review_propose: {
      description: "The owner's page proposes a change to who is watched and how, for the Board's Save to apply (nothing is saved here): the same { watch?, unwatch? } as code_review_configure, or {} to put the draft down. No agent is granted it.",
      input_schema: objectSchema({ watch: { type: "array", items: { type: "object" } }, unwatch: { type: "array", items: { type: "string" } } }),
    },
    code_review_configure: {
      description:
        "Watch or unwatch repos, or tune one: { watch?: [{ repo: owner/name, preset?, repo_class?, drafts?, forks?, rules?, by_tier?, ignore?, max_nits? }], unwatch?: [owner/name] }. A field left out keeps the repo's value (a repo not watched yet starts from the defaults); by_tier merges per tier (a tier's given fields replace those, null drops the tier's own fields) and rules: null returns to the default rules. Each PR head gets a risk tier (skip, trivial, standard, sensitive) from the repo's rules; each tier runs its own combos when a PR opens or enters it (on_open) and on each push (on_push, up to push_rounds). Refused whole when the result wouldn't validate. Watching or unwatching changes what gates a repo's merges, so only a request from the owner may: an agent's call is refused otherwise. A deeper look at one PR is code_review_run with the combos wanted, never a setting. Spend is bounded by the install-wide spend limits in Settings, not by code review.",
      input_schema: objectSchema(
        {
          watch: { type: "array", items: objectSchema({ repo: REPO, preset: { enum: ["light", "standard", "thorough"] }, repo_class: { enum: ["critical", "standard", "sandbox"] }, drafts: { type: "boolean" }, forks: { enum: ["manual", "auto"] }, rules: { type: ["array", "null"], description: "the tier rules in order, [{ when?, tier }] with the last having no when; null: the default rules" }, by_tier: { type: "object", description: "per tier (trivial, standard, sensitive), { on_open?, on_push?, push_rounds? } over the preset's; null for a tier drops its own fields" }, ignore: { type: "array", items: { type: "string" }, description: "globs never reviewed" }, max_nits: { type: "integer" } }, ["repo"]), description: "repos to watch or change" },
          unwatch: { type: "array", items: { type: "string" }, description: "repos (owner/name) to stop watching" },
        },
      ),
    },
    code_review_audit: {
      description:
        "A repository audit: one review run per lens over the whole tree at one commit: { repo: owner/name, commit: the full 40-character sha, lenses? (some of correctness, security, maintainability, performance, ui; default all), options? (catalog option ids, code_review_catalog lists them: each is its own run instead of the lenses), paths? (the repo's file paths, to check each option fits), combo? ({ model, effort }: one model for every check that calls one, in place of each option's own; the owner's to choose, so an agent leaves it out) }. Posts no review and gates no merge (a deepsec option on a repo not yet set up can open its setup pull request, a gated GitHub write). Returns each run's id; code_review_runs shows what each came to.",
      input_schema: objectSchema(
        {
          repo: REPO,
          commit: { type: "string", pattern: "^[0-9a-f]{40}$", description: "the full commit sha to review" },
          lenses: { type: "array", items: { enum: ["correctness", "security", "maintainability", "performance", "ui"] } },
          options: { type: "array", minItems: 1, items: { type: "string" }, description: "catalog option ids" },
          paths: { type: "array", items: { type: "string" }, description: "the repo's file paths" },
          combo: objectSchema({ model: { type: "string", maxLength: 200 }, effort: { type: "string", maxLength: 20 } }, ["model", "effort"]),
        },
        ["repo", "commit"],
      ),
    },
    code_review_run: {
      description: "Review one pull request now: { pr_url, combos? (each { engine, model, effort } is its own review; default the repo's opening reviewers for the head's tier where the repo is watched, else one cheap review), focus? (what to look at, a short text), head? (the commit the review is for: refused when the PR is at another) }. Any open or merged PR the sign-in can read (a merged one is a backtest: its change is read against the base it merged onto). Each review posts to the PR like a watched repo's review and never gates its merge. Returns each run's id and status; one summary comes back to your task once every run has settled. Each combo's model is one the presets offer (any effort), or exactly a combo a watched repo runs: any other is the owner's to choose.",
      input_schema: objectSchema({ pr_url: { type: "string" }, combos: { type: "array", maxItems: 4, items: COMBO }, focus: { type: "string", maxLength: 300 }, head: { type: "string", pattern: "^[0-9a-f]{40}$" } }, ["pr_url"]),
    },
    code_review_run_detail: {
      description: "One run with its review summarised (cost, coverage gaps, what was withheld; status, whether and why it posted), its findings and their outcomes and, on a gated repo's open PR, the PR's merge gate: { id: cr-... } (an id from code_review_runs).",
      input_schema: objectSchema({ id: { type: "string", pattern: "^cr-[0-9a-f]{12,64}(-again)?$", description: "a run id (code_review_runs)" }, review_from: { type: "integer", minimum: 0, description: "read the stored review itself, one 6,000-character page from this offset (0 first), instead of the run" } }, ["id"]),
    },
    code_review_report: {
      description: "A finished repo review's report (markdown, made by code from the stored findings): the verdict and each reviewer's findings, for the audit of { repo: owner/name, commit: the full sha code_review_audit was asked for }. Refused while any of its runs is still going.",
      input_schema: objectSchema({ repo: REPO, commit: { type: "string", pattern: "^[0-9a-f]{40}$", description: "the full commit sha of the audit" }, from: { type: "integer", minimum: 0, description: "the offset to read from: the report comes in pages of 6,000 characters, `next_from` names the next" } }, ["repo", "commit"]),
    },
    code_review_review_fork: {
      description: "The owner's page asks the required reviews of a fork PR waiting under forks: manual (what `aiden review` from a member does): { repo: owner/name, number? }. Queues the head's mandatory opening reviews; returns how many.",
      input_schema: objectSchema({ repo: REPO, number: { type: "integer", minimum: 1, description: "the pull request's number; optional when repo is its full address" } }, ["repo"]),
    },
    code_review_runs: {
      description: "Review runs, newest first ({ repo?: owner/name (every repo when left out), number? (one PR; 0 the whole-repo reviews), days? (how far back), limit? (30, at most 500) }): the PR's author, state and title, head, moment, kind (auto, command, oneoff, carried), combo, status, whether and why it posted, and its findings by severity.",
      input_schema: objectSchema({ repo: { type: "string" }, number: { type: "integer" }, days: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1 } }),
    },
  },
};

export default defineModule({
  tools: {
    code_review: {
      code_review_config: codeReviewConfig,
      code_review_overview: overview,
      code_review_propose: propose,
      code_review_configure: configure,
      code_review_catalog: codeReviewCatalog,
      code_review_available: codeReviewAvailable,
      code_review_repo_options: codeReviewRepoOptions,
      code_review_combos: codeReviewCombos,
      code_review_findings: codeReviewFindings,
      code_review_gate: gate,
      code_review_resolve: codeReviewResolve,
      code_review_dismiss: codeReviewDismiss,
      code_review_audit: audit,
      code_review_run: oneoff,
      code_review_review_fork: reviewFork,
      code_review_runs: runsOf,
      code_review_run_detail: runDetail,
      code_review_report: report,
    },
  },
  hooks: { tools: () => DECLARED },
  ops: {
    legacy_import: legacyImport,
    // The merge rule's one read: has the review gate passed for this repo, PR and head.
    review: (rest, input, ctx) => {
      if (rest === "models") return reviewModels(ctx);
      if (rest === "targets") return reviewTargets(ctx);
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
      if (rest === "code-review.on_state") return onPrState(input, ctx);
      if (rest === "code-review.on_head_changed") return onHeadChanged(input, ctx);
      if (rest === "code-review.on_post_outcome") return onPostOutcome(input, ctx);
      if (rest === "code-review.on_check_finished") return onCheckFinished(input, ctx);
      throw new Error(`code-review has no subscriber ${rest}`);
    },
  },
});
