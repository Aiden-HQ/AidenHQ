// The live-app guard: what a run may do to the app it looks at, enforced on every request the run's Chrome makes. Installed on the browser (its own CDP connection auto-attaches to every target: contexts, agent-opened tabs, iframes, workers); each target is held at start until the rules are on it.
// Modes (an app's `live_mode` is the most a pass may do): read = GET/HEAD only, any origin, no WebSocket/WebTransport/peer connection; test-write = the test account may change its own data, except DELETE and DESTRUCTIVE-named paths (best effort: the guarantee is the owner's choice of test-write for a test account); any = everything (local throwaway build).
// A refused request fails with BlockedByClient and is recorded as { method, origin, path, page } (a socket as method "WS"). The guard also seeds every new browser context with the session's storage state so agent-opened tabs are signed in.
import { appendFileSync } from "node:fs";
import type { Blocked } from "./types.ts";

export type { Blocked };

export type Mode = "read" | "test-write" | "any";
export const MODES: Mode[] = ["read", "test-write", "any"];
export type StorageState = {
  cookies: { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: "Strict" | "Lax" | "None" }[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
};

const DESTRUCTIVE = /(delete|destroy|remove|purge|archive|cancel|refund|pay|checkout|billing|invite|send|transfer|publish|deploy)/i;

export function refuses(mode: Mode, method: string, url: string): boolean {
  if (mode === "any") return false;
  const m = method.toUpperCase();
  if (mode === "read") return m !== "GET" && m !== "HEAD";
  let path = url;
  try { path = new URL(url).pathname; } catch { /* ignore: not a URL: the whole string */ }
  return m === "DELETE" || (!["GET", "HEAD", "OPTIONS"].includes(m) && DESTRUCTIVE.test(path));
}

const where = (url: string) => { try { const u = new URL(url); return { origin: u.origin, path: u.pathname }; } catch { return { origin: "", path: url.slice(0, 200) }; } };
/** A page's label: path and hash route, never a query or fragment (an auth callback's code stays out of every record). */
export const pageOf = (url: string) => { try { const u = new URL(url); return u.pathname + (u.hash.startsWith("#/") ? u.hash.replace(/[?&].*$/, "") : ""); } catch { return ""; } };

const WS_BINDING = "__uiReviewSocket";
const NO_CHANNELS = `(() => {
  const report = globalThis.${WS_BINDING};
  class WebSocket extends EventTarget {
    constructor(url) {
      super(); this.url = String(url); this.readyState = 3; this.protocol = ""; this.extensions = ""; this.bufferedAmount = 0; this.binaryType = "blob";
      try { report?.(new URL(this.url, location.href).href); } catch {}
      setTimeout(() => { const e = new Event("error"); this.onerror?.(e); this.dispatchEvent(e); const c = new CloseEvent("close", { code: 1006 }); this.onclose?.(c); this.dispatchEvent(c); }, 0);
    }
    send() {} close() {}
  }
  Object.assign(WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  globalThis.WebSocket = WebSocket;
  for (const k of ["WebTransport", "RTCPeerConnection", "webkitRTCPeerConnection"]) try { delete globalThis[k]; } catch {}
})();`;

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message: string } };
export type Guard = { mode: Mode; blocked(): Blocked[]; seed(state: StorageState | null): void; close(): void; leaked(): string };
export type Paused = { url: string; method: string; headers?: Record<string, string>; postData?: string; hasPostData?: boolean };

/**
 * While a stored login is typed and sent (the kernel's sign-in job): a request is stopped before it leaves when it would carry
 * the login away: anything but a GET or HEAD to another origin, any request to another origin with an Authorization header,
 * and any address holding the password. `why` says why it was stopped; `carried` whether it held the login (the password in its
 * address or body, an Authorization header, or a body Chrome didn't hand over): only that fails the sign-in, so a page's own
 * beacon to another origin is stopped and the sign-in goes on.
 */
export function loginCheck(own: string, password: string, r: Paused): { why: string; carried: boolean } {
  const spelled = [password, encodeURIComponent(password), new URLSearchParams({ p: password }).toString().slice(2)].filter((v) => v.length >= 4);
  const inBody = [...spelled, JSON.stringify(password).slice(1, -1), Buffer.from(password).toString("base64")].filter((v) => v.length >= 4);
  const origin = (() => { try { return new URL(r.url).origin; } catch { return ""; } })();
  const away = origin !== own && /^https?:/.test(r.url);
  const auth = Object.keys(r.headers ?? {}).some((h) => h.toLowerCase() === "authorization");
  const params = (() => { try { return [...new URL(r.url).searchParams.values()]; } catch { return []; } })();
  const why = spelled.some((v) => r.url.includes(v)) || params.includes(password) ? "in an address" : away && (!["GET", "HEAD"].includes(r.method) || auth) ? `to ${origin}` : "";
  const body = r.postData ?? "";
  const carried = why === "in an address" || auth || (r.hasPostData === true && !body) || (password.length < 4 ? password.length > 0 && body.includes(password) : inBody.some((v) => body.includes(v)));
  return { why, carried: Boolean(why) && carried };
}

/** Installs the guard on the Chrome at `cdp`. `log`: file each blocked request is appended to (JSON lines), so a browser outliving its command still reports them. Mode `any` with no session attaches (it seeds sessions) but refuses nothing. `login`: a stored login is typed in this browser, so every target, popups and workers included, is held until `loginCheck` and the socket stub are on it, whatever the mode. */
export async function installGuard(cdp: string, mode: Mode, o: { log?: string; state?: StorageState | null; lost?: () => void; login?: { own: string; password: string } } = {}): Promise<Guard> {
  const ws = new WebSocket(cdp);
  await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error("the guard could not reach Chrome's CDP")); });
  let next = 0;
  const waiting = new Map<number, (m: Msg) => void>();
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((ok) => {
    const id = ++next;
    waiting.set(id, ok);
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const blocked: Blocked[] = [];
  const urls = new Map<string, string>();
  const targetOf = new Map<string, string>();
  const seeded = new Set<string>();
  let state = o.state ?? null, leaked = "";
  const login = o.login;
  const block = (b: Blocked) => { blocked.push(b); if (o.log) try { appendFileSync(o.log, JSON.stringify(b) + "\n"); } catch { /* ignore: the list still has it */ } };
  const seedScript = (s: StorageState) => `(() => { try {
    const all = ${JSON.stringify(Object.fromEntries(s.origins.map((x) => [x.origin, x.localStorage])))}, items = all[location.origin];
    if (items && !localStorage.getItem("__uiReviewSeeded")) { for (const i of items) localStorage.setItem(i.name, i.value); localStorage.setItem("__uiReviewSeeded", "1"); }
  } catch {} })();`;

  const attached = async (sessionId: string, info: { targetId: string; type: string; url: string; browserContextId?: string }) => {
    urls.set(sessionId, info.url); targetOf.set(info.targetId, sessionId);
    const page = info.type === "page" || info.type === "iframe";
    const pageOn = page ? send("Page.enable", {}, sessionId) : Promise.resolve();
    const steps: Promise<unknown>[] = [send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId)];
    // A dedicated worker's requests pause in its page's Fetch; it has none of its own (enabling it fails and would leave the worker held).
    if ((mode !== "any" || login) && info.type !== "worker") steps.push(send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId));
    if (mode === "read" || login) {
      // WebSocket/WebTransport/peer connections bypass request interception: replaced before the app's code runs in every document and worker (a socket reports the refusal and closes like a refused upgrade). Runtime binding calls report only with the domain on.
      steps.push(send("Runtime.enable", {}, sessionId).then(() => send("Runtime.addBinding", { name: WS_BINDING }, sessionId)).then(() => page
        ? pageOn.then(() => send("Page.addScriptToEvaluateOnNewDocument", { source: NO_CHANNELS }, sessionId))
        : send("Runtime.evaluate", { expression: NO_CHANNELS }, sessionId)));
    }
    if (state && info.browserContextId && !seeded.has(info.browserContextId)) {
      seeded.add(info.browserContextId);
      steps.push(send("Storage.setCookies", { browserContextId: info.browserContextId, cookies: state.cookies.map((c) => ({ ...c, ...(c.expires > 0 ? {} : { expires: undefined }) })) }));
    }
    if (state && page && state.origins.length) steps.push(pageOn.then(() => send("Page.addScriptToEvaluateOnNewDocument", { source: seedScript(state!) }, sessionId)));
    // Fail closed: a target whose rules didn't all take is closed, never resumed.
    if ((await Promise.all(steps)).some((m) => (m as Msg | undefined)?.error)) { await send("Target.closeTarget", { targetId: info.targetId }); return; }
    await send("Runtime.runIfWaitingForDebugger", {}, sessionId);
  };

  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data)) as Msg;
    if (m.id !== undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); return; }
    const p = m.params ?? {};
    // ignore: a target that detached has nothing to guard
    if (m.method === "Target.attachedToTarget") void attached(p.sessionId as string, p.targetInfo as never).catch(() => {});
    else if (m.method === "Target.detachedFromTarget") urls.delete(p.sessionId as string);
    else if (m.method === "Target.targetInfoChanged") { const t = p.targetInfo as { targetId: string; url: string }, s = targetOf.get(t.targetId); if (s) urls.set(s, t.url); }
    else if (m.method === "Fetch.requestPaused") {
      const r = p.request as Paused;
      const held = login ? loginCheck(login.own, login.password, r) : undefined;
      if (held?.why) {
        if (held.carried) leaked ||= held.why;
        void send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, m.sessionId);
      } else if (refuses(mode, r.method, r.url)) {
        block({ method: r.method, ...where(r.url), page: pageOf(urls.get(m.sessionId!) ?? "") });
        void send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, m.sessionId);
      } else void send("Fetch.continueRequest", { requestId: p.requestId }, m.sessionId);
    } else if (m.method === "Runtime.bindingCalled" && p.name === WS_BINDING) {
      block({ method: "WS", ...where(String(p.payload)), page: pageOf(urls.get(m.sessionId!) ?? "") });
    }
  };
  let closing = false;
  ws.onclose = () => { if (!closing) o.lost?.(); };
  await send("Target.setDiscoverTargets", { discover: true });
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  return {
    mode,
    blocked: () => [...blocked],
    seed: (s) => { state = s; seeded.clear(); },
    close: () => { closing = true; try { ws.close(); } catch { /* ignore: gone */ } },
    leaked: () => leaked,
  };
}

/** A command's --mode: the one given, else `any` for a local build (127.0.0.1, localhost), `read` for everything else. */
export function modeOf(given: string | undefined, target: string): Mode | undefined {
  if (given !== undefined) return (MODES as string[]).includes(given) ? (given as Mode) : undefined;
  return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(target).hostname) ? "any" : "read";
}
