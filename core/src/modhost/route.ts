import { isIP } from "node:net";

// Ported unchanged in behaviour from services/board/src/signin-route.ts (`resolveRoute`) and signin-host.ts: the one
// decision for a sign-in, whether the vendor returns the browser to the board's https callback or to the loopback
// address (a tunnel lands on it by itself; otherwise the owner pastes it back). Start and the setup steps share it.

// What the vendor accepts as a redirect:
// - `register`: the redirect is registered with the vendor as the sign-in starts (dynamic client registration);
// - `preregistered`: a client the owner made lists its redirects; the callback once that list is known to have it;
// - `https`: the vendor takes https redirects only;
// - `loopback`: the vendor's client takes only the loopback address (a Desktop client).
export type Redirect = "register" | "preregistered" | "https" | "loopback";

export type Route = {
  via: "callback" | "loopback" | "none";
  // The origin the sign-in's callback path is appended to; absent for `none`.
  origin?: string;
  why: string;
};

export type RouteInput = {
  redirect: Redirect;
  // The vendor refuses an IP address as a redirect host (Slack, HubSpot): its callback is signinOrigin(board).
  namedHost?: boolean;
  // The board's https address, if it has one.
  board?: URL;
  // The Host the request reached the board by.
  host: string;
  // The redirect origin this sign-in's client last succeeded with.
  remembered?: string;
  signedBefore: boolean;
  // The app lists the loopback address beside its https callback (an app AidenHQ made, e.g. Slack's).
  alsoLoopback?: boolean;
  // The owner chose the paste way.
  paste?: boolean;
};

export const SIGNIN_LOOPBACK = "http://localhost:3121";
// Starts with a digit: no app door name can take it.
const SIGNIN_LABEL = "0-signin";

// The origin a named_host sign-in returns to: the sslip.io name for https on an IPv4 address, else the board's own.
export function signinOrigin(board: URL): string {
  return board.protocol === "https:" && isIP(board.hostname) === 4 ? `https://${SIGNIN_LABEL}.${board.hostname.replaceAll(".", "-")}.sslip.io` : board.origin;
}

const loopbackHost = (h: string) => /^(?:localhost|127\.0\.0\.1):\d{1,5}$/.test(h);

export const callbackOrigin = (board: URL, namedHost?: boolean) => (namedHost ? signinOrigin(board) : board.origin);

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// The vendor's reserved domain takes `https://<one label>.<domain><path>` only: no port, no deeper name.
function boardUnder(board: URL | undefined, domain: unknown): boolean {
  if (!board || board.protocol !== "https:" || board.port || typeof domain !== "string" || !domain) return false;
  const host = board.hostname.toLowerCase();
  const suffix = `.${domain.toLowerCase()}`;
  return host.endsWith(suffix) && LABEL.test(host.slice(0, -suffix.length));
}

type RouteDecl = { https_only?: boolean | undefined; loopback_only?: boolean | undefined; callback_under?: string | undefined };
/**
 * What a sign-in's vendor accepts as a redirect, from its manifest `route` and client registration. `callback_under` lifts
 * `loopback_only` while the board's https host is one label under the domain the named module setting holds.
 */
export function redirectOf(route: RouteDecl, register: "dynamic" | "preregistered" | undefined, board: URL | undefined, setting: (key: string) => unknown): Redirect {
  const asRegistered = register === "dynamic" ? "register" : "preregistered";
  if (route.https_only) return "https";
  if (route.loopback_only) return route.callback_under && boardUnder(board, setting(route.callback_under)) ? asRegistered : "loopback";
  return asRegistered;
}

export function resolveRoute(i: RouteInput): Route {
  const host = i.host.toLowerCase();
  const onBoard = !!i.board && host.replace(/:\d+$/, "") === i.board.hostname;
  const origin = i.board && callbackOrigin(i.board, i.namedHost);
  const loopback = (why: string): Route => ({ via: "loopback", origin: SIGNIN_LOOPBACK, why });
  const callback = (why: string): Route => (origin ? { via: "callback", origin, why } : { via: "callback", why });
  if (i.redirect === "https") {
    if (!i.board) return { via: "none", why: "the vendor sends you back only to an https address, and this board has none" };
    if (!onBoard) return { via: "none", why: `the vendor sends you back only to ${i.board.origin}` };
    return callback("the vendor takes https redirects only");
  }
  // A hand-made client that lists only the board's callback can't take a loopback attempt: send the owner to the board.
  if (i.redirect === "preregistered" && !i.alsoLoopback && i.board && i.remembered === origin && (i.paste || !onBoard)) return { via: "none", why: `its client lists only ${origin}` };
  if (i.paste) return loopback("you chose the paste way");
  // From the tunnel (or a LAN address): the board's https name may not be reachable from this browser.
  if (!onBoard) return loopbackHost(host) ? loopback("opened on the loopback address: the sign-in lands on the board itself") : loopback("the board has no https address here");
  if (i.redirect === "loopback") return loopback("the vendor's client takes only the loopback address");
  if (i.redirect === "register") return callback("the redirect is registered with the vendor as it starts");
  // preregistered: keep the redirect it last worked with; a first sign-in uses the callback (its setup steps show it).
  if (i.remembered) return i.remembered === origin ? callback("the client lists the board's callback") : loopback(`the app lists ${i.remembered}, not this board's address${origin ? ` (${origin})` : ""}: to sign in at the new address, add its callback to the app at the vendor`);
  return i.signedBefore ? loopback("this client was set up with the loopback address") : callback("a new client lists the board's callback (its setup steps show it)");
}
