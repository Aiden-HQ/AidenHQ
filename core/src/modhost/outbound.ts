import { errText, log } from "../kinds/index.ts";
import type { AppMint, AppMints } from "./app-account.ts";
import { SignInUnavailable } from "./oauth.ts";
import type { Health } from "./status.ts";

// What every outbound path (an agent's read, a write's send, a module's `http.fetch`) asks before a request leaves:
// the connection's credential for an account, or the App's token for a need. What a refusal means is the caller's rule.
// After the answer, every path tells the connection's health by the same rules (`healthOf`, `fairTimeout`, `renewOn401`).

/** The credential a request carries: its headers, the concrete account it is (never "default") and the value they hold. */
export type Sent = { headers: Record<string, string>; account: string; value: string };
/** What renewing a refused credential came to: a replacement (another call's, or a refresh's; `same`: one that can't be renewed,
 *  to be sent once more before its refusal counts), the vendor refusing the sign-in (its lapse already recorded), its token
 *  endpoint not answering, or nothing to say of the vendor (no sign-in saved, a held kernel). */
export type Renewal = { sent: Sent; same?: true } | { refused: true } | { outage: string } | { local: true };

// `pathToken`: a `path_token` connection's token is not a header; the kernel fills the URL's `<token>` slot with it.
// `renew`: the vendor answered 401 to `rejected`, the value sent for `account` (`confirmed`: nothing will ask it again, and when that request began). `observe`: what one exchange showed of the
// connection's health; it never throws.
export type Credentials = {
  headers(c: { connection: string; account: string }): Promise<Sent | undefined>;
  pathToken?(c: { connection: string; account: string }): Promise<Sent | undefined>;
  renew?(c: { connection: string; account: string; rejected: string; confirmed?: number }): Promise<Renewal>;
  // `account`: the account the exchange went as; one other than the default says nothing of the connection as a whole.
  observe?(connection: string, health: Health, observedAt: number, why: string, account?: string): Promise<void>;
};

/** A vendor's HTTP answer as health: no answer worth the name (a 5xx, a request timeout) is `unavailable`; a 401 is the
 *  credential's question (`renewOn401`); any other answer, refusals and a 429 included, is the vendor answering. A rate
 *  limit is the vendor working and asking for pace (the sources' scheduler honours its Retry-After), never an outage. */
export const healthOf = (status: number): Health | "rejected" => (status >= 500 || status === 408 ? "unavailable" : status === 401 ? "rejected" : "ok");

/** Whether running out of time says the vendor is slow: only when the request had the connection's whole timeout, not a
 *  remainder a caller's own deadline cut short. */
export const fairTimeout = (budgetMs: number, connectionMs: number) => budgetMs >= connectionMs;

/**
 * The vendor answered 401 to `sent`: renews it once for that same account. A replacement comes back for a caller that may send
 * again; a refusal is already recorded; an outage of the token endpoint is observed here. A caller tells its own caller a
 * transient failure for an outage, never a missing sign-in.
 */
export async function renewOn401(credentials: Credentials, connection: string, sent: Sent, observedAt: number, o: { confirmed?: true } = {}): Promise<Renewal> {
  const r = (await credentials.renew?.({ connection, account: sent.account, rejected: sent.value, ...(o.confirmed ? { confirmed: observedAt } : {}) })) ?? { local: true as const };
  if ("outage" in r) await credentials.observe?.(connection, "unavailable", observedAt, r.outage, sent.account);
  return r;
}

/** The request sent again with `renewal` was answered 401 too. True: it was the same credential, now refused twice, and its lapse
 *  is recorded. False: a sign-in the vendor had just renewed, so the vendor is failing and the connection says so. */
export async function refusedAgain(credentials: Credentials, connection: string, renewal: { sent: Sent; same?: true }, observedAt: number): Promise<boolean> {
  if (renewal.same) return "refused" in (await renewOn401(credentials, connection, renewal.sent, observedAt, { confirmed: true }));
  await credentials.observe?.(connection, "unavailable", observedAt, "the vendor refused a sign-in it had just renewed (401)", renewal.sent.account);
  return false;
}

/** A write's request carrying `sent` was answered `status` (undefined: no answer): the connection's health, and a 401 renews
 *  the credential for the next write. The write itself is never sent again, whatever this finds. */
export async function writeAnswered(credentials: Credentials, connection: string, sent: Sent | undefined, status: number | undefined, startedAt: number): Promise<void> {
  if (!sent) return;
  const h = status === undefined ? "unavailable" : healthOf(status);
  // Best effort: a renewal that fails here (the kernel's store) never changes how the write's own answer is read.
  if (h === "rejected") await renewOn401(credentials, connection, sent, startedAt, { confirmed: true }).catch((err: unknown) => log("error", "modhost", `renewing ${connection}'s sign-in after a write's 401 failed`, err));
  else await credentials.observe?.(connection, h, startedAt, status === undefined ? "the vendor did not answer" : `the vendor answered ${status}`, sent.account);
}

/** A connection's credential headers for one account: `outage` is the vendor's sentence when its token endpoint is down
 *  (not a missing sign-in, so the owner is not sent to reconnect), `missing` when no usable credential is saved, or with
 *  `error` when the lookup itself failed (the kernel's store, not the sign-in): a caller that can retry says so. */
export async function credentialFor(credentials: Credentials, at: { connection: string; account: string }): Promise<Sent | { outage: string } | { missing: true; error?: unknown }> {
  try {
    return (await credentials.headers(at)) ?? { missing: true };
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
