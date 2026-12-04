// Where a vendor that refuses an IP address as its redirect host (a sign-in with named_host: Slack, HubSpot) returns to.
// Canonical here (@aidenhq/sdk/vendor/signin-host); scripts/sync-shared.ts copies it into the board and the modules that check or list that redirect.
// On a board reached at https://<ipv4> (public exposure) it is one sslip.io name that Caddy answers only on those sign-ins'
// callback paths, redirecting each to the same path on the board at the IP (scripts/front-door.ts, docs/design/app-doors.md).
import { isIP } from "node:net";

/** Starts with a digit: no app door name (`^[a-z][a-z0-9-]{1,30}$`) can take it. */
export const SIGNIN_LABEL = "0-signin";

/** The origin a named_host sign-in returns to for the board at `board`: the sslip.io name for https on an IPv4 address, else the board's own origin. */
export function signinOrigin(board: string | URL): string {
  const u = new URL(board);
  return u.protocol === "https:" && isIP(u.hostname) === 4 ? `https://${SIGNIN_LABEL}.${u.hostname.replaceAll(".", "-")}.sslip.io` : u.origin;
}
