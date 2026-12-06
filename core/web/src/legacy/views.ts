// Types the web reads from the legacy board server's views.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

/** Expanded from the legacy server's schema type (views.ts). */
export type ViewSpec = { layout: "day" | "work"; groupBy: "none" | "agent"; filters: { agent?: string[] | undefined; state?: ("done" | "needs_you" | "working" | "waiting" | "blocked" | "idle")[] | undefined; label?: string[] | undefined; priority?: ("critical" | "high" | "medium" | "low")[] | undefined; project?: string[] | undefined; updated?: "today" | "7d" | "30d" | null | undefined; text?: string | undefined; }; };
