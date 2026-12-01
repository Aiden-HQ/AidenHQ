// The one decision for a module sign-in (board.signins): does the vendor send the browser back to the board's own https
// callback (one click, the tab says "Connected"), or to the loopback address the owner pastes back (a tunnel lands on it by
// itself)? Connect, the setup instructions' {redirect_url} and the actual start all ask this, so they always agree.
import { isIP } from "node:net";
import { SIGNIN_LOOPBACK } from "./mcpauth.js";
import { signinOrigin } from "./signin-host.js";

/**
 * What the vendor accepts as a redirect (a module's `redirect`):
 * - `register`: the proxy registers the exact redirect with the vendor (dynamic client registration), so any https board works;
 * - `preregistered`: a client the owner made by hand lists its redirects; the callback is used once that list is known to have it;
 * - `https`: the vendor takes https redirects only (callback or nothing);
 * - `loopback` (the default): the vendor's client takes only the loopback address (a Desktop client, a documented loopback).
 */
export type Redirect = "register" | "preregistered" | "https" | "loopback";
export type Exposure = "public" | "tailscale" | "cloudflare" | "local";

export interface Route {
  /** callback: the vendor returns to the board's https callback. loopback: to http://localhost:3121 (pasted back, or landing through a tunnel). none: this sign-in can't start from here. */
  via: "callback" | "loopback" | "none";
  /** The origin the sign-in's callback path is appended to; undefined for `none`. */
  origin?: string;
  /** In words, why (the dialog and the tests read it). */
  why: string;
}

/** How the board is reached from its https address: no https address is a tunnel or LAN (`local`), an IP address is the public front door, *.ts.net is Tailscale, any other name a Cloudflare domain. */
export function exposureOf(board: URL | undefined): Exposure {
  if (!board) return "local";
  if (isIP(board.hostname.replace(/^\[|\]$/g, ""))) return "public";
  return board.hostname.endsWith(".ts.net") ? "tailscale" : "cloudflare";
}

export interface RouteInput {
  redirect: Redirect;
  /** The vendor refuses an IP address as a redirect host (Slack, HubSpot): its callback is signinOrigin(board). */
  namedHost?: boolean;
  /** The board's https address (BOARD_LAN_URL), if it has one. */
  board?: URL;
  /** The Host the request reached the board by. */
  host: string;
  /** The redirect origin this sign-in last succeeded with (`preregistered` clients keep the list they were made with): callbackOrigin's, or loopback. */
  remembered?: string;
  /** Signed in before: an old sign-in keeps the redirect its client was made with. */
  signedBefore: boolean;
  /**
   * The app the sign-in uses lists the loopback address beside its https callback (an app AidenHQ made, e.g. Slack's): a
   * landing on the callback doesn't prove its list stops there, so a loopback attempt (the paste way) is still allowed. A
   * hand-made client is the opposite: setup shows it one redirect, and it keeps whichever it was made with.
   */
  alsoLoopback?: boolean;
  /** The owner chose the paste way (the callback didn't work). */
  paste?: boolean;
}

const loopbackHost = (h: string) => /^(?:localhost|127\.0\.0\.1):\d{1,5}$/.test(h);

/** The origin the sign-in's https callback is on: the board's own, or for a vendor that refuses an IP, signinOrigin's name. */
export const callbackOrigin = (board: URL, namedHost?: boolean) => (namedHost ? signinOrigin(board) : board.origin);

export function resolveRoute(i: RouteInput): Route {
  const host = i.host.toLowerCase();
  const onBoard = !!i.board && host.replace(/:\d+$/, "") === i.board.hostname;
  const origin = i.board && callbackOrigin(i.board, i.namedHost);
  const loopback = (why: string): Route => ({ via: "loopback", origin: SIGNIN_LOOPBACK, why });
  const callback = (why: string): Route => ({ via: "callback", origin, why });
  if (i.redirect === "https") {
    if (!i.board) return { via: "none", why: "the vendor sends you back only to an https address, and this board has none" };
    if (!onBoard) return { via: "none", why: `the vendor sends you back only to ${i.board.origin}` };
    return callback("the vendor takes https redirects only");
  }
  // A hand-made client that lists only the board's callback can't take a loopback attempt (tunnel or paste): send the owner to the
  // board. An app known to list loopback too is not that client: it may still be started the loopback way.
  if (i.redirect === "preregistered" && !i.alsoLoopback && i.board && i.remembered === origin && (i.paste || !onBoard)) return { via: "none", why: `its client lists only ${origin}` };
  if (i.paste) return loopback("you chose the paste way");
  // From the tunnel (or a LAN address): the board's https name may not be reachable from this browser.
  if (!onBoard) return loopbackHost(host) ? loopback("opened on the loopback address: the sign-in lands on the board itself") : loopback("the board has no https address here");
  if (i.redirect === "loopback") return loopback("the vendor's client takes only the loopback address");
  if (i.redirect === "register") return callback("the redirect is registered with the vendor as it starts");
  // preregistered: the hand-made client lists its redirects. Keep the one it last worked with; a first sign-in uses the callback (its setup steps show it).
  if (i.remembered) return i.remembered === origin ? callback("the client lists the board's callback") : loopback("the client lists the loopback address");
  return i.signedBefore ? loopback("this client was set up with the loopback address") : callback("a new client lists the board's callback (its setup steps show it)");
}
