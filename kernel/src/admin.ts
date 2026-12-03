// K4 kernel pages on the admin listener (127.0.0.1:3120; spec §2.3, §2.5; lean 3a): sign-in, the approval list and card
// pages' old addresses (they redirect to the board, the one approvals UI), the owner's confirmation page and the owner message
// frame. Server-rendered in one shell (admin-shell.ts); its only scripts are the shell's two, allowed by hash.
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
//   account, signs in with the password just typed and shows the authenticator's QR (enabled with that same password); the
//   verified code ends on the board's Home. Sign-in and set-password do the same for an admin without an authenticator.
// - /setup/model, reached from Home's Get started and Settings: one card per provider module's sign-in (modules/*/src/signin.ts;
//   model-step.ts holds the logic); the card's button starts it: a key or a code pasted back, a callback, or a device code.
//   A sign-in that works and answers a probe finishes the step with the saved or suggested picks. A vendor's return is a
//   cross-site navigation, so the SameSite=Strict session cookie isn't sent: the callback /setup/callback/<state> needs no
//   session. The random state in its path names a pending entry the owner's model page made (verifier, account), spent on first
//   use and gone after 10 minutes. It answers with a page that moves on to /setup/model itself (a same-site navigation, so the
//   cookie comes back) with the outcome.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Signin, SigninResult } from "./gateway/providers.ts";
import type { DeviceAttempt, ModelStep } from "./model-step.ts";
import { SCRIPT_SRC, esc, hd, icon, shell, type ShellOpts } from "./admin-shell.ts";
import type { AdminSession, Step } from "./accounts.ts";
import { ORG, manifest, type MadeApp } from "./github-app.ts";
import type { Api } from "./channels.ts";
import { NIGHT, hourWords } from "./clock.ts";
import type { State as UpdateState } from "./updates.ts";
import { OidcRefusal, type Oidc } from "./oidc.ts";

type Deps = {
  accounts: {
    sessionOf: (req: IncomingMessage) => Promise<AdminSession | null>; step: (req: IncomingMessage, sub: string, body: Record<string, unknown>) => Promise<Step>; secret: string;
    mintUiCode: (who: AdminSession, module: string, origin: string, state: string) => string;
    mintDoorCode?: (who: AdminSession, origin: string, state: string) => string;
    hasAdmin: () => boolean; claimSettled: () => Promise<void>; setupOpen: (token: string) => boolean; claimSetup: (token: string, input: { email: string; name: string; password: string }) => Promise<{ id: string }>;
    linkEmail: (token: string) => Promise<string | undefined>;
    oauth: (req: IncomingMessage, res: ServerResponse, sub: string, search?: string) => Promise<void>; mcpClientName: (clientId: string) => string;
  };
  /** `login: oidc` (oidc.ts): the provider signs the owner in; the password, authenticator and first-run routes answer 404. */
  oidc?: () => Oidc | undefined;
  /** First-run setup's vault side: the owner email settings fix and secret writes. */
  firstRun?: { ownerEmail: () => string | undefined; fields: () => SetupField[]; has: (secret: string) => boolean; save: (secret: string, value: string) => void };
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
  /** The board's front door: sign-in and the model step send the owner on to it. */
  boardUrl?: () => string | undefined;
  /** Code review's optional GitHub App (github-app.ts), while the github module is on: made from the manifest flow, saved by the kernel alone. */
  githubApp?: { name: () => string; ready: () => boolean; convert: (code: string) => Promise<MadeApp>; save: (app: MadeApp) => void; remove: () => void };
  /** Release updates (updates.ts): what the updater recorded, and Update now (an admin's tap) for the release it shows. */
  updates?: { view: () => UpdateState; requestNow: (release: string, by: string) => string; requestPin: (by: string) => Promise<string> };
  log?: (msg: string, f?: Record<string, unknown>) => void;
  /** Hosted readiness for GET /readyz (kube/apply.ts); none: up is ready. */
  ready?: () => boolean;
};

/** What the listener serves: the router dispatches from this table and scripts/lean/contract-lock.ts reads it. */
export const ROUTES = [
  { method: "GET", path: "/healthz", auth: "none" },
  { method: "GET", path: "/readyz", auth: "none" },
  { method: "GET", path: "/setup", auth: "setup-token" },
  { method: "POST", path: "/setup", auth: "origin+setup-token" },
  { method: "GET", path: "/auth/sign-in", auth: "none" },
  { method: "POST", path: "/auth/sign-in", auth: "origin" },
  { method: "GET", path: "/auth/oidc/start", auth: "none" },
  { method: "GET", path: "/auth/oidc/callback", auth: "oidc-state" },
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
/** What `login: oidc` turns off: every way in that needs a password, an authenticator or the first-run token. */
const PASSWORD_ROUTES = new Set(["/setup", "/auth/totp", "/auth/set-password", "/auth/enrol", "/auth/password"]);
/** OAuth's client endpoints: called by MCP clients, not posted from a page here. */
const OAUTH_CLIENT = new Set(["/oauth2/token", "/oauth2/register", "/oauth2/revoke"]);
const compiled = ROUTES.map((r) => ({ ...r, re: new RegExp(`^${r.path.replace(":id", "(k-[0-9a-f]{16})").replace(":state", "([\\w-]{22})")}$`) }));
const STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"];

/** A secret a module asks for on /setup (its provided secret's `setup:`, compiled into config/kernel/modules.json `setup`). */
export type SetupField = {
  module: string; secret: string; label: string; pattern: string; help?: string; required?: boolean;
  /** A per-company address, not a credential (module.yaml `setup.address`): setup_addresses may show the saved one again. */
  address?: boolean;
  /** For a JSON-map secret a module page declares (board.pages secret_maps): each field's kind and own cap (300 when it declares none). */
  fields?: { name: string; kind: string; maxLength?: number }[];
};
class Refusal extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
/** Whether the request is a frame's navigation (the board embeds /owner/message): that page is shown without the rail. */
const framed = (req: IncomingMessage) => req.headers["sec-fetch-dest"] === "iframe";
const ENROL_MS = 600_000;
const when = (t?: string | null) => (t ? new Date(t).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "never");
const short = (sha: string) => esc(sha.slice(0, 12));

/** The /updates page: the running release by name, the available one with what changed, the last install, and Update now; commit hashes only in the details. */
function updatesPage(u: UpdateState, form: (inner: string) => string): string {
  if (!u.current) return `${hd("Updates", "This server doesn't follow a release, so it never updates itself: its product is pinned by hand (docs/setup.md, Upgrading the product).")}`;
  const a = u.available, pin = u.current;
  // What the pin actually runs: its kernel fork when it names one, so an applied fork is not reported as the pin unapplied.
  const eff = pin.kernel ?? pin.product;
  const running = u.running ?? { name: pin.name, product: eff, generation: null };
  const run = running.name ? esc(running.name) : "an unnamed build";
  const differs = running.product !== eff;
  const auto = u.auto
    ? `Auto-updates are on: a newer release is filed between ${hourWords(NIGHT.from, u.timeFormat)} and ${hourWords(NIGHT.to, u.timeFormat)} (${esc(u.timezone ?? "UTC")}) and installs on the AI reviewer's yes.`
    : "Auto-updates are off: you're told, and Update now files it for your approval.";
  const details = `<details><summary>Technical details</summary><ul class="plain"><li>Running product ${short(running.product)}${running.generation != null ? `, generation ${running.generation}` : ""}</li><li>Pinned release ${esc(pin.name)}: product ${short(pin.product)}${pin.kernel ? `, kernel ${short(pin.kernel)}` : ""}</li><li>Last checked ${esc(when(u.checkedAt))}</li></ul></details>`;
  const head = `${hd("Updates", differs ? `This server runs <b>${run}</b>, not <b>${esc(pin.name)}</b>, the release it follows: a failed install or a rollback left it behind.` : `This server runs <b>${run}</b>.`)}`;
  const reapply = differs
    ? `<section class="card form"><h2>Install ${esc(pin.name)} again</h2><p class="muted">Files ${esc(pin.name)} as an apply again, like any change to this server.</p>${form(`<input type="hidden" name="reapply" value="1"><button class="btn${a ? "" : " primary"}" data-pending="Filing…">Install ${esc(pin.name)} again</button>`)}</section>`
    : "";
  const avail = a
    ? `<section class="card form"><h2>${esc(a.name)} is available</h2>${a.notes.length ? `<ul class="plain">${a.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}${form(`<input type="hidden" name="release" value="${esc(a.name)}"><button class="btn primary" data-pending="Filing…">Update now</button>`)}<p class="muted">Checked against the official release. Update now files it as an apply: the AI reviewer checks it while auto-updates are on, else it waits for your approval; a failed health check puts this server back on ${esc(a.from.name)}. <a href="${esc(a.compare)}" target="_blank" rel="noopener">Every change since ${esc(a.from.name)}</a></p></section>`
    : `<section class="card"><p>${u.error ? `<span class="err">${esc(u.error)}</span>` : "Nothing newer is out."}</p></section>`;
  const last = u.last ? `<p class="foot">Last update: ${esc(u.last.release)}, ${u.last.outcome === "installed" ? "installed" : `failed (${esc(u.last.why ?? "")})`}, ${esc(when(u.last.at))}, by ${esc(u.last.by)}.</p>` : "";
  return `${head}${reapply}${avail}<p class="foot">${auto} Change it in the board's Settings.</p>${last}${details}`;
}

export function createAdmin(d: Deps) {
  const log = d.log ?? (() => {});
  const csrf = (s: AdminSession) => createHmac("sha256", d.accounts.secret).update(`csrf:${s.session.id}`).digest("hex");
  const boardOrigin = () => { const u = d.boardUrl?.(); return u ? ` ${new URL(u).origin}` : ""; };
  function send(res: ServerResponse, status: number, html: string, frame?: string[], extra: Record<string, string | string[]> = {}) {
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // same-origin, not no-referrer: under no-referrer a browser posts these forms with Origin: null, which the check refuses.
      "referrer-policy": "same-origin",
      ...(frame ? {} : { "x-frame-options": "DENY" }),
      // A form that succeeds redirects to the board's welcome, or (sign-in from an app door) through /auth/handoff to that
      // door: browsers apply form-action to the whole redirect chain.
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src ${SCRIPT_SRC}; form-action 'self'${boardOrigin()}${d.doorSource?.() ? ` ${d.doorSource()}` : ""}; base-uri 'none'; frame-ancestors ${frame?.length ? frame.join(" ") : "'none'"}`,
      ...extra,
      // a page's own policy (the GitHub and consent forms) allows the page's scripts too
      ...(typeof extra["content-security-policy"] === "string" ? { "content-security-policy": extra["content-security-policy"].replace("default-src 'none';", `default-src 'none'; script-src ${SCRIPT_SRC};`) } : {}),
    }).end(html);
  }
  const home = () => `${d.boardUrl?.() ?? ""}/#/`;
  /** A page in the shell; a ready admin's links back to the board's Home. */
  const doc = (title: string, body: string, s?: AdminSession | null, o: ShellOpts = {}) => shell(title, body, { ...(s?.ready ? { home: home() } : {}), ...o });
  const redirect = (res: ServerResponse, to: string, cookies: string[] = []) =>
    void res.writeHead(303, { location: to, "cache-control": "no-store", ...(cookies.length ? { "set-cookie": cookies } : {}) }).end();
  const form = (action: string, inner: string, s?: AdminSession | null, cls = "") => `<form method="post" action="${esc(action)}"${cls ? ` class="${cls}"` : ""}>${s ? `<input type="hidden" name="csrf" value="${csrf(s)}">` : ""}${inner}</form>`;
  const safeNext = (n: string | null) => (n && (/^\/(approvals|owner|setup\/model)[\w/?=&.-]*$/.test(n) || /^\/(auth\/handoff|oauth2\/authorize)\?[\w=&.%:~+-]*$/.test(n)) ? n : welcome());

  async function body(req: IncomingMessage): Promise<URLSearchParams> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > 64_000) throw new Refusal(413, "too large"); chunks.push(c); }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  }
  const step = (req: IncomingMessage, sub: string, b: Record<string, unknown>) => d.accounts.step(req, sub, b);
  const err = (m: string) => `<p class="err" role="alert">${esc(m)}</p>`;
  const codeField = `<label class="f"><span class="l">6-digit code</span><input class="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="000000" required autofocus></label>`;

  const pages = {
    signIn: (msg = "", next = "") => doc("Sign in", `${hd("Sign in", "Welcome back.")}${msg}${form(`/auth/sign-in${next ? `?next=${encodeURIComponent(next)}` : ""}`, `<label class="f"><span class="l">Email</span><input name="email" type="email" autocomplete="username" required></label><label class="f"><span class="l">Password</span><input name="password" type="password" autocomplete="current-password" required></label><button class="btn primary block" data-pending="Signing in…">Sign in</button>`, null, "card form")}`),
    totp: (msg = "", next = "") => doc("Enter your code", `${hd("Enter your code", "Open your authenticator app and type the 6-digit code for AidenHQ.")}${msg}${form(`/auth/totp${next ? `?next=${encodeURIComponent(next)}` : ""}`, `${codeField}<button class="btn primary block" data-pending="Checking…">Continue</button>`, null, "card form")}<p class="foot"><a href="/auth/sign-in">Use a different account</a></p>`),
    setPassword: (token: string, msg = "") => doc("Set your password", `${hd("Set your password", "Choose a password for AidenHQ. You're signed in once it is set.")}${msg}${form("/auth/set-password", `<input type="hidden" name="token" value="${esc(token)}"><label class="f"><span class="l">New password</span><input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required><span class="h">At least 12 characters.</span></label><button class="btn primary block" data-pending="Setting it…">Set password</button>`, null, "card form")}`),
    expired: () => doc("Setup link expired", `<section class="card expired"><span class="infomark">${icon.clock}</span><h1>This setup link has expired</h1><p class="lede">Setup links work once and only for a short while, so an old one can't be reused. Nothing is wrong with your install: make a new link from your server.</p>
<ol class="how num"><li><b>Open a terminal</b><span>On your AidenHQ server, in the folder AidenHQ is installed in (~/aidenhq by default), as the service user.</span></li><li><b>Run this command</b><span>Replace &lt;email&gt; with the address you want as owner.</span><code class="cmd" tabindex="0">sudo OWNER_EMAIL=&lt;email&gt; ops/setup.sh --unattended --link</code></li><li><b>Open the new link</b><span>The command prints it. It takes you straight back to setup.</span></li></ol>
<p class="foot">Already finished setup? <a href="/auth/sign-in">Sign in</a></p></section>`, null, { width: "mid" }),
  };
  // Never re-renders the password: only the email and name come back after a refusal.
  const setupPage = (token: string, fr: NonNullable<Deps["firstRun"]>, msg = "", v: { email?: string; name?: string } = {}) => {
    const fixed = fr.ownerEmail();
    return doc("Create your account", `${hd("Create your account", "You will be the owner of this AidenHQ. Setup takes a few minutes.")}${msg}${form("/setup", `<input type="hidden" name="token" value="${esc(token)}">
<label class="f"><span class="l">Email</span><input name="email" type="email" autocomplete="username" maxlength="200" required value="${esc(fixed ?? v.email ?? "")}"${fixed ? ` readonly aria-describedby="email-h"><span class="h" id="email-h">Set when AidenHQ was installed.</span>` : ">"}</label>
<label class="f"><span class="l">Name <em>optional</em></span><input name="name" maxlength="100" autocomplete="name" placeholder="What should your agents call you?" value="${esc(v.name ?? "")}"></label>
<label class="f"><span class="l">Password</span><input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required><span class="h">At least 12 characters.</span></label>
<button class="btn primary block" data-pending="Creating account…">Create account</button>`, null, "card form")}<p class="foot">Next: an authenticator app, then your Home.</p>`, null, { step: 1 });
  };
  // Pending GitHub App manifests, by their state: the account or org it is for and the admin who started it.
  const appPending = new Map<string, { org: string; account: string; at: number; gen: number; code?: string }>();
  // Each save or removal of the App moves this on: a flow started before one (another tab) is refused, never saved over it.
  let appGen = 0;
  // The board's own sign-in handoff (services/board/src/kernel-auth.ts): the owner arrives signed in there, on Home.
  // A sign-in with nowhere else to go (it began at the board, or on this page) ends there too, never on the approvals list.
  const welcome = () => (d.boardUrl?.() ? `${d.boardUrl()}/auth/start` : "/auth/password");

  // --- The authenticator, enabled with the password just typed (setup, sign-in, set-password): no second password prompt. ---
  // The enrolment in progress per account (its otpauth URI), held until it is verified or ENROL_MS passes: a double submit, a
  // refresh or a wrong code shows the same QR, never a new secret the phone doesn't have.
  const enrolling = new Map<string, { at: number; p: Promise<{ ok: true; uri: string; cookies: string[] } | { ok: false; error: string }> }>();
  /** The request as it would arrive carrying these Set-Cookies too (the session a step just opened, for the next step). */
  const withCookies = (req: IncomingMessage, set: string[]): IncomingMessage => {
    const jar = new Map<string, string>();
    const put = (kv: string, gone = false) => { const i = kv.indexOf("="); if (i <= 0) return; const k = kv.slice(0, i).trim(), v = kv.slice(i + 1).trim(); if (gone || !v) jar.delete(k); else jar.set(k, v); };
    for (const c of String(req.headers.cookie ?? "").split(";")) put(c);
    for (const c of set) put(c.split(";")[0]!, /max-age=0/i.test(c));
    const r = Object.create(req) as IncomingMessage;
    Object.defineProperty(r, "headers", { value: { ...req.headers, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
    return r;
  };
  /** The account's enrolment: the one in progress, or a new secret (enabled with `password`); `fresh` when this call made it. */
  async function enrolment(req: IncomingMessage, s: AdminSession, password?: string) {
    const id = s.account.id, cur = enrolling.get(id);
    if (cur && Date.now() - cur.at < ENROL_MS) return { fresh: false, v: await cur.p };
    if (password === undefined) return undefined;
    const p = step(req, "/two-factor/enable", { password }).then((r) => (r.ok ? { ok: true as const, uri: String(r.json.totpURI ?? ""), cookies: r.cookies } : { ok: false as const, error: r.error }));
    enrolling.set(id, { at: Date.now(), p });
    const v = await p;
    if (!v.ok && enrolling.get(id)?.p === p) enrolling.delete(id);
    return { fresh: true, v };
  }
  /** Step 2 of setup: the QR (and its key) beside the code field. `cookies`: the session this page's form belongs to. */
  const qrPage = async (res: ServerResponse, s: AdminSession, uri: string, msg = "", cookies: string[] = []) => {
    const key = new URL(uri).searchParams.get("secret") ?? "";
    return send(res, msg ? 400 : 200, doc("Set up your authenticator", `${hd("Set up your authenticator", "Admins sign in with a 6-digit code from an app on your phone, such as Google Authenticator or 1Password.")}
<div class="card pair"><section class="qrcard"><div class="qr">${(await import("uqr")).renderSVG(uri)}</div><details class="keybox"><summary>Can't scan? Show the key</summary><code class="key" tabindex="0">${esc(key.replace(/(.{4})/g, "$1 ").trim())}</code><span class="h">Time-based, 6 digits. Click the key to select it.</span></details><a class="small" href="${esc(uri)}">Open in an authenticator app on this device</a></section>
${form("/auth/enrol", `<ol class="how"><li>Open your authenticator app and add an account.</li><li>Scan the code, or enter the key.</li><li>Type the 6-digit code it shows.</li></ol>${msg}${codeField}<button class="btn primary block" data-pending="Checking…">Verify and continue</button>`, s, "form side")}</div>`, null, { step: 2, width: "mid" }), undefined, cookies.length ? { "set-cookie": cookies } : {});
  };
  /** An admin without an authenticator whose enrolment isn't in progress (it expired): the password once more shows the QR. */
  const confirmPage = (res: ServerResponse, s: AdminSession, msg = "") => send(res, msg ? 400 : 200, doc("Set up your authenticator", `${hd("Set up your authenticator", "Admins sign in with a 6-digit code from an app on your phone. Confirm your password to show the code to scan.")}${msg}${form("/auth/enrol", `<label class="f"><span class="l">Password</span><input name="password" type="password" autocomplete="current-password" required autofocus></label><button class="btn primary block" data-pending="Checking…">Show the code</button>`, s, "card form")}`, null, { step: 2 }));
  /**
   * Signs in with the password just given and carries on: an enrolled admin to the code challenge (with a safe `next`), an
   * admin without an authenticator straight to its QR (the same password enables it), anyone else to the board.
   * `refused`: what the caller shows when the sign-in itself is refused.
   */
  async function enter(req: IncomingMessage, res: ServerResponse, email: string, password: string, next: string, refused: (r: Step) => void, fresh = false) {
    const r = await step(req, "/sign-in/email", { email, password });
    if (!r.ok) return refused(r);
    if (r.json.twoFactorRedirect) return redirect(res, `/auth/totp?next=${encodeURIComponent(safeNext(next))}`, r.cookies);
    const as = withCookies(req, r.cookies);
    const s = await d.accounts.sessionOf(as);
    if (!s || s.account.role !== "admin" || s.ready) return redirect(res, welcome(), r.cookies);
    // A set-password link (a new account, or a reset that cleared the authenticator) starts the enrolment afresh.
    if (fresh) enrolling.delete(s.account.id);
    const e = (await enrolment(as, s, password))!;
    if (!e.v.ok) return redirect(res, "/auth/enrol", r.cookies);
    return qrPage(res, s, e.v.uri, "", [...r.cookies, ...(e.fresh ? e.v.cookies : [])]);
  }

  // --- The model step (/setup/model): a card per provider module's sign-in; the card's button starts it. ---
  const modelDoc = (title: string, body: string, s: AdminSession, wide = false, head = "") => doc(title, body, s, { width: wide ? "wide" : "mid", head });
  const backLink = (all: boolean) => `<a class="back" href="/setup/model${all ? "?switch=1" : ""}">${icon.back}Other ways to connect</a>`;
  /** A plan's privacy notice: one line under the button that starts the sign-in (that button is the consent). */
  const privacyLine = (x: Signin) => (x.privacy ? `<p class="foot small">${esc(x.privacy.text)} ${x.privacy.links.map((l) => `<a href="${esc(l.href)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join(" ")}</p>` : "");
  const begin = (s: AdminSession, x: Signin, label: string, primary: boolean, all: boolean) => form("/setup/model", `<input type="hidden" name="provider" value="${esc(x.id)}"><input type="hidden" name="action" value="begin">${all ? `<input type="hidden" name="switch" value="1">` : ""}<button class="btn${primary ? " primary" : ""}" data-pending="Starting…">${esc(label)}</button>`, s);
  const modelHome = async (s: AdminSession, msg = "", all = false) => {
    const m = d.model!, ready = m.ready(), list = m.signins(all);
    const cards = await Promise.all(list.map(async (x, i) => {
      const rec = i === 0 && list.length > 1 && !m.switching(list[0]!.id);
      const verb = m.switching(x.id) ? "Switch to" : ready ? "Reconnect" : m.billing(x.id) === "plan" ? "Sign in with" : "Continue with";
      const swaps = m.switching(x.id) ? await m.swaps(x.id) : [];
      return `<section class="card opt${rec ? " rec" : ""}"><div class="optTop">${rec ? `<span class="badge">Recommended</span>` : ""}</div><h2>${esc(x.label)}</h2><p>${esc(x.blurb)}</p>${swaps.length ? `<details><summary>Review recipes it changes</summary><ul class="plain">${swaps.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>` : ""}${begin(s, x, `${verb} ${x.label}`, rec || list.length === 1, all)}${privacyLine(x)}</section>`;
    }));
    const lede = all
      ? `Your agents think with ${esc(m.signin(m.current())?.label ?? m.current())} today. Switching moves everything to the provider you pick: running work finishes first; files, task and chat history and schedules stay, and each agent's conversation starts fresh from its task. Saved review recipes it can't run use its default until you switch back.`
      : "Your agents think with an AI model. Choose where it comes from.";
    return modelDoc("Connect a model", `${hd(all ? "Switch provider" : "Connect a model", lede)}${msg}<div class="pick">${cards.join("")}</div><p class="foot">${ready ? `A model is already set up. <a href="${esc(welcome())}">${all ? "Keep it" : "Back to Home"}</a>` : "You can change this later in Settings."}</p>`, s, true);
  };
  /** A sign-in that needs the owner on the vendor's site and a paste back here (a key, a code, the address they land on). */
  const PASTE: Record<string, { label: string; help: string; type: string; placeholder: string }> = {
    key: { label: "Paste it here", help: "Kept on your server, never shown again.", type: "password", placeholder: "Paste the key" },
    code: { label: "Paste the code it shows you", help: "", type: "text", placeholder: "Paste the code" },
    address: { label: "Paste the address you land on", help: "The page may not load: copy its address from the browser's bar.", type: "text", placeholder: "http://127.0.0.1:…" },
  };
  const modelPaste = (s: AdminSession, x: Signin, via: { url: string; paste: string | null }, all: boolean, msg = "") => {
    const way = PASTE[via.paste ?? ""];
    const sw = all ? `<input type="hidden" name="switch" value="1">` : "";
    const finishForm = (inner: string, label: string, primary: boolean) => form("/setup/model", `<input type="hidden" name="provider" value="${esc(x.id)}"><input type="hidden" name="action" value="finish">${sw}${inner}<button class="btn block${primary ? " primary" : ""}" data-pending="Checking…">${label}</button>`, s, "form");
    const input = way ? `<label class="f"><span class="sr">${esc(way.label)}</span><input name="paste" type="${way.type}" autocomplete="off" maxlength="2000" placeholder="${esc(way.placeholder)}" required>${way.help ? `<span class="h">${esc(way.help)}</span>` : ""}</label>` : "";
    const cap = m().billing(x.id) === "metered" && m().dayCap() ? `<p class="foot small">AidenHQ stops at $${m().dayCap()}/day, whatever the key allows. Change models and limits anytime in Settings.</p>` : `<p class="foot small">Change models anytime in Settings.</p>`;
    // A key's sign-in comes straight back here (its callback): one primary, the paste beside it for a key already made.
    if (via.paste === "key" && via.url) return modelDoc(`Connect ${x.label}`, `${backLink(all)}${hd(`Connect ${esc(x.label)}`, esc(x.blurb))}${msg}<section class="card form"><a class="btn primary block" href="${esc(via.url)}">Continue with ${esc(x.label)}</a><p class="foot small">Sign in (or make an account) and approve: you come straight back here.</p></section><section class="card form"><h2>Or paste a key you have</h2>${finishForm(input, "Save and continue", false)}</section>${cap}`, s);
    if (via.paste === "key") return modelDoc(`Connect ${x.label}`, `${backLink(all)}${hd(`Connect ${esc(x.label)}`, "One key runs your agents, and you pay only for what they use.")}${msg}<section class="card">${finishForm(`<ol class="how num"><li><b>Make a key</b><span>${esc(x.blurb)}</span></li><li><b>${esc(way!.label)}</b>${input}</li></ol>`, "Save and continue", true)}${cap}</section>`, s);
    // A code or an address: the sign-in opens in a new tab, so this page and its field stay.
    const open = via.url ? `<a class="btn primary sm" href="${esc(via.url)}" target="_blank" rel="noopener">Sign in to ${esc(x.label)}${icon.ext}</a>${privacyLine(x)}` : privacyLine(x);
    return modelDoc(`Sign in to ${x.label}`, `${backLink(all)}${hd(`Sign in to ${esc(x.label)}`, way ? "Sign in on its site, then bring back what it shows you." : esc(x.blurb))}${msg}<section class="card">${finishForm(`<ol class="how num"><li><b>Sign in</b>${open}</li>${way ? `<li><b>${esc(way.label)}</b>${input}</li>` : ""}</ol>`, way ? "Continue" : "Check again", !via.url)}</section>`, s);
  };
  /** A device sign-in waiting for the owner: the code to type at the vendor's page; the page checks again by itself. */
  const modelDevice = (s: AdminSession, x: Signin, a: DeviceAttempt, all: boolean) => modelDoc(`Sign in to ${x.label}`, `${backLink(all)}${hd(`Sign in to ${esc(x.label)}`, "Open the sign-in page, enter this code, and approve. This page moves on by itself.")}
<section class="card form"><ol class="how num"><li><b>Your code</b><code class="devcode" tabindex="0" aria-label="Your code">${esc(a.code)}</code></li><li><b>Enter it on ${esc(x.label)}</b><span>Sign in if asked, type the code, then approve.</span><a class="btn primary sm" href="${esc(a.url)}" target="_blank" rel="noopener">Open ${esc(x.label)}${icon.ext}</a>${privacyLine(x)}</li></ol>
<div class="wait" role="status"><span class="spin" aria-hidden="true"></span><span>Waiting for you to sign in… The code works until ${esc(new Date(a.expiresAt).toISOString().slice(11, 16))} UTC.</span></div></section>`, s, false, `<meta http-equiv="refresh" content="5">`);
  /** A check that can go again once the owner deals with its cause (a plan limit, credit): the reason, its link, and Retry. */
  const modelRetry = (s: AdminSession, x: Signin, fail: Extract<SigninResult, { ok: false }>, all: boolean) => modelDoc(`Connect ${x.label}`, `${backLink(all)}${hd(`Connect ${esc(x.label)}`)}<section class="card form"><p>${esc(fail.why)}</p>${fail.link ? `<a href="${esc(fail.link.href)}" target="_blank" rel="noopener">${esc(fail.link.label)}</a>` : ""}${form("/setup/model", `<input type="hidden" name="provider" value="${esc(x.id)}"><input type="hidden" name="action" value="retry">${all ? `<input type="hidden" name="switch" value="1">` : ""}<button class="btn primary block" data-pending="Checking…">Retry</button>`, s)}${privacyLine(x)}</section>`, s);
  /** A sign-in's failure on the cards page (its link, e.g. where device sign-in is turned on, beside it). */
  const failed = (f: Extract<SigninResult, { ok: false }>) => `<p class="err" role="alert">${esc(f.why)}${f.link ? ` <a href="${esc(f.link.href)}" target="_blank" rel="noopener">${esc(f.link.label)}</a>` : ""}</p>`;
  const m = () => d.model!;
  // The way in each admin session's last sign-in started (its link and what is pasted back): a refused paste shows it again.
  const begun = new Map<string, { id: string; via: { url: string; paste: "address" | "code" | "key" | null }; at: number }>();
  /** The switch in progress: this page refreshes until it is done (the kernel then restarts: the page waits through it). */
  const switchPage = (s: AdminSession, target: string) => {
    // A kernel that restarted after the commit starts with no switch in memory: the persisted provider says it went through.
    const live = d.model!.switchStatus(), st = live.state === "idle" && target && d.model!.current() === target ? { state: "done" as const, to: target } : live, x = st.to ? d.model!.signin(st.to) : undefined;
    const head = `<meta http-equiv="refresh" content="${st.state === "done" ? 6 : 3}">`;
    const body = st.state === "failed" || st.state === "idle"
      ? `${err((st.blocked ?? ["The switch isn't running."]).join(" "))}<p><a class="btn" href="/setup/model?switch=1">Back</a></p>`
      : st.state === "done" ? `<section class="card form"><p>Switched to <b>${esc(x?.label ?? st.to ?? "")}</b>. The kernel is restarting; this page continues on its own.</p><a href="${esc(welcome())}">Back to Home</a></section>`
      : `<section class="card"><div class="wait" role="status"><span class="spin" aria-hidden="true"></span><span>Switching to <b>${esc(x?.label ?? st.to ?? "")}</b>. New work waits while running work finishes; this can take a few minutes.</span></div></section>`;
    return modelDoc("Switching provider", `${hd("Switching provider")}${body}`, s, false, head);
  };
  /** Where a finished sign-in goes: the switch's progress page, or Home. */
  const done = (id: string, o: { switching?: true }) => (o.switching ? `/setup/model?switching=1&to=${encodeURIComponent(id)}` : welcome());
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
      // Hosted readiness (kube/apply.ts ready): 503 until the first start's setup and a good apply; self-hosted: up is ready.
      if (url.pathname === "/readyz") return void (d.ready?.() ?? true ? res.writeHead(200, { "content-type": "text/plain" }).end("ready") : res.writeHead(503, { "content-type": "text/plain" }).end("starting"));
      if (!d.hosts().includes(host)) throw new Refusal(421, "unknown host");
      // A page a browser opens at 127.0.0.1 moves to localhost (the sign-in's own origin); the cookie hop across the two dead-ends
      // otherwise. Only a browser navigation moves: health checks and probes on 127.0.0.1 get their answer.
      const local = host.replace(/^127\.0\.0\.1/, "localhost");
      if ((req.method === "GET" || req.method === "HEAD") && req.headers["sec-fetch-mode"] === "navigate" && local !== host && d.hosts().includes(local)) return void res.writeHead(308, { location: `http://${local}${req.url ?? "/"}`, "cache-control": "no-store" }).end();
      const hit = compiled.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!hit) throw new Refusal(404, "not found");
      const id = hit.re.exec(url.pathname)![1] ?? "";
      if (d.oidc?.() ? PASSWORD_ROUTES.has(hit.path) || (hit.path === "/auth/sign-in" && hit.method === "POST") : hit.path.startsWith("/auth/oidc/")) throw new Refusal(404, "not found");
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
            if (req.headers["sec-fetch-site"] === "cross-site") return send(res, 200, doc("Connecting", `<p><a href="${esc(here)}">Continue</a></p>`, null, { head: `<meta http-equiv="refresh" content="0;url=${esc(here)}">` }));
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
            // making exists, the owner carries on where setup is (/auth/enrol: sign-in, the authenticator's QR or past it).
            await d.accounts.claimSettled();
            if (d.accounts.hasAdmin()) {
              log("setup link used again after the account exists", { method: req.method });
              return redirect(res, "/auth/enrol");
            }
            return send(res, 410, pages.expired());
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
          return await enter(req, res, email, password, "", () => redirect(res, "/auth/sign-in"));
        }
        case "GET /auth/sign-in": return d.oidc?.() ? redirect(res, `/auth/oidc/start?next=${encodeURIComponent(next)}`) : send(res, 200, pages.signIn("", next));
        case "GET /auth/oidc/start": {
          const { url: to, cookie } = await d.oidc!()!.start(safeNext(next)).catch((e: unknown) => { throw e instanceof OidcRefusal ? new Refusal(e.status, e.message) : new Refusal(502, "the identity provider didn't answer"); });
          return redirect(res, to, [cookie]);
        }
        case "GET /auth/oidc/callback": {
          // The provider's return is a cross-site navigation: the SameSite=Strict session cookie is set here but only a same-site hop sends it, so the page moves on by itself.
          const r = await d.oidc!()!.finish(new URL(`${d.oidc!()!.redirectUri}${url.search}`), req).catch((e: unknown) => { throw e instanceof OidcRefusal ? new Refusal(e.status, e.message) : e; });
          const to = safeNext(r.next);
          log("signed in with oidc", {});
          return send(res, 200, doc("Signing in", `<p>Signed in. <a href="${esc(to)}">Continue</a></p>`, null, { head: `<meta http-equiv="refresh" content="0;url=${esc(to)}">` }), undefined, { "set-cookie": [...r.cookies, d.oidc!()!.clear()] });
        }
        case "POST /auth/sign-in": {
          const f = await body(req);
          return await enter(req, res, f.get("email") ?? "", f.get("password") ?? "", next, (r) => send(res, r.status === 429 ? 429 : 401, pages.signIn(err(r.error), next), undefined, r.retryAfter ? { "retry-after": r.retryAfter } : {}));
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
          const token = f.get("token") ?? "", password = f.get("password") ?? "";
          // Whose link it is, read before the step spends it: the person is signed in with the password they just chose.
          const email = await d.accounts.linkEmail(token);
          const r = await step(req, "/reset-password", { token, newPassword: password });
          if (!r.ok) return send(res, 400, pages.setPassword(token, err(r.error)));
          const signIn = () => send(res, 200, pages.signIn(`<p class="ok" role="status">Password set. Sign in with it.</p>`));
          return email ? await enter(req, res, email, password, "", signIn, true) : signIn();
        }
        case "GET /auth/enrol": case "POST /auth/enrol": {
          const s = await d.accounts.sessionOf(req);
          if (!s || s.account.role !== "admin") return redirect(res, "/auth/sign-in");
          if (s.ready) return redirect(res, welcome());
          // The QR already shown (a refresh, a second submit of /setup, a wrong code) is shown again, never a new secret.
          const shown = async (msg = "") => { const e = await enrolment(req, s); return e?.v.ok ? qrPage(res, s, e.v.uri, msg) : confirmPage(res, s, msg); };
          if (req.method === "GET") return await shown();
          const f = await body(req);
          checkCsrf(s, f);
          if (f.get("code")) {
            const r = await step(req, "/two-factor/verify-totp", { code: f.get("code") });
            if (!r.ok) return await shown(err(r.error));
            enrolling.delete(s.account.id);
            log("authenticator enrolled", { account: s.account.id });
            return redirect(res, welcome(), r.cookies);
          }
          const e = (await enrolment(req, s, f.get("password") ?? ""))!;
          return e.v.ok ? qrPage(res, s, e.v.uri, "", e.fresh ? e.v.cookies : []) : confirmPage(res, s, err(e.v.error));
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
          return send(res, 200, doc("Connecting", `<p>Back from the sign-in. <a href="${to}">Continue</a></p>`, null, { head: `<meta http-equiv="refresh" content="0;url=${to}">` }));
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
          return send(res, 200, doc("GitHub App", `<p>Back from GitHub. <a href="${to}">Continue</a></p>`, null, { head: `<meta http-equiv="refresh" content="0;url=${to}">` }));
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
          // AidenHQ's GitHub App: the owner's alone (not another admin's); replacing one only when the owner says so. One page:
          // its Create button posts the manifest straight to GitHub (for the owner's account, or the organization they name).
          const gh = d.githubApp;
          if (!gh) throw new Refusal(404, "not found");
          if (!s.account.owner) throw new Refusal(403, "only the owner sets up AidenHQ's GitHub App");
          const origin = d.origins().find((o) => new URL(o).host === host || new URL(o).hostname === host);
          if (!origin) throw new Refusal(400, "this page's address isn't one of the kernel's");
          const page = (title: string, inner: string, status = 200, extra: Record<string, string> = {}) => send(res, status, doc(title, inner, s, { width: "mid" }), undefined, extra);
          const PERMS = `<details><summary>What it may do on GitHub</summary><ul class="plain"><li>Contents and workflows: pushes, signed commits, merges, releases</li><li>Pull requests; issues (comments, labels); commit statuses; actions (re-runs); organization projects</li><li>Read checks</li><li>Never administration or self-hosted runners. An installation made before a permission was asked keeps its old set until its owner accepts the new one on GitHub; until then the writes that need it act as you there.</li></ul></details>`;
          const ask = (msg = "", org = "") => {
            for (const [k, v] of appPending) if (Date.now() - v.at > 600_000) appPending.delete(k);
            const state = randomBytes(16).toString("base64url");
            appPending.set(state, { org, account: s.account.id, at: Date.now(), gen: appGen });
            const m = manifest(gh.name(), `${origin}/setup/github-app/${state}`);
            const action = org ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${state}` : `https://github.com/settings/apps/new?state=${state}`;
            const create = `<form method="post" action="${esc(action)}" class="form"><input type="hidden" name="manifest" value="${esc(JSON.stringify(m))}"><button class="btn primary block">${gh.ready() ? "Create a new App (replaces this one)" : `Create on GitHub${org ? ` for ${esc(org)}` : ""}`}</button><p class="foot small">GitHub shows the App and its permissions; approve it there and you come straight back here. Its key goes into your vault.</p></form>`;
            const orgForm = form("/setup/github-app", `<label class="f"><span class="l">Organization</span><input name="org" maxlength="39" value="${esc(org)}" placeholder="your-org" required></label><button class="btn">Use this organization</button>`, s, "form");
            const remove = gh.ready() ? `<section class="card form"><h2>Stop using it</h2><p class="muted">Your agents act as you everywhere again. Uninstall or delete the App on GitHub yourself.</p>${form("/setup/github-app", `<input type="hidden" name="remove" value="1"><button class="btn danger" data-pending="Removing…">Remove the App</button>`, s)}</section>` : "";
            return page("GitHub App", `${hd("AidenHQ's GitHub App", "Optional. Where it is installed, your agents' GitHub writes (pushes, pull requests, merges, comments, reviews) go as the App, so they don't spend your rate limit or carry your name. Everywhere else they act as you. Creating repositories and registering CI runners always stay yours.")}${msg}<section class="card form">${gh.ready() ? `<p>An App is set up. A new one replaces its key here and the old App stops posting.</p>${gh.ready() ? `<details><summary>Make a new App</summary>${create}</details>` : ""}` : create}${PERMS}${org ? "" : `<details><summary>Owned by an organization instead</summary>${orgForm}</details>`}</section>${remove}`, msg ? 400 : 200, {
              // The Create form posts the manifest to GitHub.
              "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'",
            });
          };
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
              return page("GitHub App created", `${hd("GitHub App created", `The App ${esc(app.slug)} is in your vault. Last step: install it on each organization (or only the repositories) your agents work in.`)}<section class="card form"><a class="btn primary block" href="${esc(install)}" target="_blank" rel="noopener">Install it${icon.ext}</a><p class="foot small">From the next write, your agents act as the App where it is installed; elsewhere as you. The GitHub card on the board lists each installation, and any that hasn't accepted the App's permissions yet.</p></section>`);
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
            return page("GitHub App removed", `${hd("GitHub App removed", "Your agents act as you everywhere from the next write. Uninstall or delete the App on GitHub when you like.")}`);
          }
          const org = (f.get("org") ?? "").trim();
          if (org && !ORG.test(org)) return ask(err("That isn't a GitHub organization name."));
          return ask("", org);
        }
        case "GET /setup/model": case "POST /setup/model": {
          if (!d.model || !d.firstRun) throw new Refusal(404, "not found");
          if (!s.account.owner) throw new Refusal(403, "only the owner picks the model");
          const md = d.model;
          if (req.method === "GET") {
            const all = url.searchParams.get("switch") === "1";
            if (url.searchParams.get("switching") === "1") return send(res, 200, switchPage(s, url.searchParams.get("to") ?? ""));
            // A device sign-in this session began: waiting (the page refreshes itself), finished, or failed.
            const code = url.searchParams.get("device");
            if (code) {
              const p = await md.poll(s.session.id, code);
              if (p.state === "none") return redirect(res, `/setup/model${all ? "?switch=1" : ""}`);
              // The attempt is gone (AidenHQ restarted mid-sign-in): say so, with one button that starts a new one.
              if (p.state === "lost") {
                const x = md.signin(url.searchParams.get("provider"));
                return send(res, 200, modelDoc("Sign-in interrupted", `${backLink(all)}${hd("This sign-in is no longer available", "It may have been interrupted (AidenHQ restarted) or already finished. Start again for a new code.")}<section class="card form">${x ? begin(s, x, "Start again", true, all) + privacyLine(x) : `<a class="btn primary" href="/setup/model${all ? "?switch=1" : ""}">Start again</a>`}</section>`, s));
              }
              if (p.state === "pending") return send(res, 200, modelDevice(s, md.signin(p.attempt.id)!, p.attempt, all));
              if (p.outcome.ok) return redirect(res, done(p.id, p.outcome));
              return send(res, p.outcome.retry ? 200 : 400, p.outcome.retry ? modelRetry(s, md.signin(p.id)!, p.outcome, all) : await modelHome(s, failed(p.outcome), all));
            }
            // `connect`: the state a vendor's callback came back with (only which message shows; the vault says what's true).
            const n = md.notice(url.searchParams.get("connect") ?? "");
            if (n?.outcome.ok) return redirect(res, done(n.id, n.outcome));
            if (n && !n.outcome.ok) return send(res, n.outcome.retry ? 200 : 400, n.outcome.retry ? modelRetry(s, md.signin(n.id)!, n.outcome, all || md.switching(n.id)) : await modelHome(s, failed(n.outcome), all || md.switching(n.id)));
            return send(res, 200, await modelHome(s, "", all));
          }
          const action = f.get("action"), id = f.get("provider") ?? "", all = f.get("switch") === "1", x = md.signin(id);
          if (!x) throw new Refusal(400, "choose a provider");
          if (action === "begin") {
            const host = String(req.headers.host ?? "").toLowerCase();
            const origin = d.origins().find((o) => new URL(o).host === host || new URL(o).hostname === host) ?? "";
            let via;
            try { via = await md.begin(id, s.account.id, origin, s.session.id); } catch (e) { return send(res, 502, await modelHome(s, err(`${x.label}'s sign-in didn't start: ${(e as Error).message}`), all)); }
            if (via.device) return redirect(res, `/setup/model?device=${encodeURIComponent(via.device.code)}&provider=${encodeURIComponent(id)}${all ? "&switch=1" : ""}`);
            for (const [k, v] of begun) if (Date.now() - v.at > ENROL_MS) begun.delete(k);
            begun.set(s.session.id, { id, via, at: Date.now() });
            return send(res, 200, modelPaste(s, x, via, all));
          }
          if (action !== "finish" && action !== "retry") throw new Refusal(400, "begin, finish or retry");
          const r = await md.finish(id, s.account.id, action === "retry" ? "" : (f.get("paste") ?? "").trim());
          if (r.ok) { begun.delete(s.session.id); return redirect(res, done(id, r)); }
          if (r.retry) return send(res, 200, modelRetry(s, x, r, all));
          // A refused paste shows its page again with the reason, while the sign-in it began is fresh; else the cards.
          const b = begun.get(s.session.id);
          return send(res, 400, b?.id === id && action === "finish" ? modelPaste(s, x, b.via, all, failed(r)) : await modelHome(s, failed(r), all));
        }
        case "GET /auth/password": return send(res, 200, doc("Change password", `${hd("Change password")}${form("/auth/password", `<label class="f"><span class="l">Current password</span><input name="current" type="password" autocomplete="current-password" required></label><label class="f"><span class="l">New password</span><input name="password" type="password" minlength="12" autocomplete="new-password" required><span class="h">At least 12 characters.</span></label><button class="btn primary block" data-pending="Changing…">Change password</button>`, s, "card form")}`, s));
        case "POST /auth/password": {
          const r = await step(req, "/change-password", { currentPassword: f.get("current") ?? "", newPassword: f.get("password") ?? "", revokeOtherSessions: true });
          return send(res, r.ok ? 200 : 400, doc("Change password", `${hd("Change password")}${r.ok ? `<p class="ok" role="status">Password changed; your other sessions ended.</p>` : err(r.error)}`, s), undefined, r.cookies.length ? { "set-cookie": r.cookies } : {});
        }
        // The board is the one approvals UI (its Approvals page and #/approvals/<id>, deciding through /v1/owner/decide): an
        // old link or bookmark to this listener's approvals goes there.
        case "GET /": case "GET /approvals": return redirect(res, `${d.boardUrl?.() ?? ""}/#/`);
        case "GET /approvals/:id": return redirect(res, `${d.boardUrl?.() ?? ""}/#/approvals/${id}`);
        // The board frames this page, so a framed one has no rail.
        case "GET /owner/message": return send(res, 200, doc("Message", form("/owner/message", `<label class="f"><span class="l">Task <em>optional, e.g. WOR-12</em></span><input name="task" maxlength="100" value="${esc(url.searchParams.get("task") ?? "")}"></label><label class="f"><span class="l">Message</span><textarea name="text" rows="4" maxlength="8000" required></textarea></label><button class="btn primary" data-pending="Sending…">Send</button>`, s, "form"), s, { bare: framed(req) }), d.frameOrigins());
        case "POST /owner/message": {
          const r = await d.ownerMessage({ text: f.get("text") ?? "", task: f.get("task") || undefined });
          log("owner message from the web frame", { task: r.task.identifier, by });
          return send(res, 200, doc("Sent", `<p class="ok" role="status">Sent to ${esc(r.task.identifier)}.</p><a href="/owner/message">Another</a>`, s, { bare: framed(req) }), d.frameOrigins());
        }
        case "GET /owner/confirm": case "POST /owner/confirm": {
          const p = req.method === "POST" ? f : url.searchParams;
          const task = String(p.get("task") ?? "").slice(0, 100), to = String(p.get("to") ?? "");
          if (p.get("action") !== "status" || !/^[A-Za-z0-9-]{1,100}$/.test(task) || !STATUSES.includes(to)) throw new Refusal(400, "action=status, task and to (a task status)");
          if (req.method === "GET") return send(res, 200, doc("Confirm", `${hd("Confirm")}<section class="card form"><p>Set <b>${esc(task)}</b> to <b>${esc(to)}</b>?</p>${form("/owner/confirm", `<input type="hidden" name="action" value="status"><input type="hidden" name="task" value="${esc(task)}"><input type="hidden" name="to" value="${esc(to)}"><button class="btn primary">Confirm</button>`, s)}</section>`, s));
          const r = await d.owner("PATCH", `/api/issues/${encodeURIComponent(task)}`, { status: to });
          if (r.status >= 300) throw new Refusal(r.status === 404 ? 404 : 502, `the control plane answered ${r.status}`);
          log("owner status change", { task, to, by });
          return send(res, 200, doc("Done", `<p class="ok" role="status">${esc(task)} is ${esc(to)}.</p>`, s));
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
          const choose = (accept: boolean, label: string, cls: string) => form("/oauth/consent", `<input type="hidden" name="oauth_query" value="${esc(query)}"><input type="hidden" name="accept" value="${accept}"><button class="btn ${cls}">${label}</button>`, s);
          const name = d.accounts.mcpClientName(url.searchParams.get("client_id") ?? "");
          return send(res, 200, doc("Connect", `${hd(`Connect ${esc(name)}`)}<section class="card form"><p><b>${esc(name)}</b> wants to manage AidenHQ as you: read everything you can, and act as you, approvals included.</p><p class="muted">It goes back to ${esc(shown)}. Revoke it any time on the board's account page.</p><div class="row">${choose(true, "Allow", "primary")}${choose(false, "Cancel", "")}</div></section>`, s), undefined, {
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
          return send(res, 200, doc("Updates", updatesPage(d.updates.view(), (inner) => form("/updates", inner, s)), s, { width: "mid" }));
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
          return send(res, 200, doc("Updating", `${hd("Updates")}<p class="ok" role="status">${esc(said)}</p><a href="/updates">Back to updates</a>`, s));
        }
      }
      throw new Refusal(404, "not found");
    } catch (e) {
      const status = (e as Refusal).status ?? 500;
      if (status >= 500) log("admin error", { path: url.pathname, err: String((e as Error).message).slice(0, 300) });
      if (res.headersSent) return void res.destroy();
      if (status === 401 && req.method === "GET") return redirect(res, `/auth/sign-in?next=${encodeURIComponent(url.pathname + url.search)}`);
      send(res, status, doc("Refused", `${hd("That didn't work")}${err(status >= 500 ? "Something went wrong; try again." : (e as Error).message)}`));
    }
  };
}
