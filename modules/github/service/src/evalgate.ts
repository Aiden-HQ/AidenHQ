// The one list of paths whose change runs the reviewer eval (CI's `checks` step reads it from the PR's base via `touchesReviewer`; the `reviewer-eval` job in `ci-required` runs it). It gates no merge itself; edit it here only.
export const REVIEWER_CODE = [/^modules\/ai-reviewer\//, /^kernel\/sdk\/src\/(reviewer|pass-rule|instance-details)\.ts$/, /^kernel\/src\/(review-loop|reviews)\.ts$/];
export const touchesReviewer = (files: string[]) => files.some((f) => REVIEWER_CODE.some((r) => r.test(f)));
