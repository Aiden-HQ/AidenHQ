import type { HostApi } from "@aidenhq/core-sdk";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// What sharing a local module would send: the kernel reads it at the install's pinned commit and scans it before any
// file reaches this worker, so a refused module arrives here as findings only. A clean one answers its digest and file
// list; `file` reads one file's text, so no answer is the whole package at once.
export async function preview(input: unknown, ctx: HostApi): Promise<unknown> {
  const module = isMap(input) ? input.module : undefined;
  const file = isMap(input) ? input.file : undefined;
  if (typeof module !== "string" || (file !== undefined && typeof file !== "string")) throw new Error("pass { module, file? }: the local module to share, and one of its files to read");
  const x = await ctx.host("share.export", { module });
  if (!isMap(x) || !Array.isArray(x.files)) return x;
  const files = x.files.filter(isMap);
  if (file !== undefined) {
    const f = files.find((y) => y.path === file);
    if (!f) throw new Error(`${module} shares no file ${file}`);
    return { module, sha: x.sha, digest: x.digest, path: f.path, text: f.text };
  }
  return { module, sha: x.sha, digest: x.digest, files: files.map((f) => ({ path: f.path, bytes: typeof f.text === "string" ? Buffer.byteLength(f.text) : 0 })) };
}
