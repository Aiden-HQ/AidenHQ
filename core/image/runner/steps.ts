import { createHash } from "node:crypto";

// A harness's steps in the words legacy's engines gave them (modules/engine-codex/sdk/progress.ts): the kernel's progress judge
// (src/sandbox/stall.ts) reads exactly these, so a command, an edit and a tool call each say what they are.

export const clip = (s: unknown, n: number): string => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
// The argument that says what a tool call is about, in order of how well it reads.
const ARG_KEYS = ["command", "query", "q", "file_path", "filePath", "path", "pattern", "url", "description", "name"];
// A value as JSON with sorted keys, so two calls with the same arguments digest alike whatever the objects' key order.
const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = Object.fromEntries(Object.entries(v));
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
};

/**
 * A tool call's label with the argument it is about, and a digest of all its arguments when there are more than that one: two
 * calls that differ in any argument (a cursor, a page) never look alike, and a genuine repeat still repeats.
 */
export function withArg(label: string, args?: unknown): string {
  if (!args || typeof args !== "object") return label;
  const o: Record<string, unknown> = Object.fromEntries(Object.entries(args));
  const digest = () => createHash("sha256").update(canonical(o)).digest("hex").slice(0, 8);
  for (const k of ARG_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v) return Object.keys(o).length > 1 ? `${label}: ${clip(v, 120)} #${digest()}` : `${label}: ${clip(v, 120)}`;
  }
  return Object.keys(o).length ? `${label}: ${digest()}` : label;
}

/** A finished shell command's fingerprint: its words, exit and output, so the same read with the same result is known as a repeat. */
export const sameOf = (...parts: unknown[]): string => createHash("sha256").update(parts.map((p) => String(p ?? "")).join("\u0000")).digest("hex").slice(0, 16);
