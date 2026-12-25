/** A caught value's message (a thrown string or object prints as itself). */
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
