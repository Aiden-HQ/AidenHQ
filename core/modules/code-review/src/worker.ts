import { defineModule } from "@aidenhq/core-sdk";
import { audit } from "./audit.ts";
import { codeReviewCombos, codeReviewConfig, codeReviewDismiss, codeReviewFindings, codeReviewGate, codeReviewPosted, codeReviewRecord, codeReviewResolve, gate } from "./tools.ts";
import { onHeadChanged, onPullRequest, onSettingsChanged } from "./subscriber.ts";

export default defineModule({
  tools: {
    code_review: {
      code_review_config: codeReviewConfig,
      code_review_combos: codeReviewCombos,
      code_review_findings: codeReviewFindings,
      code_review_gate: codeReviewGate,
      code_review_record: codeReviewRecord,
      code_review_posted: codeReviewPosted,
      code_review_resolve: codeReviewResolve,
      code_review_dismiss: codeReviewDismiss,
      code_review_audit: audit,
    },
  },
  ops: {
    // The merge rule's one read: has the review gate passed for this repo, PR and head.
    review: (rest, input, ctx) => {
      if (rest !== "gate") throw new Error(`code-review has no review op ${rest}`);
      return gate(input, ctx);
    },
    subscriber: (rest, input, ctx) => {
      if (rest === "code-review.on_pull_request") return onPullRequest(input, ctx);
      if (rest === "code-review.on_head_changed") return onHeadChanged(input, ctx);
      if (rest === "code-review.on_settings_changed") return onSettingsChanged(input, ctx);
      throw new Error(`code-review has no subscriber ${rest}`);
    },
  },
});
