// The small shape helpers every vendor source and worker used to paste into its own files: reading an untrusted
// answer's fields, trimming text, a tool's JSON-schema object, and the millisecond constants.

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** The value when it is a non-empty string, otherwise undefined. */
export const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
/** The value when it is a string, otherwise the empty string. */
export const text = (v: unknown): string => (typeof v === "string" ? v : "");
/** The value as a plain record (a copy), or undefined for anything else, arrays and null included. */
export const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : undefined);

/** The text cut to `n` characters, the last one an ellipsis when it was cut. */
export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** The text cut to `n` characters, with `truncated: true` when it was cut. */
export const clipTruncated = (s: string, n: number) => ({ text: s.slice(0, n), ...(s.length > n ? { truncated: true } : {}) });

/** An instant in milliseconds as ISO-8601 UTC without fractional seconds (`2026-12-02T00:00:00Z`). */
export const isoZ = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A tool's input as a JSON-schema object: the listed properties, the required ones, nothing else. */
export const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
