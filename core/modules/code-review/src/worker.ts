import { defineModule } from "@aidenhq/core-sdk";
import { audit } from "./audit.ts";
import { configure } from "./configure.ts";
import legacyImport from "./legacy-import.ts";
import { overview } from "./overview.ts";
import page from "./page.html" with { type: "text" };
import { codeReviewAvailable, codeReviewCatalog, codeReviewCombos, codeReviewConfig, codeReviewDismiss, codeReviewFindings, codeReviewGate, codeReviewResolve, gate } from "./tools.ts";
import { onCheckFinished } from "./runs.ts";
import { onHeadChanged, onPostOutcome, onPullRequest } from "./subscriber.ts";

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
    },
  },
  ops: {
    legacy_import: legacyImport,
    // The merge rule's one read: has the review gate passed for this repo, PR and head.
    review: (rest, input, ctx) => {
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
