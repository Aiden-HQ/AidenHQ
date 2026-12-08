import { isMap } from "@aidenhq/core-sdk";
export class Refused extends Error {}
export const str = (a: Record<string, unknown>, k: string): string | undefined => (typeof a[k] === "string" ? String(a[k]) : undefined);
export const argsOf = (v: unknown): Record<string, unknown> => {
  if (!isMap(v)) throw new Refused("the arguments are an object");
  return v;
};

