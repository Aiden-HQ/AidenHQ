// Types the web reads from the legacy board server's settings-provider.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export type ModelProviderView = {
  provider: string; label: string; account: string | null;
  picks: Record<"default" | "checker" | "advisor", { model: string; effort: string }> | null;
  /** A model is connected for real (the kernel's model step finished), apart from `state`, which stays "ready" until a plan limit or lost sign-in. */
  ready?: boolean;
  /** The provider's suggested model for each role (the kernel's model step), marked "Suggested" in the pickers. */
  suggested?: Partial<Record<"default" | "checker" | "advisor", string>>;
  /** Whether an embedding model is reachable (the active provider's, or another ready one). False: task search is keyword-only. */
  embeddings?: boolean;
  /** ready, quota (the plan's limit), auth (the sign-in is gone), or switching. */
  state: "ready" | "quota" | "auth" | "switching";
  switch: { state: "idle" | "validating" | "draining" | "done" | "failed"; to?: string; blocked?: string[]; swaps?: string[] };
  others: { id: string; label: string }[];
};
