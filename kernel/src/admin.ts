// K4 kernel pages on the admin listener (127.0.0.1:3120; spec §2.3, §2.5; lean 3a): sign-in, the approval list and card
// pages' old addresses (they redirect to the board, the one approvals UI), the owner's confirmation page and the owner message
// frame. Server-rendered; its one script is the theme switch (THEME_JS).
// - Every request names an allowed Host (DNS rebinding); every route but /healthz, sign-in, a model provider's callback and GitHub's
//   App manifest return (each by a single-use state an admin's page made) needs a ready admin's session (TOTP enrolled), stamped `account:<id>` from the session, never from the request.
// - The OAuth authorization server for the owner's MCP clients (Better Auth's oauthProvider, auth-rules.ts): its metadata,
//   token, register and revoke need no session (a client's own credentials; no Origin check, they aren't browser forms);
//   authorize goes on only with a ready admin's session (else to sign-in and back), and /oauth/consent is an admin page.
// - Every POST carries this listener's own Origin, exactly (cookies ignore ports, so the board's origin on the same host is
//   refused here), and, signed in, a token bound to the session that only a page from this origin carries (A6).
// - Every page sends frame-ancestors 'none', except /owner/message, which the board's origins may frame: it only sends what
//   the owner typed into it (A7). Every one-click owner action here happens on a top-level page. Cards are decided on the board
//   (its Approve and Reject, through /v1/owner/decide with the admin's board session: auth-api.ts), never on a page here.
// - /setup (spec §6.10, A42): the first-run page, only with the single-use token ops/setup.sh --unattended prints and only
//   while no admin exists. A GET changes nothing; the submit is checked in full, then spends the token, makes the owner's
//   account and hands over to /auth/enrol for the authenticator. The owner then picks the model on /setup/model: one card per
//   provider module's sign-in (modules/*/src/signin.ts; model-step.ts holds the logic), then that provider's own way in
//   (Connect, a pasted key, address or code) and a probe; a plan also confirms its models and acknowledges its privacy notice.
//   On success the choice goes into the kernel's provider.json and the owner on to the board's welcome. A vendor's return is a
//   cross-site navigation, so the SameSite=Strict session cookie isn't sent: the callback /setup/callback/<state> needs no
//   session. The random state in its path names a pending entry the owner's model page made (verifier, account), spent on first
//   use and gone after 10 minutes. It answers with a page that moves on to /setup/model itself (a same-site navigation, so the
//   cookie comes back) with the outcome.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SigninResult } from "./gateway/providers.ts";
import type { ModelStep } from "./model-step.ts";
import type { AdminSession, Step } from "./accounts.ts";
import { ORG, manifest, type MadeApp } from "./github-app.ts";
import type { Api } from "./channels.ts";
import { NIGHT, hourWords } from "./clock.ts";
import type { State as UpdateState } from "./updates.ts";

type Deps = {
  accounts: {
    sessionOf: (req: IncomingMessage) => Promise<AdminSession | null>; step: (req: IncomingMessage, sub: string, body: Record<string, unknown>) => Promise<Step>; secret: string;
    mintUiCode: (who: AdminSession, module: string, origin: string, state: string) => string;
    mintDoorCode?: (who: AdminSession, origin: string, state: string) => string;
    hasAdmin: () => boolean; claimSettled: () => Promise<void>; setupOpen: (token: string) => boolean; claimSetup: (token: string, input: { email: string; name: string; password: string }) => Promise<{ id: string }>;
    oauth: (req: IncomingMessage, res: ServerResponse, sub: string, search?: string) => Promise<void>; mcpClientName: (clientId: string) => string;
  };
  /** First-run setup's vault side: the owner email settings fix, the recovery key shown once, and secret writes. */
  firstRun?: { ownerEmail: () => string | undefined; recoveryKey: () => string; fields: () => SetupField[]; has: (secret: string) => boolean; save: (secret: string, value: string) => void; forgetRecoveryKey: () => void };
  ownerMessage: (b: { text?: unknown; task?: unknown }) => Promise<{ task: { identifier: string } }>;
  /** The control plane as the owner (a confirmed status change). */
  owner: Api;
  hosts: () => string[];
  /**
   * The origins a form may come from: the front door's (https://<name>:<port>, whatever Host its proxy passes on) and the
   * loopback addresses. Never derived from the Host: on one host name the board's origin differs only by port.
   */
  origins: () => string[];
  /** Origins that may frame /owner/message (the board's). */
  frameOrigins: () => string[];
  /** Module UI origins a session may be handed to (/auth/handoff), each with its module: the board's origins. */
  uiOrigins?: () => Record<string, string>;
  /** The model step (model-step.ts): the provider modules' sign-ins, their probe, and finishing the step. */
  model?: ModelStep;
  /** The app doors' origins as one CSP source (`http://*.localhost:3130`), when there is a door: sign-in ends on a door host. */
  doorSource?: () => string | undefined;
  /** The board's front door: /recovery-key and the model step send the owner on to its welcome. */
  boardUrl?: () => string | undefined;
  /** Code review's optional GitHub App (github-app.ts), while the github module is on: made from the manifest flow, saved by the kernel alone. */
  githubApp?: { name: () => string; ready: () => boolean; convert: (code: string) => Promise<MadeApp>; save: (app: MadeApp) => void; remove: () => void };
  /** Release updates (updates.ts): what the updater recorded, and Update now (an admin's tap) for the release it shows. */
  updates?: { view: () => UpdateState; requestNow: (release: string, by: string) => string; requestPin: (by: string) => Promise<string> };
  log?: (msg: string, f?: Record<string, unknown>) => void;
};

/** What the listener serves: the router dispatches from this table and scripts/lean/contract-lock.ts reads it. */
export const ROUTES = [
  { method: "GET", path: "/healthz", auth: "none" },
  { method: "GET", path: "/setup", auth: "setup-token" },
  { method: "POST", path: "/setup", auth: "origin+setup-token" },
  { method: "GET", path: "/auth/sign-in", auth: "none" },
  { method: "POST", path: "/auth/sign-in", auth: "origin" },
  { method: "GET", path: "/auth/totp", auth: "none" },
  { method: "POST", path: "/auth/totp", auth: "origin" },
  { method: "GET", path: "/auth/set-password", auth: "none" },
  { method: "POST", path: "/auth/set-password", auth: "origin" },
  { method: "GET", path: "/auth/enrol", auth: "session" },
  { method: "POST", path: "/auth/enrol", auth: "session+csrf" },
  { method: "GET", path: "/auth/password", auth: "admin" },
  { method: "POST", path: "/auth/password", auth: "admin+csrf" },
  { method: "POST", path: "/auth/sign-out", auth: "origin" },
  { method: "GET", path: "/auth/handoff", auth: "admin" },
  { method: "GET", path: "/setup/model", auth: "admin" },
  { method: "POST", path: "/setup/model", auth: "admin+csrf" },
  { method: "GET", path: "/setup/callback/:state", auth: "pkce-state" },
  { method: "GET", path: "/setup/github-app", auth: "admin" },
  { method: "POST", path: "/setup/github-app", auth: "admin+csrf" },
  { method: "GET", path: "/setup/github-app/:state", auth: "manifest-state" },
  { method: "GET", path: "/recovery-key", auth: "admin" },
  { method: "POST", path: "/recovery-key", auth: "admin+csrf" },
  { method: "GET", path: "/", auth: "admin" },
  { method: "GET", path: "/approvals", auth: "admin" },
  { method: "GET", path: "/approvals/:id", auth: "admin" },
  { method: "GET", path: "/owner/message", auth: "admin" },
  { method: "POST", path: "/owner/message", auth: "admin+csrf" },
  { method: "GET", path: "/owner/confirm", auth: "admin" },
  { method: "POST", path: "/owner/confirm", auth: "admin+csrf" },
  { method: "GET", path: "/updates", auth: "admin" },
  { method: "POST", path: "/updates", auth: "admin+csrf" },
  { method: "GET", path: "/.well-known/oauth-authorization-server", auth: "none" },
  { method: "GET", path: "/oauth2/authorize", auth: "admin" },
  { method: "POST", path: "/oauth2/token", auth: "oauth-client" },
  { method: "POST", path: "/oauth2/register", auth: "none" },
  { method: "POST", path: "/oauth2/revoke", auth: "oauth-client" },
  { method: "GET", path: "/oauth/consent", auth: "admin" },
  { method: "POST", path: "/oauth/consent", auth: "admin+csrf" },
] as const;
/** OAuth's client endpoints: called by MCP clients, not posted from a page here. */
const OAUTH_CLIENT = new Set(["/oauth2/token", "/oauth2/register", "/oauth2/revoke"]);
const compiled = ROUTES.map((r) => ({ ...r, re: new RegExp(`^${r.path.replace(":id", "(k-[0-9a-f]{16})").replace(":state", "([\\w-]{22})")}$`) }));
const STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"];

/** A secret a module asks for on /setup (its provided secret's `setup:`, compiled into config/kernel/modules.json `setup`). */
export type SetupField = {
  module: string; secret: string; label: string; pattern: string; help?: string; required?: boolean;
  /** For a JSON-map secret a module page declares (board.pages secret_maps): each field's kind and own cap (300 when it declares none). */
  fields?: { name: string; kind: string; maxLength?: number }[];
};
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
class Refusal extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const CSS = `:root{color-scheme:light dark;--bg:light-dark(#f9f9fb,#111113);--surface:light-dark(#fff,#18191b);--surface-2:light-dark(#f0f0f3,#212225);--line:light-dark(#d9d9e0,#2e3135);--text:light-dark(#1c2024,#edeef0);--muted:light-dark(#60646c,#b0b4ba);--accent:light-dark(#3b3be8,#4f4ff0);--accent-hover:light-dark(#2c2cd6,#6363f5);--on-accent:#fff;--link:light-dark(#3b3be8,#a9abff);--danger:light-dark(#ce2c31,#ff9592);--danger-soft:light-dark(#feebec,#3b1219);--ok:light-dark(#2a7e3b,#70e086)}[data-theme=light]{color-scheme:light}[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box}body{font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;background:var(--bg);color:var(--text)}main{max-width:760px;margin:0 auto;padding:16px}
h1{font-size:22px;line-height:1.25;margin:16px 0 12px}h2{font-size:16px;margin:24px 0 8px}a{color:var(--link)}
header{display:flex;flex-wrap:wrap;gap:4px 16px;align-items:center;padding:8px 16px;background:var(--surface);border-bottom:1px solid var(--line)}header b{margin-right:8px;color:var(--accent)}header a,header button{color:var(--text);background:none;border:0;font:inherit;cursor:pointer;text-decoration:none;padding:4px 0}header a:hover,header button:hover{color:var(--link)}
header form{margin-left:auto}.card{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin:10px 0;overflow-wrap:anywhere}
.muted{color:var(--muted);font-size:13px}.err{color:var(--danger);background:var(--danger-soft);border-radius:6px;padding:8px 10px}.ok{color:var(--ok)}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--surface-2);padding:8px;border-radius:6px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;margin:4px 0 8px}
code{background:var(--surface-2);padding:1px 4px;border-radius:4px;overflow-wrap:anywhere}
input,textarea,select{font:inherit;color:var(--text);background:var(--surface);padding:8px 10px;border:1px solid var(--line);border-radius:6px;width:100%}label{display:block;margin:8px 0}
input[type=checkbox]{accent-color:var(--accent);margin-right:6px;vertical-align:middle}
a.b{display:inline-block;text-decoration:none}button.b,a.b{font:inherit;font-weight:500;padding:8px 14px;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);cursor:pointer}button.b:hover,a.b:hover{background:var(--accent-hover)}button.r{background:transparent;color:var(--danger);border-color:var(--danger)}button.r:hover{background:var(--danger-soft)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}input:focus-visible,textarea:focus-visible{outline-offset:0;border-color:var(--accent)}
.pick{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;align-items:start}.pick .card{margin:0}.pick h2{margin:0 0 4px}
footer.theme{max-width:760px;margin:0 auto;padding:0 16px 24px;container-type:inline-size}.tb{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:13px}.tb .seg{display:inline-flex;gap:2px;padding:2px;border:1px solid var(--line);border-radius:6px;background:var(--surface-2)}.tb .seg button{font:inherit;color:var(--muted);background:none;border:0;border-radius:4px;padding:3px 10px;cursor:pointer;white-space:nowrap}.tb .seg button[aria-pressed=true]{background:var(--surface);color:var(--text);font-weight:600}.tb select{display:none;width:auto}
@container (max-width:340px){.tb .seg{display:none}.tb select{display:block}}
@media(max-width:600px){button.b{min-height:44px}}`;

// The theme choice is this browser's (localStorage "aidenhq.theme": light or dark; absent follows the device), the same key and
// before-paint apply as the board's public/theme.js. The one inline script is allowed by its hash, so a page can run nothing else.
const THEME_JS = `var K="aidenhq.theme",R=document.documentElement,cur,get=function(){if(cur)return cur;try{var t=localStorage.getItem(K);return t==="light"||t==="dark"?t:"system"}catch(e){return"system"}},put=function(t){cur=t;try{t==="system"?localStorage.removeItem(K):localStorage.setItem(K,t)}catch(e){}t==="system"?delete R.dataset.theme:R.dataset.theme=t;show()},show=function(){var t=get();document.querySelectorAll("[data-theme-set]").forEach(function(b){b.setAttribute("aria-pressed",String(b.dataset.themeSet===t))});document.querySelectorAll("select[data-theme-pick]").forEach(function(s){s.value=t})};
get()!=="system"&&(R.dataset.theme=get());
addEventListener("DOMContentLoaded",function(){show();document.querySelectorAll("[data-theme-set]").forEach(function(b){b.onclick=function(){put(b.dataset.themeSet)}});document.querySelectorAll("select[data-theme-pick]").forEach(function(s){s.onchange=function(){put(s.value)}})});`;
const THEME_HASH = `'sha256-${createHash("sha256").update(THEME_JS).digest("base64")}'`;
const THEME_HEAD = `<script>${THEME_JS}</script>`;
const THEME_FOOT = `<footer class="theme"><div class="tb"><span>Theme</span><span class="seg" role="group" aria-label="Theme"><button type="button" data-theme-set="system">System</button><button type="button" data-theme-set="light">Light</button><button type="button" data-theme-set="dark">Dark</button></span><select data-theme-pick aria-label="Theme"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></div></footer>`;
/** Whether the request is a frame's navigation (the board embeds /owner/message): that page follows the board instead. */
const framed = (req: IncomingMessage) => req.headers["sec-fetch-dest"] === "iframe";
/** A page with the theme script in its head and the switch below it. */
const themed = (html: string) => html.replace("</head>", `${THEME_HEAD}</head>`).replace("</body>", `${THEME_FOOT}</body>`);

/** The /updates page: the running release, the followed pin when it differs, the one available with what changed, the last install, and Update now. */
function updatesPage(u: UpdateState, form: (inner: string) => string): string {
  const when = (t?: string | null) => (t ? new Date(t).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "never");
  if (!u.current) return `<h1>Updates</h1><p>This server doesn't follow a release, so it never updates itself: its product is pinned by hand (docs/setup.md, Upgrading the product).</p>`;
  const a = u.available, pin = u.current;
  // What the pin actually runs: its kernel fork when it names one, so an applied fork is not reported as the pin unapplied.
  const eff = pin.kernel ?? pin.product;
  const running = u.running ?? { name: pin.name, product: eff, generation: null };
  const run = running.name ? esc(running.name) : `product ${esc(running.product.slice(0, 12))}`;
  const generation = running.generation != null ? ` (generation ${running.generation})` : "";
  const differs = running.product !== eff;
  const state = differs
    ? `This server runs <b>${run}</b>${generation}, not the release pinned on main: the instance follows <b>${esc(pin.name)}</b> (${esc(pin.product.slice(0, 12))}). A failed apply or a rollback leaves this behind; the pin has not been applied here.`
    : `This server runs <b>${run}</b>${generation}, following <b>${esc(pin.name)}</b>.`;
  const reapply = differs
    ? `<div class="card"><h2>Re-apply ${esc(pin.name)}</h2><p class="muted">The pin ${esc(pin.product.slice(0, 12))} is already on the instance's main, but this host is running ${esc(running.product.slice(0, 12))}. Re-applying files the pin as an apply again.</p>${form(`<input type="hidden" name="reapply" value="1"><button class="b">Re-apply ${esc(pin.name)}</button>`)}</div>`
    : "";
  const last = u.last ? `<div class="card"><b>Last update:</b> ${esc(u.last.release)} ${u.last.outcome === "installed" ? `<span class="ok">installed</span>` : `<span class="err">failed</span>: ${esc(u.last.why ?? "")}`} · ${esc(when(u.last.at))} · by ${esc(u.last.by)}</div>` : "";
  const avail = a
    ? `<div class="card"><h2>${esc(a.name)} is available</h2>${a.notes.length ? `<ul>${a.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}<p class="muted">Every change since ${esc(a.from.name)}: <a href="${esc(a.compare)}" target="_blank" rel="noopener">${esc(a.compare)}</a></p>
<p class="muted">Verified against the official release: its commits, its tested stamp and its image digests. Update now files it as an apply, like any change to this server: the AI reviewer checks it while auto-updates are on, else it waits for your approval; a failed health check puts this server back on ${esc(a.from.name)}.</p>
${form(`<input type="hidden" name="release" value="${esc(a.name)}"><button class="b">Update now</button>`)}</div>`
    : `<p>${u.error ? `<span class="err">${esc(u.error)}</span>` : "Nothing newer is out."}</p>`;
  return `<h1>Updates</h1><p>${state} Auto-updates are <b>${u.auto ? "on" : "off"}</b>${u.auto ? `: a newer release is filed between ${hourWords(NIGHT.from, u.timeFormat)} and ${hourWords(NIGHT.to, u.timeFormat)} (${esc(u.timezone ?? "UTC")}) and installs on the AI reviewer's yes` : ": you're told, and Update now files it for your approval"}. Change it in the board's Settings (auto_update). Last checked ${esc(when(u.checkedAt))}.</p>${reapply}${avail}${last}`;
}

export function createAdmin(d: Deps) {
  const log = d.log ?? (() => {});
  const csrf = (s: AdminSession) => createHmac("sha256", d.accounts.secret).update(`csrf:${s.session.id}`).digest("hex");
  const proto = (req: IncomingMessage) => (String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim().toLowerCase() === "https" ? "https" : "http");

  const boardOrigin = () => { const u = d.boardUrl?.(); return u ? ` ${new URL(u).origin}` : ""; };
  function send(res: ServerResponse, status: number, html: string, frame?: string[], extra: Record<string, string | string[]> = {}, plain = false) {
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // same-origin, not no-referrer: under no-referrer a browser posts these forms with Origin: null, which the check refuses.
      "referrer-policy": "same-origin",
      ...(frame ? {} : { "x-frame-options": "DENY" }),
      // A form that succeeds redirects to the board's welcome, or (sign-in from an app door) through /auth/handoff to that
      // door: browsers apply form-action to the whole redirect chain.
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src ${THEME_HASH}; form-action 'self'${boardOrigin()}${d.doorSource?.() ? ` ${d.doorSource()}` : ""}; base-uri 'none'; frame-ancestors ${frame?.length ? frame.join(" ") : "'none'"}`,
      ...extra,
      // a page's own policy (the GitHub and consent redirects) allows the theme script too
      ...(typeof extra["content-security-policy"] === "string" ? { "content-security-policy": extra["content-security-policy"].replace("default-src 'none';", `default-src 'none'; script-src ${THEME_HASH};`) } : {}),
    }).end(plain ? html : themed(html));
  }
  const doc = (title: string, body: string, s?: AdminSession | null, head = "") =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${head}<title>${esc(title)} · AidenHQ</title><style>${CSS}</style></head><body>` +
    (s?.ready ? `<header><b>AidenHQ</b><a href="${esc(`${d.boardUrl?.() ?? ""}/#/`)}">Home</a><a href="/owner/message">Message</a>${d.updates?.view().current ? `<a href="/updates">Updates</a>` : ""}<a href="/auth/password">Password</a><form method="post" action="/auth/sign-out"><button>Sign out</button></form></header>` : "") +
    `<main>${body}</main></body></html>`;
  const redirect = (res: ServerResponse, to: string, cookies: string[] = []) =>
    void res.writeHead(303, { location: to, "cache-control": "no-store", ...(cookies.length ? { "set-cookie": cookies } : {}) }).end();
  const form = (action: string, inner: string, s?: AdminSession | null) => `<form method="post" action="${esc(action)}">${s ? `<input type="hidden" name="csrf" value="${csrf(s)}">` : ""}${inner}</form>`;
  const safeNext = (n: string | null) => (n && (/^\/(approvals|owner|recovery-key|setup\/model)[\w/?=&.-]*$/.test(n) || /^\/(auth\/handoff|oauth2\/authorize)\?[\w=&.%:~+-]*$/.test(n)) ? n : welcome());

  async function body(req: IncomingMessage): Promise<URLSearchParams> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > 64_000) throw new Refusal(413, "too large"); chunks.push(c); }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  }
  const step = (req: IncomingMessage, sub: string, b: Record<string, unknown>) => d.accounts.step(req, sub, b);

  const pages = {
    signIn: (msg = "", next = "") => doc("Sign in", `<h1>Sign in</h1>${msg}${form(`/auth/sign-in${next ? `?next=${encodeURIComponent(next)}` : ""}`, `<label>Email<input name="email" type="email" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button class="b">Sign in</button>`)}`),
    totp: (msg = "", next = "") => doc("Authenticator code", `<h1>Authenticator code</h1>${msg}${form(`/auth/totp${next ? `?next=${encodeURIComponent(next)}` : ""}`, `<label>6-digit code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required></label><button class="b">Continue</button>`)}`),
    setPassword: (token: string, msg = "") => doc("Set your password", `<h1>Set your password</h1>${msg}${form("/auth/set-password", `<input type="hidden" name="token" value="${esc(token)}"><label>New password (12 characters or more)<input name="password" type="password" autocomplete="new-password" minlength="12" required></label><button class="b">Set password</button>`)}`),
  };
  const err = (m: string) => `<p class="err">${esc(m)}</p>`;
  // Never re-renders the password: only the email and name come back after a refusal.
  const setupPage = (token: string, fr: NonNullable<Deps["firstRun"]>, msg = "", v: { email?: string; name?: string } = {}) => {
    const fixed = fr.ownerEmail();
    return doc("Set up AidenHQ", `<h1>Set up AidenHQ</h1>${msg}${form("/setup", `<input type="hidden" name="token" value="${esc(token)}">
<h2>Your account</h2><label>Email<input name="email" type="email" autocomplete="username" maxlength="200" required value="${esc(fixed ?? v.email ?? "")}"${fixed ? " readonly" : ""}></label>
<label>Name<input name="name" maxlength="100" value="${esc(v.name ?? "")}"></label><label>Password (12 characters or more)<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required></label>
<p class="muted">Next: an authenticator app (admins sign in with a code from it), then the AI model your agents use.</p>
<button class="b">Create account</button>`)}`);
  };
  // Pending GitHub App manifests, by their state: the account or org it is for and the admin who started it.
  const appPending = new Map<string, { org: string; account: string; at: number; gen: number; code?: string }>();
  // Each save or removal of the App moves this on: a flow started before one (another tab) is refused, never saved over it.
  let appGen = 0;
  // The board's own sign-in handoff (services/board/src/kernel-auth.ts): the owner arrives signed in there, and the board's
  // welcome gate opens #/welcome until setup is finished.
  // A sign-in with nowhere else to go (it began at the board, or on this page) ends there too, never on the approvals list.
  const welcome = () => (d.boardUrl?.() ? `${d.boardUrl()}/auth/start` : "/auth/password");
  // The owner goes on to the model step, or (a model key given at install) straight to the board's welcome, which shows the
  // recovery key and the modules' flows until it is finished.
  const afterEnrol = (s: AdminSession) => (d.model && s.account.owner ? (d.model.ready() ? welcome() : "/setup/model") : welcome());
  // The model step (/setup/model): a card per provider module's sign-in, then the chosen provider's own way in and, for a plan,
  // its models and privacy notice. A page needs the two-column grid here, so the model pages are wider than the rest.
  const WIDE = `<style>body main{max-width:1040px}.card h2{margin:0 0 4px}.pick .card{display:flex;flex-direction:column;gap:6px}.pick .card .b{margin-top:auto;align-self:flex-start}.card p{margin:0 0 6px}.pick .card p{margin:0}.pick .sug{font-size:12px;color:var(--muted);border-top:1px solid var(--line);padding-top:8px;margin-top:4px}.pick .sug b{color:var(--text);font-weight:500;overflow-wrap:anywhere}.priv{background:var(--surface-2);border-radius:6px;padding:10px 12px;margin:10px 0}.priv p{margin:0 0 6px}.priv ul{margin:0;padding-left:18px}input[type=checkbox]{width:auto}.links a+a{margin-left:16px}</style>`;
  const modelDoc = (body: string, s: AdminSession) => doc("Connect a model", `<h1>Connect a model</h1>${body}`, s, WIDE);
  const PASTE: Record<string, { h: string; label: string; help: string; type: string }> = {
    key: { h: "Use your API key", label: "API key", help: "Paste a key you have.", type: "password" },
    address: { h: "Paste the address you land on", label: "Address", help: "After you sign in the page may not load: copy its address from the browser's bar and paste it here.", type: "text" },
    code: { h: "Paste the code", label: "Code", help: "After you sign in it shows a code: copy it and paste it here.", type: "text" },
  };
  const modelHome = async (s: AdminSession, msg = "", all = false) => {
    const m = d.model!, ready = m.ready();
    const cards = await Promise.all(m.signins(all).map(async (x) => {
      const sug = await m.suggest(x.id).then((v) => v.picks, () => undefined);
      return `<div class="card"><h2>${esc(x.label)}</h2><p class="muted">${esc(x.blurb)}</p>${sug ? `<p class="sug">Agents and chat <b>${esc(sug.default.model)}</b><br>Reviews <b>${esc(sug.checker.model)}</b></p>` : ""}<a class="b" href="/setup/model?provider=${encodeURIComponent(x.id)}${all ? "&switch=1" : ""}">${m.switching(x.id) ? "Switch to" : ready ? "Reconnect" : "Choose"} ${esc(x.label)}</a></div>`;
    }));
    return modelDoc(`<p>${all ? `Your agents think with ${esc(m.signin(m.current())?.label ?? m.current())} today. Switching moves everything to the provider you pick: running work finishes first, files, task and chat history and schedules stay, and each agent's conversation starts fresh from its task.` : "Your agents think with an AI model. Pick where it comes from: your plan, or a key."}</p>${msg}${ready ? `<p class="muted">A model is already set up. <a href="${esc(welcome())}">${all ? "Keep it" : "Continue"}</a></p>` : ""}<div class="pick">${cards.join("")}</div>`, s);
  };
  /** One provider's page: its sign-in (Connect, a paste), or once signed in a plan's models and privacy notice. `fail`: what the last try came to. */
  const modelProvider = async (req: IncomingMessage, s: AdminSession, id: string, fail?: Extract<SigninResult, { ok: false }>, again = false, all = false, via?: Awaited<ReturnType<NonNullable<typeof d.model>["begin"]>>) => {
    const m = d.model!, x = m.signin(id)!;
    const swIn = all ? `<input type="hidden" name="switch" value="1">` : "", swQ = all ? "&switch=1" : "";
    const back = m.signins(all).length > 1 ? `<p class="muted"><a href="/setup/model${all ? "?switch=1" : ""}">Choose another way in</a></p>` : "";
    const blurb = `<p>${esc(x.blurb)}</p>`;
    // A plan's privacy notice comes with the form that runs the check: that check is the first inference the vendor sees, so
    // the notice is accepted before it, on the paste, retry and models pages alike.
    const priv = x.privacy ? `<div class="priv"><p>${esc(x.privacy.text)}</p><ul>${x.privacy.links.map((l) => `<li><a href="${esc(l.href)}" target="_blank" rel="noopener">${esc(l.label)}</a></li>`).join("")}</ul></div><label><input type="checkbox" name="ack" value="1" required>I understand, and want to continue</label>` : "";
    const retry = fail?.retry ? `<div class="card"><p>${esc(fail.why)}</p>${fail.link ? `<p><a href="${esc(fail.link.href)}" target="_blank" rel="noopener">${esc(fail.link.label)}</a>, then retry.</p>` : ""}${form("/setup/model", `<input type="hidden" name="provider" value="${esc(id)}"><input type="hidden" name="action" value="retry">${swIn}${priv}<button class="b">Retry</button>`, s)}</div>` : "";
    const msg = fail && !fail.retry ? err(fail.why) : "";
    if (fail?.retry) return modelDoc(`${blurb}${retry}${back}`, s);
    if (x.signedIn() && m.confirms(x) && !again) {
      const { picks, models } = await m.suggest(id);
      const list = `<datalist id="models">${models.slice(0, 1000).map((n) => `<option value="${esc(n)}">`).join("")}</datalist>`;
      const swaps = m.switching(id) ? await m.swaps(id) : [];
      const note = m.switching(id) ? `<div class="priv"><p>Switching to <b>${esc(x.label)}</b>. New work waits while running work finishes; then everything runs on it. Files, task and chat history and schedules stay; each agent's conversation starts fresh from its task.</p>${swaps.length ? `<p>Saved review recipes ${esc(x.label)} can't run are replaced by its default; nothing is deleted, and switching back restores them:</p><ul>${swaps.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}</div>` : "";
      const cap = m.billing(id) === "plan" ? `<p class="muted">Your plan pays for this. AidenHQ keeps an estimate of the usage and stops at its own spend limit${m.dayCap() ? ` ($${m.dayCap()}/day, change it in Settings)` : ""}.</p>` : "";
      return modelDoc(`${blurb}${msg}<div class="card"><h2>Models</h2><p class="muted">The suggestion is already filled in; change it to any model your account lists.</p>${form("/setup/model", `<input type="hidden" name="provider" value="${esc(id)}"><input type="hidden" name="action" value="complete">${swIn}
<label>Agents and chat<input name="default" list="models" maxlength="200" value="${esc(picks.default.model)}"></label>
<label>Reviews and grading<input name="checker" list="models" maxlength="200" value="${esc(picks.checker.model)}"></label>${list}
<p class="muted">The advisor, for the hardest questions: <b>${esc(picks.advisor.model)}</b>.</p>${note}${priv}${cap}<button class="b">${m.switching(id) ? `Switch to ${esc(x.label)}` : "Finish"}</button>`, s)}</div><p class="muted links"><a href="/setup/model?provider=${encodeURIComponent(id)}&again=1${swQ}">Sign in again</a>${m.signins(all).length > 1 ? `<a href="/setup/model${all ? "?switch=1" : ""}">Choose another way in</a>` : ""}</p>`, s);
    }
    // A GET only renders: a sign-in starts on the owner's POST (a link or an image can't start one).
    if (!via) return modelDoc(`${blurb}${msg}${x.signedIn() ? `<p class="muted">Already signed in to ${esc(x.label)}; signing in again replaces it. <a href="${esc(welcome())}">Continue</a></p>` : ""}<div class="pick"><div class="card"><h2>Connect your account</h2>${form("/setup/model", `<input type="hidden" name="provider" value="${esc(id)}"><input type="hidden" name="action" value="begin">${swIn}<button class="b">Connect ${esc(x.label)}</button>`, s)}</div></div>${back}`, s);
    const way = PASTE[via.paste ?? ""];
    // A pasted code's sign-in opens in a new tab so this page keeps its code field; a key's flow returns here, so it stays.
    // Any sign-in that ends in a paste (a code, or the address the browser lands on) opens in a new tab, so this page and its
    // paste field stay; a key's flow redirects back here itself.
    const blank = via.paste === "code" || via.paste === "address" ? ` target="_blank" rel="noopener"` : "";
    const connect = via.url ? `<div class="card"><h2>Connect your account</h2><p class="muted">${via.paste === "key" ? `Sign in to ${esc(x.label)} (or make an account) and approve; you come straight back here.` : `Open the sign-in page, sign in, then come back here.`}</p><a class="b" href="${esc(via.url)}"${blank}>Connect ${esc(x.label)}</a></div>` : "";
    const cap = m.billing(id) === "metered" && m.dayCap() ? `<p class="muted">The key's own limit applies; AidenHQ also stops at $${m.dayCap()}/day (change it in Settings).</p>` : "";
    const paste = way ? `<div class="card"><h2>${esc(way.h)}</h2><p class="muted">${esc(way.help)}</p>${form("/setup/model", `<input type="hidden" name="provider" value="${esc(id)}"><input type="hidden" name="action" value="finish">${swIn}<label>${esc(way.label)}<input name="paste" type="${way.type}" autocomplete="off" maxlength="2000" required></label>${priv}<button class="b">Save</button>`, s)}${cap}</div>` : "";
    const has = x.signedIn() ? `<p class="muted">Already signed in to ${esc(x.label)}; signing in again replaces it. <a href="${esc(welcome())}">Continue</a></p>` : "";
    return modelDoc(`${blurb}${msg}${has}<div class="pick">${connect}${paste}</div>${back}`, s);
  };
  /** The model step's page for a request: the chosen provider's, the cards, or (one provider) its page straight away. */
  const modelPage = async (req: IncomingMessage, s: AdminSession, id: string | null, fail?: Extract<SigninResult, { ok: false }>, again = false, all = false) => {
    const m = d.model!, list = m.signins(all);
    const only = id && list.some((x) => x.id === id) ? id : list.length === 1 ? list[0]!.id : null;
    return only ? modelProvider(req, s, only, fail, again, all) : modelHome(s, fail ? err(fail.why) : "", all);
  };
  /** The switch in progress: this page refreshes until it is done (the kernel then restarts: the page waits through it). */
  const switchPage = (s: AdminSession, target: string) => {
    // A kernel that restarted after the commit starts with no switch in memory: the persisted provider says it went through.
    const live = d.model!.switchStatus(), st = live.state === "idle" && target && d.model!.current() === target ? { state: "done" as const, to: target } : live, x = st.to ? d.model!.signin(st.to) : undefined;
    const head = `<meta http-equiv="refresh" content="${st.state === "done" ? 6 : 3}">`;
    const body = st.state === "failed" || st.state === "idle"
      ? `${err((st.blocked ?? ["The switch isn't running."]).join(" "))}<p><a class="b" href="/setup/model?switch=1">Back</a></p>`
      : st.state === "done" ? `<p>Switched to <b>${esc(x?.label ?? st.to ?? "")}</b>. The kernel is restarting; this page continues on its own.</p><p class="muted"><a href="${esc(welcome())}">Continue</a></p>`
      : `<p>Switching to <b>${esc(x?.label ?? st.to ?? "")}</b>. New work waits while running work finishes; this can take a few minutes.</p>`;
    return modelDoc(`${head}${body}`, s);
  };
  async function admin(req: IncomingMessage): Promise<AdminSession> {
    const s = await d.accounts.sessionOf(req);
    if (!s?.ready) throw new Refusal(s ? 403 : 401, s ? "this account can't decide here: an admin with an authenticator" : "sign in");
    return s;
  }
  function checkCsrf(s: AdminSession, f: URLSearchParams) {
    const a = Buffer.from(f.get("csrf") ?? ""), b = Buffer.from(csrf(s));
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Refusal(403, "this form is stale or came from another page: reload and try again");
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(String(req.url ?? "/"), "http://x");
    } catch {
      return void res.writeHead(400, { "content-type": "text/plain" }).end("bad request");
    }
    const host = String(req.headers.host ?? "").toLowerCase();
    try {
      if (url.pathname === "/healthz") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      if (!d.hosts().includes(host)) throw new Refusal(421, "unknown host");
      // A page a browser opens at 127.0.0.1 moves to localhost (the sign-in's own origin); the cookie hop across the two dead-ends
      // otherwise. Only a browser navigation moves: health checks and probes on 127.0.0.1 get their answer.
      const local = host.replace(/^127\.0\.0\.1/, "localhost");
      if ((req.method === "GET" || req.method === "HEAD") && req.headers["sec-fetch-mode"] === "navigate" && local !== host && d.hosts().includes(local)) return void res.writeHead(308, { location: `http://${local}${req.url ?? "/"}`, "cache-control": "no-store" }).end();
      const hit = compiled.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!hit) throw new Refusal(404, "not found");
      const id = hit.re.exec(url.pathname)![1] ?? "";
      if (OAUTH_CLIENT.has(hit.path) || hit.path === "/.well-known/oauth-authorization-server") return await d.accounts.oauth(req, res, hit.path, url.search);
      if (req.method === "POST" && !d.origins().includes(String(req.headers.origin ?? ""))) {
        const accepted = d.origins();
        const header = req.headers.origin;
        const came = header === undefined || header === "" ? "no Origin" : `the Origin ${header.length > 200 ? `${header.slice(0, 200)} (cut)` : header}`;
        throw new Refusal(403, `this form came from ${came}, which this listener doesn't accept; it accepts ${accepted.join(", ") || "no origins"}`);
      }
      const next = url.searchParams.get("next") ?? "";
      switch (`${hit.method} ${hit.path}`) {
        case "GET /oauth2/authorize": {
          const s = await d.accounts.sessionOf(req);
          const here = url.pathname + url.search;
          if (!s) {
            // An MCP client opened this from another site, so the SameSite=Strict cookie wasn't sent: one same-site hop brings it.
            if (req.headers["sec-fetch-site"] === "cross-site") return send(res, 200, doc("Connecting", `<p><a href="${esc(here)}">Continue</a></p>`, null, `<meta http-equiv="refresh" content="0;url=${esc(here)}">`));
            return redirect(res, `/auth/sign-in?next=${encodeURIComponent(here)}`);
          }
          if (!s.ready) throw new Refusal(403, "only an admin with an authenticator connects an MCP client");
          return await d.accounts.oauth(req, res, "/oauth2/authorize", url.search);
        }
        case "GET /setup": case "POST /setup": {
          const fr = d.firstRun;
          const f = req.method === "POST" ? await body(req) : url.searchParams;
          const token = f.get("token") ?? "";
          if (!fr || !/^[\w-]{43}$/.test(token) || !d.accounts.setupOpen(token)) {
            // A second submit of the form (a double-click), a refresh or the back button: once the account another request is
            // making exists, the owner carries on where setup is (/auth/enrol: sign-in, the authenticator or past it).
            await d.accounts.claimSettled();
            if (d.accounts.hasAdmin()) {
              log("setup link used again after the account exists", { method: req.method });
              return redirect(res, "/auth/enrol");
            }
            throw new Refusal(410, "This setup link has expired. For a new one, run this on the server as the service user, in the AidenHQ checkout (~/aidenhq by default): sudo OWNER_EMAIL=<your email> ops/setup.sh --unattended --link");
          }
          if (req.method === "GET") return send(res, 200, setupPage(token, fr));
          const email = (f.get("email") ?? "").trim(), name = (f.get("name") ?? "").trim(), password = f.get("password") ?? "";
          const bad =
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200 ? "Enter an email address."
            : name.length > 100 || /[\p{Cc}\p{Cf}]/u.test(name) ? "The name has characters it can't take."
            : password.length < 12 || password.length > 128 ? "The password needs 12 to 128 characters." : "";
          if (bad) return send(res, 400, setupPage(token, fr, err(bad), { email, name }));
          const account = await d.accounts.claimSetup(token, { email, name, password }).catch((e: Error & { status?: number }) => { throw new Refusal(e.status ?? 500, e.message); });
          log("first-run account made", { account: account.id });
          const r = await step(req, "/sign-in/email", { email, password });
          return redirect(res, r.ok ? "/auth/enrol" : "/auth/sign-in", r.cookies);
        }
        case "GET /auth/sign-in": return send(res, 200, pages.signIn("", next));
        case "POST /auth/sign-in": {
          const f = await body(req);
          const r = await step(req, "/sign-in/email", { email: f.get("email") ?? "", password: f.get("password") ?? "" });
          if (!r.ok) return send(res, r.status === 429 ? 429 : 401, pages.signIn(err(r.error), next), undefined, r.retryAfter ? { "retry-after": r.retryAfter } : {});
          return redirect(res, r.json.twoFactorRedirect ? `/auth/totp?next=${encodeURIComponent(safeNext(next))}` : "/auth/enrol", r.cookies);
        }
        case "GET /auth/totp": return send(res, 200, pages.totp("", next));
        case "POST /auth/totp": {
          const r = await step(req, "/two-factor/verify-totp", { code: (await body(req)).get("code") ?? "" });
          if (!r.ok) return send(res, r.status === 429 ? 429 : 401, pages.totp(err(r.error), next), undefined, r.retryAfter ? { "retry-after": r.retryAfter } : {});
          return redirect(res, safeNext(next), r.cookies);
        }
        case "GET /auth/set-password": return send(res, 200, pages.setPassword(url.searchParams.get("token") ?? ""));
        case "POST /auth/set-password": {
          const f = await body(req);
          const r = await step(req, "/reset-password", { token: f.get("token") ?? "", newPassword: f.get("password") ?? "" });
          if (!r.ok) return send(res, 400, pages.setPassword(f.get("token") ?? "", err(r.error)));
          return send(res, 200, pages.signIn(`<p class="ok">Password set. Sign in; an authenticator is set up next.</p>`));
        }
        case "GET /auth/enrol": case "POST /auth/enrol": {
          const s = await d.accounts.sessionOf(req);
          if (!s || s.account.role !== "admin") return redirect(res, "/auth/sign-in");
          if (s.ready) return redirect(res, afterEnrol(s));
          const ask = (m = "") => send(res, 200, doc("Set up an authenticator", `<h1>Set up an authenticator</h1><p>Admins sign in with a code from an authenticator app: an app on your phone, like Google Authenticator, that shows a 6-digit code.</p>${m}${form("/auth/enrol", `<label>Your password<input name="password" type="password" autocomplete="current-password" required></label><button class="b">Show the key</button>`, s)}`));
          if (req.method === "GET") return ask();
          const f = await body(req);
          checkCsrf(s, f);
          if (f.get("code")) {
            const r = await step(req, "/two-factor/verify-totp", { code: f.get("code") });
            return r.ok ? redirect(res, afterEnrol(s), r.cookies) : ask(err(r.error));
          }
          const r = await step(req, "/two-factor/enable", { password: f.get("password") ?? "" });
          if (!r.ok) return ask(err(r.error));
          const uri = String(r.json.totpURI ?? "");
          const key = new URL(uri).searchParams.get("secret") ?? "";
          return send(res, 200, doc("Set up an authenticator", `<h1>Add AidenHQ to your authenticator</h1><p>An app on your phone, like Google Authenticator, that shows a 6-digit code. In it, add an account and scan this code.</p><div style="width:220px;max-width:100%">${(await import("uqr")).renderSVG(uri)}</div><p>Can't scan it? Enter this key by hand. Key: <code>${esc(key.replace(/(.{4})/g, "$1 ").trim())}</code> (time-based, 6 digits), or <a href="${esc(uri)}">open it in an authenticator app</a> on this device.</p>${form("/auth/enrol", `<label>The code it shows<input name="code" inputmode="numeric" pattern="[0-9]{6}" required></label><button class="b">Finish</button>`, s)}`), undefined, r.cookies.length ? { "set-cookie": r.cookies } : {});
        }
        case "POST /auth/sign-out": {
          const r = await step(req, "/sign-out", {});
          return redirect(res, "/auth/sign-in", r.cookies);
        }
        case "GET /setup/callback/:state": {
          // A vendor's callback (header): no session; the state's pending entry, single-use and fresh; a denial carries no code.
          if (!d.model || !d.firstRun) throw new Refusal(404, "not found");
          // No entry (a reload, an old or made-up state): no outcome, so this unauthenticated page says nothing of the vault.
          const took = await d.model.callback(id, url.searchParams);
          const to = `/setup/model${took ? `?connect=${encodeURIComponent(id)}` : ""}`;
          return send(res, 200, doc("Connecting", `<p>Back from the sign-in. <a href="${to}">Continue</a></p>`, null, `<meta http-equiv="refresh" content="0;url=${to}">`));
        }
        case "GET /setup/github-app/:state": {
          // GitHub's return from the App manifest flow is a cross-site navigation, so no session cookie: it only keeps GitHub's
          // code on the pending entry the owner's page made (single-use, 10 minutes) and moves on same-site, where the owner's
          // session comes back and must be the one that started it (/setup/github-app?finish=).
          if (!d.githubApp) throw new Refusal(404, "not found");
          const p = appPending.get(id), code = url.searchParams.get("code") ?? "";
          if (p && !p.code && code && url.searchParams.get("state") === id && Date.now() - p.at <= 600_000) p.code = code;
          else appPending.delete(id);
          const to = `/setup/github-app?finish=${encodeURIComponent(id)}`;
          return send(res, 200, doc("GitHub App", `<p>Back from GitHub. <a href="${to}">Continue</a></p>`, null, `<meta http-equiv="refresh" content="0;url=${to}">`));
        }
      }
      // Everything below: a ready admin.
      const s = await admin(req);
      const f = req.method === "POST" ? await body(req) : new URLSearchParams();
      if (req.method === "POST") checkCsrf(s, f);
      const by = `account:${s.account.id}`;
      switch (`${hit.method} ${hit.path}`) {
        case "GET /auth/handoff": {
          const to = url.searchParams.get("to") ?? "", state = url.searchParams.get("state") ?? "";
          const module = Object.hasOwn(d.uiOrigins?.() ?? {}, to) ? d.uiOrigins!()[to]! : undefined;
          // An app door (docs/design/app-doors.md): the gate's own handoff on that app host, which sets its host-only cookie.
          if (!module && d.accounts.mintDoorCode) {
            const code = d.accounts.mintDoorCode(s, to, state);
            const next = url.searchParams.get("next") ?? "/";
            log("session handed to an app door", { origin: to, by });
            return redirect(res, `${to}/.auth/handoff?${new URLSearchParams({ code, state, next: next.length <= 2000 ? next : "/" })}`);
          }
          if (!module) throw new Refusal(400, "that address isn't an installed module's");
          const code = d.accounts.mintUiCode(s, module, to, state);
          log("session handed to a module", { module, origin: to, by });
          return redirect(res, `${to}/auth/handoff?${new URLSearchParams({ code, state })}`);
        }
        case "GET /setup/github-app": case "POST /setup/github-app": {
          // AidenHQ's GitHub App: the owner's alone (not another admin's); replacing one only when the owner says so.
          const gh = d.githubApp;
          if (!gh) throw new Refusal(404, "not found");
          if (!s.account.owner) throw new Refusal(403, "only the owner sets up AidenHQ's GitHub App");
          const page = (body: string, status = 200, extra: Record<string, string> = {}) => send(res, status, doc("GitHub App", body, s), undefined, extra);
          const ask = (m = "", org = "") => page(`<h1>AidenHQ's GitHub App</h1><p>Your agents can act on GitHub as AidenHQ's own App: wherever it is installed and its installation has accepted the permission a write needs, that write (a push, a pull request, a merge, a comment, a review) goes as the App, so it doesn't spend your GitHub rate limit or carry your name. Everywhere else they act as you, as now. It is optional. Creating repositories and registering CI runners always stay yours.</p>${m}${form("/setup/github-app", `<label>Who owns the App: an organization you own, or leave it empty for your own account<input name="org" maxlength="39" value="${esc(org)}" placeholder="your account"></label>${gh.ready() ? `<p class="muted">An App is already set up. A new one replaces its key here: the old App stops posting.</p><label><input type="checkbox" name="replace" value="1" required style="width:auto"> Replace the App</label>` : ""}<button class="b">Continue</button>`, s)}${gh.ready() ? `<h2>Stop using it</h2>${form("/setup/github-app", `<input type="hidden" name="remove" value="1"><p class="muted">Your agents act as you everywhere again. Uninstall or delete the App on GitHub yourself.</p><button class="b r">Remove the App</button>`, s)}` : ""}`, m ? 400 : 200);
          const finish = url.searchParams.get("finish");
          if (req.method === "GET" && finish) {
            const p = appPending.get(finish);
            appPending.delete(finish);
            if (!p?.code || p.account !== s.account.id || Date.now() - p.at > 600_000) return ask(err("That GitHub App link expired, was already used or was started by someone else. Start again."));
            if (p.gen !== appGen) return ask(err("The App was saved or removed since this was started (another tab?). Start again."));
            try {
              const app = await gh.convert(p.code);
              if (p.gen !== appGen) return ask(err("The App was saved or removed while GitHub made this one. Start again."));
              gh.save(app);
              appGen++;
              log("github app created", { app: app.id, slug: app.slug, owner: app.owner, by });
              const install = `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new`;
              return page(`<h1>GitHub App created</h1><p>The App <code>${esc(app.slug)}</code> is in your vault. Last step: <a class="b" href="${esc(install)}">Install it</a> on each organization (or only the repositories) your agents work in.</p><p class="muted">From the next write, your agents act as the App on the repositories it is installed on; elsewhere as you. The GitHub card on the board lists each installation, and any that hasn't accepted the App's permissions yet.</p>`);
            } catch (e) {
              log("github app not created", { err: (e as Error).message.slice(0, 200) });
              return ask(err(`Not created: ${(e as Error).message}`));
            }
          }
          if (req.method === "GET") return ask();
          if (f.get("remove") === "1") {
            gh.remove();
            appGen++;
            log("github app removed", { by });
            return page(`<h1>GitHub App removed</h1><p>Your agents act as you everywhere from the next write. Uninstall or delete the App on GitHub when you like.</p>`);
          }
          const org = (f.get("org") ?? "").trim();
          if (org && !ORG.test(org)) return ask(err("That isn't a GitHub organization name."), org);
          if (gh.ready() && f.get("replace") !== "1") return ask(err("An App is already set up: tick Replace the App to make a new one."), org);
          const origin = d.origins().find((o) => new URL(o).host === host || new URL(o).hostname === host);
          if (!origin) throw new Refusal(400, "this page's address isn't one of the kernel's");
          for (const [k, v] of appPending) if (Date.now() - v.at > 600_000) appPending.delete(k);
          const state = randomBytes(16).toString("base64url");
          appPending.set(state, { org, account: s.account.id, at: Date.now(), gen: appGen });
          const m = manifest(gh.name(), `${origin}/setup/github-app/${state}`);
          const action = org ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${state}` : `https://github.com/settings/apps/new?state=${state}`;
          return page(`<h1>Create AidenHQ's GitHub App</h1><p>GitHub shows the App and its permissions, the writes your agents make: contents and workflows (pushes, signed commits, merges, releases), pull requests, issues (comments, labels), commit statuses, actions (re-runs) and organization projects, and checks to read. It never asks for administration or self-hosted runners. An installation made before a permission was asked keeps its old set until its owner accepts the new one on GitHub; until then the writes that need it act as you there. Approve it there; you come straight back here and its key goes into your vault.</p><form method="post" action="${esc(action)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(m))}"><button class="b">Create on GitHub</button></form>`, 200, {
            // This one form posts the manifest to GitHub.
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'",
          });
        }
        case "GET /setup/model": case "POST /setup/model": {
          if (!d.model || !d.firstRun) throw new Refusal(404, "not found");
          if (!s.account.owner) throw new Refusal(403, "only the owner picks the model");
          const m = d.model;
          if (req.method === "GET") {
            // `connect`: the state a vendor's callback came back with (only which message shows; the vault says what's true).
            if (url.searchParams.get("switching") === "1") return send(res, 200, switchPage(s, url.searchParams.get("to") ?? ""));
            const n = m.notice(url.searchParams.get("connect") ?? "");
            if (n?.outcome.ok && m.ready() && !m.switching(n.id)) return redirect(res, welcome());
            const fail = n && !n.outcome.ok ? n.outcome : undefined;
            return send(res, fail && !fail.retry ? 400 : 200, await modelPage(req, s, n?.id ?? url.searchParams.get("provider"), fail, url.searchParams.get("again") === "1", url.searchParams.get("switch") === "1" || Boolean(n && m.switching(n.id))));
          }
          const action = f.get("action"), id = f.get("provider") ?? "", all = f.get("switch") === "1";
          if (!m.signin(id)) throw new Refusal(400, "choose a provider");
          if (action === "begin") {
            const host = String(req.headers.host ?? "").toLowerCase();
            const origin = d.origins().find((o) => new URL(o).host === host || new URL(o).hostname === host) ?? "";
            return send(res, 200, await modelProvider(req, s, id, undefined, true, all, await m.begin(id, s.account.id, origin)));
          }
          if (action === "finish" || action === "retry") {
            const r = await m.finish(id, s.account.id, action === "retry" ? "" : (f.get("paste") ?? "").trim(), f.get("ack") === "1");
            if (!r.ok) return send(res, r.retry ? 200 : 400, await modelPage(req, s, id, r, false, all));
            return redirect(res, r.done ? welcome() : `/setup/model?provider=${encodeURIComponent(id)}${all ? "&switch=1" : ""}`);
          }
          if (action !== "complete") throw new Refusal(400, "begin, finish, retry or complete");
          const r = await m.complete(id, { default: (f.get("default") ?? "").trim(), checker: (f.get("checker") ?? "").trim() }, f.get("ack") === "1");
          return r.ok ? redirect(res, r.switching ? `/setup/model?switching=1&to=${encodeURIComponent(id)}` : welcome()) : send(res, 400, await modelPage(req, s, id, r, false, all));
        }
        case "GET /recovery-key": {
          if (!s.account.owner) throw new Refusal(403, "only the owner sees the recovery key");
          const rk = d.firstRun?.recoveryKey();
          if (!rk) return send(res, 200, doc("Recovery key", `<h1>Vault recovery key</h1><p>No recovery key is waiting.</p>`, s));
          const file = `AidenHQ vault recovery key\n${rk}\n`;
          return send(res, 200, doc("Recovery key", `<h1>Vault recovery key</h1><p>Shown once. Without it, a vault whose sealed password is lost can't be opened. Store it somewhere safe, such as a password manager.</p><pre style="user-select:all">${esc(rk.replace(/(.{8})/g, "$1 ").trim())}</pre><p><a href="data:text/plain;charset=utf-8,${encodeURIComponent(file)}" download="aidenhq-recovery-key.txt">Download as a file</a> <span class="muted">(or click the key to select it, then copy)</span></p>${form("/recovery-key", `<label><input type="radio" name="choice" value="saved" required style="width:auto"> I saved it somewhere safe</label><label><input type="radio" name="choice" value="decline" style="width:auto"> I don't want a recovery key</label><button class="b">Continue</button>`, s)}`, s));
        }
        case "POST /recovery-key": {
          if (!s.account.owner) throw new Refusal(403, "only the owner sees the recovery key");
          const choice = f.get("choice");
          if (choice !== "saved" && choice !== "decline") throw new Refusal(400, "choose saved or decline");
          d.firstRun?.forgetRecoveryKey();
          log("recovery key shown once", { choice, by });
          return redirect(res, welcome());
        }
        case "GET /auth/password": return send(res, 200, doc("Change password", `<h1>Change password</h1>${form("/auth/password", `<label>Current password<input name="current" type="password" autocomplete="current-password" required></label><label>New password (12 characters or more)<input name="password" type="password" minlength="12" autocomplete="new-password" required></label><button class="b">Change</button>`, s)}`, s));
        case "POST /auth/password": {
          const r = await step(req, "/change-password", { currentPassword: f.get("current") ?? "", newPassword: f.get("password") ?? "", revokeOtherSessions: true });
          return send(res, r.ok ? 200 : 400, doc("Change password", r.ok ? `<p class="ok">Password changed; your other sessions ended.</p>` : err(r.error), s), undefined, r.cookies.length ? { "set-cookie": r.cookies } : {});
        }
        // The board is the one approvals UI (its Approvals page and #/approvals/<id>, deciding through /v1/owner/decide): an
        // old link or bookmark to this listener's approvals goes there.
        case "GET /": case "GET /approvals": return redirect(res, `${d.boardUrl?.() ?? ""}/#/`);
        case "GET /approvals/:id": return redirect(res, `${d.boardUrl?.() ?? ""}/#/approvals/${id}`);
        // The board frames this page, so a framed one is left plain and follows the board; opened on its own it carries the switch.
        case "GET /owner/message": return send(res, 200, doc("Message", form("/owner/message", `<label>Task (optional, e.g. WOR-12)<input name="task" maxlength="100" value="${esc(url.searchParams.get("task") ?? "")}"></label><label>Message<textarea name="text" rows="4" maxlength="8000" required></textarea></label><button class="b">Send</button>`, s)), d.frameOrigins(), {}, framed(req));
        case "POST /owner/message": {
          const r = await d.ownerMessage({ text: f.get("text") ?? "", task: f.get("task") || undefined });
          log("owner message from the web frame", { task: r.task.identifier, by });
          return send(res, 200, doc("Sent", `<p class="ok">Sent to ${esc(r.task.identifier)}.</p><a href="/owner/message">Another</a>`), d.frameOrigins(), {}, framed(req));
        }
        case "GET /owner/confirm": case "POST /owner/confirm": {
          const p = req.method === "POST" ? f : url.searchParams;
          const task = String(p.get("task") ?? "").slice(0, 100), to = String(p.get("to") ?? "");
          if (p.get("action") !== "status" || !/^[A-Za-z0-9-]{1,100}$/.test(task) || !STATUSES.includes(to)) throw new Refusal(400, "action=status, task and to (a task status)");
          if (req.method === "GET") return send(res, 200, doc("Confirm", `<p>Set <b>${esc(task)}</b> to <b>${esc(to)}</b>?</p>${form("/owner/confirm", `<input type="hidden" name="action" value="status"><input type="hidden" name="task" value="${esc(task)}"><input type="hidden" name="to" value="${esc(to)}"><button class="b">Confirm</button>`, s)}`, s));
          const r = await d.owner("PATCH", `/api/issues/${encodeURIComponent(task)}`, { status: to });
          if (r.status >= 300) throw new Refusal(r.status === 404 ? 404 : 502, `the control plane answered ${r.status}`);
          log("owner status change", { task, to, by });
          return send(res, 200, doc("Done", `<p class="ok">${esc(task)} is ${esc(to)}.</p>`, s));
        }
        case "GET /oauth/consent": {
          // Better Auth's signed authorize query: its own consent endpoint checks the signature, the client and the session.
          const redirectUri = url.searchParams.get("redirect_uri") ?? "";
          // Where it goes back: an http(s) client's origin; a native client's custom scheme (cursor://…) has no origin (it is
          // "null"), so its form-action source is the scheme itself and the page names its scheme and host.
          let to = "", shown = "";
          try {
            const u = new URL(redirectUri);
            const web = u.protocol === "http:" || u.protocol === "https:";
            to = web ? u.origin : u.protocol;
            shown = web ? u.origin : `${u.protocol}//${u.host}`;
          } catch { throw new Refusal(400, "this sign-in link is incomplete: start again from your MCP client"); }
          const query = url.search.slice(1);
          const choose = (accept: boolean, label: string, cls: string) => form("/oauth/consent", `<input type="hidden" name="oauth_query" value="${esc(query)}"><input type="hidden" name="accept" value="${accept}"><button class="b ${cls}">${label}</button>`, s);
          const name = d.accounts.mcpClientName(url.searchParams.get("client_id") ?? "");
          return send(res, 200, doc("Connect", `<h1>Connect ${esc(name)}</h1><p><b>${esc(name)}</b> wants to manage AidenHQ as you: read everything you can, and act as you, approvals included.</p><p class="muted">It goes back to ${esc(shown)}. Revoke it any time on the board's account page.</p><div style="display:flex;gap:8px">${choose(true, "Allow", "")}${choose(false, "Cancel", "r")}</div>`, s), undefined, {
            // Allow and Cancel redirect to the client's own address: browsers hold the whole redirect chain to form-action.
            "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${to}; base-uri 'none'; frame-ancestors 'none'`,
          });
        }
        case "POST /oauth/consent": {
          const r = await step(req, "/oauth2/consent", { accept: f.get("accept") === "true", oauth_query: f.get("oauth_query") ?? "" });
          if (!r.ok || typeof r.json.url !== "string") throw new Refusal(r.status >= 500 ? 502 : 400, `not connected: ${r.error || "start again from your MCP client"}`);
          log("MCP client consent", { accept: f.get("accept") === "true", client: new URLSearchParams(f.get("oauth_query") ?? "").get("client_id"), by });
          return redirect(res, r.json.url);
        }
        case "GET /updates": {
          if (!d.updates) throw new Refusal(404, "not found");
          return send(res, 200, doc("Updates", updatesPage(d.updates.view(), (inner) => form("/updates", inner, s)), s));
        }
        case "POST /updates": {
          if (!d.updates) throw new Refusal(404, "not found");
          const reapply = f.get("reapply") === "1", release = String(f.get("release") ?? "");
          let said: string;
          try {
            if (reapply) {
              said = await d.updates.requestPin(by);
              log("update re-apply", { by });
            } else {
              if (!/^\d{4}\.\d{1,2}(\.\d+){0,2}$/.test(release)) throw new Refusal(400, "which release?");
              said = d.updates.requestNow(release, by);
              log("update now", { release, by });
            }
          } catch (e) { throw new Refusal(409, (e as Error).message); }
          return send(res, 200, doc("Updating", `<p class="ok">${esc(said)}</p><a href="/updates">Back to updates</a>`, s));
        }
      }
      throw new Refusal(404, "not found");
    } catch (e) {
      const status = (e as Refusal).status ?? 500;
      if (status >= 500) log("admin error", { path: url.pathname, err: String((e as Error).message).slice(0, 300) });
      if (res.headersSent) return void res.destroy();
      if (status === 401 && req.method === "GET") return redirect(res, `/auth/sign-in?next=${encodeURIComponent(url.pathname + url.search)}`);
      send(res, status, doc("Refused", err(status >= 500 ? "something went wrong; try again" : (e as Error).message)));
    }
  };
}
