export class Refused extends Error {}
export const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (a: Record<string, unknown>, k: string): string | undefined => (typeof a[k] === "string" ? String(a[k]) : undefined);
export const argsOf = (v: unknown): Record<string, unknown> => {
  if (!isMap(v)) throw new Refused("the arguments are an object");
  return v;
};

