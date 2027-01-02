// Helpers only the official modules and the kernel use (`@aidenhq/core-sdk/official`): outside the module API, so they carry no
// SemVer promise and may change in any release. Local and third-party modules import from `@aidenhq/core-sdk` alone.
export { listDriveFiles } from "./drive.ts";
export { noInstanceDetails, withoutInstanceDetails } from "./instance-details.ts";
export { closedIssues, issueRefs } from "./issue-refs.ts";
export * from "./linked.ts";
export * from "./maintained-repos.ts";
export { ownerTasks, type OwnerTask } from "./owner-tasks.ts";
export { passTx } from "./pass-tx.ts";
export { renderTelegram } from "./telegram-text.ts";

/** Whether a vendor's HTTP status is a permanent refusal: a 4xx other than 408 (timeout) and 429 (rate limit), which a retry may clear. */
export const permanentHttpStatus = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 429;
