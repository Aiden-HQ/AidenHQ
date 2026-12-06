import type { HostApi } from "@aidenhq/core-sdk";

// What sharing a local module would send: the kernel reads it at the install's pinned commit and scans it before any
// file reaches this worker, so a refused module arrives here as findings only.
export async function preview(input: unknown, ctx: HostApi): Promise<unknown> {
  const module = typeof input === "object" && input !== null && "module" in input ? input.module : undefined;
  if (typeof module !== "string") throw new Error("pass { module }: the local module to share");
  return ctx.host("share.export", { module });
}
