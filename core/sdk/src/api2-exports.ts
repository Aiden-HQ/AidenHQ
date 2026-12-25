// Module API 2's exports that module API 3 moved to `@aidenhq/core-sdk/official` or dropped: kept, deprecated, for one
// deprecation window ([R:design.module-api]) so a module written for module API 2 still builds. They go at module API 4.

/** @deprecated since module API 3: official-only helpers live at `@aidenhq/core-sdk/official`, outside the module API; this re-export goes at module API 4. */
export * from "./official.ts";
/** @deprecated since module API 3; goes at module API 4. */
export { instanceDetailsIn } from "./instance-details.ts";
/** @deprecated since module API 3; goes at module API 4. */
export type { DriveFile } from "./drive.ts";
/** @deprecated since module API 3: use `capText(text, bytes)`; goes at module API 4. */
export const clipTruncated = (s: string, n: number) => ({ text: s.slice(0, n), ...(s.length > n ? { truncated: true } : {}) });
/** @deprecated since module API 3; goes at module API 4. */
export const AGENT_FIX = "agent-fix";
/** @deprecated since module API 3; goes at module API 4. */
export const TRIAGE_CAP_PER_AUTHOR_DAY = 5;
/** @deprecated since module API 3; goes at module API 4. */
export const TRIAGE_ADMISSION_PER_AUTHOR_DAY = 20;
