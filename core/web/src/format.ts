/** Dollar amounts. Each shape is a surface's own wording, so they stay distinct: a cost line says "<$0.01", a per-task rate shows three places. */
const dash = "—";

/** "$1.23"; "—" when unknown. */
export const usd = (n: number | null | undefined) => (n == null ? dash : `$${n.toFixed(2)}`);
/** `usd` with "<$0.01" for a cost too small to show. */
export const usdMin = (n: number | null) => (n == null ? dash : n > 0 && n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
/** "$0", "<$0.01", else "$1.23". */
export const usdShort = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
/** `usdShort` for a total: no cents from $100, thousands separated from $1,000. */
export const usdTotal = (n: number | null | undefined) => (n == null ? dash : n >= 1000 ? `$${Math.round(n).toLocaleString("en-US")}` : n >= 100 ? `$${n.toFixed(0)}` : usdShort(n));
/** Three places under $1: a cost per task. `fromZero` also shows a zero that way ("$0.000"). */
export const usdFine = (n: number, fromZero = false) => `$${(fromZero ? n < 1 : n > 0 && n < 1) ? n.toFixed(3) : n.toFixed(2)}`;

/** Whether two values hold the same data (compared as JSON). */
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** How long a run took: "850ms", "4.2s" or "3m 12s"; a dash while it has no end. */
export const duration = (ms: number | null) => (ms == null ? dash : ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
