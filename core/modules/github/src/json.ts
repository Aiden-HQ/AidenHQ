import type { Json } from "@aidenhq/core-sdk";

// GitHub's payloads are untrusted and only partly typed here: these read a field at a path and answer a plain value (or
// nothing), so a missing or oddly shaped field never throws and never needs a cast.
export const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function dig(v: unknown, ...path: (string | number)[]): unknown {
  let at = v;
  for (const k of path) {
    if (Array.isArray(at) && typeof k === "number") at = at[k];
    else if (isRec(at) && typeof k === "string") at = at[k];
    else return undefined;
  }
  return at;
}

export const str = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "");
// A value that is a string, else null (a column that may be empty).
export const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
export const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const flag = (v: unknown): boolean => v === true;
export const lower = (v: unknown): string | null => (typeof v === "string" ? v.toLowerCase() : null);

// A row's vendor values are JSON by construction; this narrows a built record for the contract.
export type Row = Record<string, Json>;
export const sorted = (xs: string[]): string[] => [...xs].sort();


/** An answer's body: JSON, null when empty, and text that isn't JSON as its `message` (an edge's HTML error page). */
export const parse = (text: string): unknown => {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
};
