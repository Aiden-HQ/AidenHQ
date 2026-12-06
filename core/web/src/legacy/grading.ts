// Types the web reads from the legacy board server's grading.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export type GradeState = "open" | "met" | "unmet" | "failed";

export interface Deliverable {
  kind: "pr" | "app" | "apply" | "file" | "report" | "issue";
  ref: string;
}
