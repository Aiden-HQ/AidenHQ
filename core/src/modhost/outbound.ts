import { errText, log } from "../kinds/index.ts";
import type { AppMint, AppMints } from "./app-account.ts";
import { SignInUnavailable } from "./oauth.ts";

// What every outbound path (an agent's read, a write's send, a module's `http.fetch`) asks before a request leaves:
// the connection's credential for an account, or the App's token for a need. What a refusal means is the caller's rule.

// `pathToken`: a `path_token` connection's token is not a header; the kernel fills the URL's `<token>` slot with it.
export type Credentials = {
  headers(c: { connection: string; account: string }): Promise<Record<string, string> | undefined>;
  pathToken?(c: { connection: string; account: string }): Promise<string | undefined>;
};

/** A connection's credential headers for one account: `outage` is the vendor's sentence when its token endpoint is down
 *  (not a missing sign-in, so the owner is not sent to reconnect), `missing` when no usable credential is saved, or with
 *  `error` when the lookup itself failed (the kernel's store, not the sign-in): a caller that can retry says so. */
export async function credentialFor(credentials: Credentials, at: { connection: string; account: string }): Promise<{ headers: Record<string, string> } | { outage: string } | { missing: true; error?: unknown }> {
  try {
    const headers = await credentials.headers(at);
    return headers ? { headers } : { missing: true };
  } catch (err) {
    if (err instanceof SignInUnavailable) return { outage: err.message };
    log("error", "modhost", `the credential of ${at.connection} could not be had`, err);
    return { missing: true, error: err };
  }
}

/** The App's token for a need: `none` when that App is not set up, or does not cover the target with what the need
 *  asks; `broken` (why) when it can't be used. Filing falls back to the owner on `none`, sending never does, reading
 *  does unless the connection is its App's alone; a `broken` App is never replaced by the owner. */
export async function appToken(mints: AppMints | undefined, need: { identity: "install" | "checker"; target: string; permissions: Parameters<AppMint["token"]>[1] }, o: { fresh?: true } = {}): Promise<{ token: string; app: string } | { none: true } | { broken: string }> {
  const mint = mints?.[need.identity];
  if (!mint) return { none: true };
  try {
    return (await mint.token(need.target, need.permissions, o)) ?? { none: true };
  } catch (err) {
    return { broken: errText(err) };
  }
}
