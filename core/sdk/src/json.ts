import { createHash } from "node:crypto";
import canonicalize from "canonicalize";

/** RFC 8785 (JCS) canonical JSON: the one input of every digest a worker, adapter or the core takes over JSON. */
export function canonicalJson(v: unknown): string {
  const s = canonicalize(v);
  if (s === undefined) throw new Error("canonicalJson: the value has no JSON form");
  return s;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The digest of a tool call's arguments, as an adapter's authorization names them. */
export const argsDigest = (args: unknown) => sha256(canonicalJson(args));

/**
 * The digest a write is recorded, decided and sent under: its connection, tool, account, logical args and rendered
 * request. A stored row's null account or rendered request hashes as absent.
 */
export const writeDigest = (w: { connection: string; tool: string; account?: string | null | undefined; args: unknown; rendered?: unknown }) =>
  sha256(canonicalJson({ connection: w.connection, tool: w.tool, account: w.account ?? undefined, args: w.args, rendered: w.rendered ?? undefined }));
