import { expect, it } from "bun:test";
import { exposureOf, resolveRoute, type Redirect } from "../src/signin-route.js";

// The one resolver Connect, the setup steps' {redirect_url} and the start share: exposure x the vendor's declared redirect.
const boards = { public: "https://203.0.113.5", tailscale: "https://aiden.tail1234.ts.net", cloudflare: "https://board.example.com" };
const via = (redirect: Redirect, exposure: keyof typeof boards | "local", more: { namedHost?: boolean; remembered?: string; signedBefore?: boolean; paste?: boolean; host?: string; alsoLoopback?: boolean } = {}) => {
  const board = exposure === "local" ? undefined : new URL(boards[exposure]);
  return resolveRoute({ redirect, board, host: more.host ?? (board ? board.host : "localhost:3121"), signedBefore: false, ...more }).via;
};

it("names the exposure from the board's own address", () => {
  expect(exposureOf(undefined)).toBe("local");
  expect(exposureOf(new URL(boards.public))).toBe("public");
  expect(exposureOf(new URL(boards.tailscale))).toBe("tailscale");
  expect(exposureOf(new URL(boards.cloudflare))).toBe("cloudflare");
});

it("returns to the board's callback in every exposure with an https address, for a vendor that registers it", () => {
  for (const e of ["public", "tailscale", "cloudflare"] as const) expect(via("register", e)).toBe("callback");
  expect(via("register", "local")).toBe("loopback");
});

it("keeps loopback for a vendor whose client takes only that", () => {
  for (const e of ["public", "tailscale", "cloudflare", "local"] as const) expect(via("loopback", e)).toBe("loopback");
});

it("uses a hand-made client's callback only for a new sign-in or once its list is known to hold it", () => {
  expect(via("preregistered", "tailscale")).toBe("callback"); // new: the setup steps show the callback
  expect(via("preregistered", "tailscale", { signedBefore: true })).toBe("loopback"); // connected before: its client lists loopback
  expect(via("preregistered", "tailscale", { signedBefore: true, remembered: boards.tailscale })).toBe("callback");
  expect(via("preregistered", "tailscale", { remembered: "http://localhost:3121" })).toBe("loopback");
  expect(via("preregistered", "tailscale", { remembered: "https://old.example.com" })).toBe("loopback"); // the board moved
});

it("lets an app that also lists loopback start the paste way once it has landed on the callback", () => {
  // Slack's app lists the loopback callback beside the board's: landing on the callback is not proof its list stops there.
  expect(via("preregistered", "tailscale", { alsoLoopback: true, remembered: boards.tailscale, paste: true })).toBe("loopback");
  // From the tunnel it is the board's callback the browser reaches: an app that also lists loopback is offered it there too.
  expect(via("preregistered", "tailscale", { alsoLoopback: true, remembered: boards.tailscale, host: "localhost:3121" })).toBe("loopback");
  // A hand-made client keeps the refusal.
  expect(via("preregistered", "tailscale", { remembered: boards.tailscale, paste: true })).toBe("none");
});

it("sends a hand-made client that lists only the board's callback back to the board, never to loopback", () => {
  expect(via("preregistered", "tailscale", { signedBefore: true, remembered: boards.tailscale, host: "localhost:3121" })).toBe("none");
  expect(via("preregistered", "tailscale", { signedBefore: true, remembered: boards.tailscale, paste: true })).toBe("none");
});

it("treats a vendor that refuses an IP address per vendor, by exposure", () => {
  // Public: the sign-in name Caddy redirects to the board; every other exposure keeps the board's own origin.
  const origin = (exposure: keyof typeof boards, more = {}) => resolveRoute({ redirect: "preregistered", namedHost: true, board: new URL(boards[exposure]), host: new URL(boards[exposure]).host, signedBefore: false, ...more }).origin;
  expect(origin("public")).toBe("https://0-signin.203-0-113-5.sslip.io");
  expect(origin("tailscale")).toBe(boards.tailscale);
  expect(origin("cloudflare")).toBe(boards.cloudflare);
  // Landed there before: kept; a client made for loopback stays on it, and a paste can't use a client listing only the name.
  expect(origin("public", { signedBefore: true, remembered: "https://0-signin.203-0-113-5.sslip.io" })).toBe("https://0-signin.203-0-113-5.sslip.io");
  expect(via("preregistered", "public", { namedHost: true, remembered: "http://localhost:3121" })).toBe("loopback");
  expect(via("preregistered", "public", { namedHost: true, remembered: "https://0-signin.203-0-113-5.sslip.io", paste: true })).toBe("none");
  expect(via("preregistered", "cloudflare", { namedHost: true })).toBe("callback");
  expect(via("register", "public")).toBe("callback"); // a registering vendor takes the exact URI it was given
});

it("signs Slack in on the callback once its app lists it: new sign-ins, loopback for apps made before", () => {
  // Slack: preregistered + named_host; its app manifest lists the board callback beside loopback.
  expect(via("preregistered", "tailscale", { namedHost: true })).toBe("callback");
  expect(via("preregistered", "cloudflare", { namedHost: true })).toBe("callback");
  expect(via("preregistered", "public", { namedHost: true })).toBe("callback");
  expect(via("preregistered", "tailscale", { namedHost: true, signedBefore: true })).toBe("loopback"); // an app made before lists loopback only
  expect(via("preregistered", "local", { namedHost: true })).toBe("loopback");
});

it("resolves a Slack redirect per workspace app: one workspace's landing never makes a new app skip the callback", () => {
  // `remembered` and `signedBefore` are the target app's: the board keys them by the app's client (app.ts targetOf), so a
  // second app that landed on nothing starts as a new client (the callback, and a paste way that still works), while an app
  // whose list is loopback keeps it.
  expect(via("preregistered", "public", { namedHost: true })).toBe("callback"); // a new app: its setup steps show the name
  expect(via("preregistered", "public", { namedHost: true, paste: true })).toBe("loopback"); // and the paste way starts
  // Only the app that landed on the name is sent to it, and a different app's memory is not consulted.
  expect(via("preregistered", "public", { namedHost: true, remembered: "https://0-signin.203-0-113-5.sslip.io" })).toBe("callback");
  expect(via("preregistered", "public", { namedHost: true, remembered: "https://0-signin.203-0-113-5.sslip.io", paste: true })).toBe("none");
});

it("lands a sign-in from the tunnel on the board itself, never on a name this browser may not reach", () => {
  for (const r of ["register", "preregistered", "loopback"] as const) expect(via(r, "tailscale", { host: "localhost:3121" })).toBe("loopback");
});

it("starts a fresh paste attempt when the owner chooses it, except where the vendor takes https only", () => {
  expect(via("register", "tailscale", { paste: true })).toBe("loopback");
  expect(via("https", "tailscale", { paste: true })).toBe("callback");
  expect(via("https", "tailscale", { host: "localhost:3121" })).toBe("none");
  expect(via("https", "local")).toBe("none");
});
