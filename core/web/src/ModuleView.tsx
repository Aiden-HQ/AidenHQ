// A module's Fleet page (board.pages): the module's own view (an MCP Apps resource) in a sandboxed frame, and this host's half of
// the MCP Apps bridge (modelcontextprotocol/ext-apps, 2026-01-26) over postMessage. The frame is an opaque origin with no network
// (the board serves it with a sandbox CSP), so everything it does goes through here: its tool calls go to the board's
// /api/pages/<page>/call (the kernel lets through only the tools its page declares), and a setting it proposes is saved only by
// the owner's own click on the bar below the frame. Docs: docs/design/board-ui.md "Modules".
import { useCallback, useEffect, useRef, useState } from "react";
import { api, SignInRequired } from "./api";
import type { PageRow } from "./kernel-modules";
import { IN_FLIGHT } from "./settings-ui";
import type { FiledChange } from "./types";
import { SecretMaps } from "./SecretMaps";
import { Button, Page, PageHeader } from "./ui";
import { onThemeChange, resolvedTheme } from "./ui/theme";
import { openAsk } from "./AskAiden";
import "./modules.css";

const PROTOCOL = "2026-01-26";
type Msg = { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, any> };
type Proposal = { changes: { kind: string; key: string; value: unknown }[] };

/** The MCP Apps style variables a page uses, from the board's tokens (ui/tokens.css) as written: light-dark() values resolve in
 *  the frame by the `theme` the view sets as its color-scheme. */
const TOKENS: Record<string, string> = {
  "--color-background-primary": "--surface",
  "--color-background-secondary": "--surface-2",
  "--color-text-primary": "--text",
  "--color-text-secondary": "--muted",
  "--color-text-danger": "--bad-text",
  "--color-text-inverse": "--accent-text",
  "--color-border-primary": "--border",
  "--color-ring-primary": "--accent",
  "--color-background-tertiary": "--col",
  "--color-background-info": "--accent-soft",
  "--color-background-danger": "--strip-bad-bg",
  "--color-background-success": "--strip-ok-bg",
  "--color-background-warning": "--strip-warn-bg",
  "--color-text-tertiary": "--faint",
  "--color-text-info": "--accent",
  "--color-text-success": "--ok-text",
  "--color-text-warning": "--warn-text",
  "--color-border-secondary": "--border-strong",
  "--font-sans": "--font",
  "--font-text-xs-size": "--text-xs",
  "--font-text-sm-size": "--text-sm",
  "--font-text-md-size": "--text-md",
  "--border-radius-xs": "--radius-sm",
  "--border-radius-sm": "--radius-sm",
  "--border-radius-md": "--radius-md",
  "--border-radius-lg": "--radius",
  "--shadow-sm": "--shadow",
  "--shadow-md": "--shadow-hover",
  "--shadow-lg": "--shadow-lg",
};
/**
 * The frame's visible part in its own coordinates (`frameViewport`): where that slice starts and how tall it is, in the frame's
 * pixels, at the board's scroll position now. The board shows the frame inline in its own scrolling page, so the frame's
 * `innerHeight` is its whole height, most of it below the fold; a view placing a popover needs this to keep it in sight.
 * `box` is the board's scrolling box and `vv` the top-level visual viewport (a phone's keyboard shrinks it without changing the
 * layout viewport): the slice is the frame's rect cut by both, all in the top-level viewport's coordinates.
 */
export function visibleSlice(frame: { top: number; height: number; width: number }, box: { top: number; bottom: number }, vv?: { offsetTop: number; height: number } | null): { top: number; height: number; width: number } {
  const lo = Math.max(box.top, vv?.offsetTop ?? -Infinity), hi = Math.min(box.bottom, vv ? vv.offsetTop + vv.height : Infinity);
  const top = Math.max(0, lo - frame.top), bottom = Math.min(frame.height, hi - frame.top);
  return { top: Math.round(top), height: Math.round(Math.max(0, bottom - top)), width: Math.round(frame.width) };
}

/** null while the frame isn't mounted. */
function visibleFrame(frame: HTMLIFrameElement | null): { top: number; height: number; width: number } | null {
  if (!frame) return null;
  // The board's own scrolling box (`.app-main`), which the frame sits in.
  const box = frame.closest(".app-main")?.getBoundingClientRect() ?? { top: 0, bottom: document.documentElement.clientHeight };
  return visibleSlice(frame.getBoundingClientRect(), box, window.visualViewport);
}

function hostContext(frame?: HTMLIFrameElement | null) {
  const root = getComputedStyle(document.documentElement);
  const variables = Object.fromEntries(Object.entries(TOKENS).map(([k, v]) => [k, root.getPropertyValue(v).trim()]));
  const visible = visibleFrame(frame ?? null);
  return { theme: resolvedTheme(), styles: { variables }, displayMode: "inline", platform: matchMedia("(max-width: 720px)").matches ? "mobile" : "web", locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...(visible ? { frameViewport: visible } : {}) };
}

export function ModuleView({ page, sub, onSignIn }: { page: (PageRow & { write_tools?: string[] }) | undefined; /** The part of the address after the page's own (#/team/m/<id>/<sub>): handed to the view in its host context. */ sub?: string; onSignIn: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(480);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  // The view's tool calls still on their way, and the newest proposal one of them brought: Save waits for the first and sends the second,
  // so a Save pressed right after the last keystroke carries it.
  const inflight = useRef(new Set<Promise<unknown>>());
  const newest = useRef<Proposal | null | undefined>(undefined);
  const calls = useRef(0);
  const proposedSeq = useRef(0);
  // Each tool's newest refused call, by name, recorded as it lands inside the call Save awaits. If a write tool's landed after the
  // newest accepted proposal, Save must not file that earlier one (the page's latest edit was refused), so flush is no proof the
  // draft is whole. The class comes from the page's own declaration (`write_tools`, scripts/modules.ts modulePages): a write's
  // refusal is a refused draft even on its first call, and a read's failure (a run's detail while the module restarts) never blocks
  // an unrelated Save. A page compiled before write_tools existed knows no class, so any refusal there blocks: a stale save is worse.
  const refused = useRef(new Map<string, number>());
  // The view's question round-trips (ui/flush): numbered apart from the calls, answered by the frame's own message listener.
  // `flushable`: this frame said at ui/initialize that its kit answers ui/flush. An older page kit says nothing, and keeps Save's
  // old path (no request, no wait); a page that said yes but doesn't answer leaves the draft unsaved rather than saving a stale one.
  const asking = useRef(0);
  const flushable = useRef(false);
  // A page that keeps its place in the address (appCapabilities.navigate) is told of a route change in place; any other page starts over from it.
  const navigable = useRef(false);
  const subNow = useRef(sub);
  const seenSub = useRef(sub);
  const questions = useRef(new Map<string, (r: { result?: unknown; error?: { message?: string } }) => void>());
  const bar = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState("");
  // A page proposes from the settings as applied, so a proposal built while another change to the same settings is still under way
  // (filed from any page, a refresh ago, or a Save whose answer was lost) would overwrite it. The filed changes are the one truth:
  // Save waits while one touching the proposal's settings is in flight, and when it lands the page starts over from the live settings.
  const [changes, setChanges] = useState<FiledChange[]>([]);
  const changesNow = useRef(changes);
  changesNow.current = changes;
  const latest = useRef(0);
  // Only the newest request's answer counts: an older read must not undo what a newer one showed.
  const refresh = useCallback(() => { const n = ++latest.current; return api.settingsChanges().then((r) => void (n === latest.current && setChanges(r.changes)), () => {}); }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => document.visibilityState === "visible" && void refresh(), 3_000);
    return () => clearInterval(t);
  }, [refresh]);
  const keys = new Set(proposal?.changes.map((c) => c.key));
  const blocking = changes.find((c) => IN_FLIGHT.includes(c.stage) && c.items.some((i) => "key" in i && keys.has(i.key)));
  // Every change this page has had to wait for, or saved: the page starts over once one of them is applied.
  const watched = useRef(new Set<string>());
  const [attempt, setAttempt] = useState(0);
  const [broken, setBroken] = useState("");
  const loads = useRef(0);
  const started = useRef(false);
  const id = page?.id;
  const roster = useRef<Promise<Record<string, string>> | undefined>(undefined);
  const names = () => (roster.current ??= Promise.race([api.roster().then((r) => Object.fromEntries(r.roster.filter((a) => a.key && a.teammate).map((a) => [a.key!, a.name])), () => ({})), new Promise<Record<string, string>>((ok) => setTimeout(() => ok({}), 1500))]));
  useEffect(() => {
    loads.current = 0;
    started.current = false;
    flushable.current = false;
    navigable.current = false;
  }, [id, attempt]);
  useEffect(() => {
    subNow.current = sub;
    if (seenSub.current === sub) return;
    seenSub.current = sub;
    if (!navigable.current) return void (newest.current = undefined, setProposal(null), setBroken(""), setAttempt((a) => a + 1));
    frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { ...hostContext(frame.current), route: sub ?? "" } }, "*");
  }, [sub]);
  function loaded() {
    loads.current += 1;
    if (loads.current > 1) return setBroken("The page left its own view, so the board stopped it.");
    const at = frame.current;
    setTimeout(() => frame.current === at && !started.current && setBroken("The page didn't start: its module may be restarting or off."), 8_000);
  }

  useEffect(() => {
    if (!id) return;
    const answer = (req: Msg, body: { result: unknown } | { error: { code: number; message: string } }) => frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", id: req.id, ...body }, "*");
    let live = true;
    // The frame inherits the board's color-scheme, so the view must follow a system theme change too, or the browser paints an
    // opaque backdrop behind it (MCP Apps ui/notifications/host-context-changed).
    const dark = matchMedia("(prefers-color-scheme: dark)");
    const restyle = () => frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: hostContext(frame.current) }, "*");
    dark.addEventListener("change", restyle);
    const unTheme = onThemeChange(restyle);
    // The board's page scrolls the frame under a fixed viewport: the view sees no scroll of its own, so it gets the visible slice
    // again after each scroll or resize (one post per frame, only while a frame is mounted).
    let queued = 0;
    const moved = () => { if (queued) return; queued = requestAnimationFrame(() => { queued = 0; restyle(); }); };
    const box = frame.current?.closest(".app-main");
    box?.addEventListener("scroll", moved, { passive: true });
    window.addEventListener("scroll", moved, { passive: true });
    window.addEventListener("resize", moved);
    // The keyboard and pinch-zoom move the top-level visual viewport without a scroll or resize of the window.
    window.visualViewport?.addEventListener("resize", moved);
    window.visualViewport?.addEventListener("scroll", moved);
    async function onMessage(e: MessageEvent) {
      // Only the frame this page made, never another window or frame; its origin is "null" (opaque), so the source is the check.
      if (!frame.current || e.source !== frame.current.contentWindow || loads.current > 1) return;
      const m = e.data as Msg;
      if (m?.jsonrpc !== "2.0") return;
      // The view's answer to a question this host asked it (ui/flush): hand it to the one waiting on it.
      if (m.id !== undefined && !m.method) { questions.current.get(String(m.id))?.(m as { result?: unknown; error?: { message?: string } }); return; }
      if (m.method === "ui/initialize") {
        started.current = true;
        flushable.current = (m.params as { appCapabilities?: { flush?: unknown } } | undefined)?.appCapabilities?.flush === true;
        navigable.current = (m.params as { appCapabilities?: { navigate?: unknown } } | undefined)?.appCapabilities?.navigate === true;
        // `teammates`: each teammate's key and current name (an owner may rename one), for a view that speaks of its own.
        const teammates = await names();
        if (!live || e.source !== frame.current?.contentWindow || loads.current > 1) return;
        return answer(m, { result: { protocolVersion: PROTOCOL, hostInfo: { name: "AidenHQ board", version: "1" }, hostCapabilities: { serverTools: {} }, hostContext: { ...hostContext(frame.current), teammates, route: subNow.current ?? "", origin: window.location.origin } } });
      }
      if (m.method === "ui/notifications/size-changed" && typeof m.params?.height === "number") {
        setHeight(Math.min(4000, Math.max(160, Math.ceil(m.params.height))));
        // The frame's own height moved, so the part of it the board shows may have too (a shorter page, more of it in sight): send
        // the slice again once the new height is laid out, or an open picker keeps placing against the old one.
        const again = () => requestAnimationFrame(() => restyle());
        again();
        return;
      }
      // A link the view asks to open: http(s) only, in a new tab the page can't reach back from.
      // The page moves its own place in the address (a tab, an open sheet): one history entry each, so Back undoes it. Only a page that said it navigates.
      if (m.method === "ui/navigate") {
        const route = m.params?.route;
        if (!navigable.current || typeof route !== "string" || !/^[\w./-]{0,220}$/.test(route) || route.includes("..")) return answer(m, { error: { code: -32602, message: "a route is path segments" } });
        const to = `#/team/m/${id}${route ? `/${route}` : ""}`;
        if (window.location.hash !== to) window.location.hash = to;
        return answer(m, { result: {} });
      }
      if (m.method === "ui/open-link") {
        const url = typeof m.params?.url === "string" && URL.canParse(m.params.url) ? new URL(m.params.url) : null;
        if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return answer(m, { error: { code: -32602, message: "only http and https links open" } });
        window.open(url.href, "_blank", "noopener,noreferrer");
        return answer(m, { result: {} });
      }
      // A message the view asks to send (MCP Apps ui/message): Ask Aiden opens with its text ready, the owner sends it.
      if (m.method === "ui/message") {
        const content = m.params?.content;
        const text = Array.isArray(content) ? (content as { type?: string; text?: unknown }[]).find((c) => c?.type === "text")?.text : undefined;
        if (typeof text !== "string" || !text.trim()) return answer(m, { error: { code: -32602, message: "a message has text" } });
        // An unsent message already in Ask Aiden stays: the view's text goes after it.
        let prior = "";
        try { prior = localStorage.getItem("draft:ask") ?? ""; } catch { /* ignore: no storage: nothing to keep */ }
        openAsk({ text: (prior.trim() ? `${prior.trimEnd()}\n\n${text}` : text).slice(0, 4000) });
        return answer(m, { result: {} });
      }
      if (m.method !== "tools/call") return; // ui/notifications/initialized needs nothing; anything else isn't offered
      // The calls run side by side, each numbered as it arrives: a proposal counts only if no later call's proposal has landed, so the
      // newest edit wins however the answers are ordered, and a Save waits for every call, answer applied, before it sends.
      const seq = ++calls.current;
      const name = String(m.params?.name ?? "");
      const work = (async () => {
        const res = (await api.viewCall(id!, name, m.params?.arguments).catch((err: Error) => {
          if (err instanceof SignInRequired) onSignIn();
          return { error: { code: -32000, message: err.message } };
        })) as { result?: unknown; error?: { code?: number; message?: string } };
        // A settings change the tool proposed: shown on the bar below, saved only by the owner's click (/save checks it). A newer
        // call that failed clears a proposal its own tool made, so the bar never holds values the draft on screen has left behind.
        const changes = (res.result as { structuredContent?: { _aidenhq?: { settings_change?: unknown } } } | undefined)?.structuredContent?._aidenhq?.settings_change;
        // A refusal comes either as a JSON-RPC error or, from the module itself, as a result with isError. Record it here, inside the
        // promise Save awaits, so Save can't check the old sequence before the refusal lands.
        const failed = !!res.error || !!(res.result as { isError?: unknown } | undefined)?.isError;
        if (failed && (refused.current.get(name) ?? 0) < seq) refused.current.set(name, seq);
        if (live && Array.isArray(changes) && seq > proposedSeq.current) {
          proposedSeq.current = seq;
          // An explicit empty proposal (every edit put back) clears the bar.
          if (changes.length) { newest.current = { changes: changes as Proposal["changes"] }; setProposal(newest.current); setSaid(""); } else { newest.current = null; setProposal(null); }
        }
        return res;
      })();
      inflight.current.add(work);
      const r = await work.finally(() => inflight.current.delete(work));
      if (live && loads.current <= 1) answer(m, r.error ? { error: { code: r.error.code ?? -32000, message: String(r.error.message ?? "failed") } } : { result: r.result });
    }
    window.addEventListener("message", onMessage);
    return () => (live = false, window.removeEventListener("message", onMessage), dark.removeEventListener("change", restyle), unTheme(), box?.removeEventListener("scroll", moved), window.removeEventListener("scroll", moved), window.removeEventListener("resize", moved), window.visualViewport?.removeEventListener("resize", moved), window.visualViewport?.removeEventListener("scroll", moved), cancelAnimationFrame(queued));
  }, [id, onSignIn, attempt]);

  useEffect(() => {
    for (const c of changes) if (IN_FLIGHT.includes(c.stage) && c.items.some((i) => "key" in i && keys.has(i.key))) watched.current.add(c.identifier);
    for (const id of watched.current) {
      const f = changes.find((c) => c.identifier === id);
      if (!f || IN_FLIGHT.includes(f.stage)) continue;
      watched.current.delete(id);
      if (f.stage === "applied") return watched.current.clear(), setSaid(`${id} is live; the page starts over from it.`), newest.current = undefined, setProposal(null), setAttempt((a) => a + 1);
      setSaid(`${id} was not applied (${f.stage})${f.detail ? `: ${f.detail}` : ""}.`);
    }
  }, [changes, proposal]);

  // A proposal that arrives is the next thing to do (Save): bring its bar into view, whatever the page was scrolled to.
  const proposing = proposal !== null;
  useEffect(() => { if (proposing) bar.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }); }, [proposing]);
  if (!page)
    return (
      <Page>
        <PageHeader title="No such page" sub="The module that declared it is off or removed." />
      </Page>
    );
  /** Ask the view to settle its own draft (ui/flush): its debounced edits run and every proposal they queue is answered, so the bar
   *  holds the page's latest value. False on a timeout or a refused answer, and a late answer is ignored: Save must not go on to
   *  file a stale proposal. Only sent to a frame that advertised the capability at ui/initialize. */
  function flushView(): Promise<boolean> {
    const win = frame.current?.contentWindow;
    if (!win) return Promise.resolve(false);
    const id = `flush${++asking.current}`;
    return new Promise((ok) => {
      let timer: ReturnType<typeof setTimeout>;
      const done = (r?: { error?: unknown }) => { clearTimeout(timer); questions.current.delete(id); ok(!r?.error); };
      timer = setTimeout(() => done({ error: true }), 3_000);
      questions.current.set(id, done);
      win.postMessage({ jsonrpc: "2.0", id, method: "ui/flush" }, "*");
    });
  }
  async function save() {
    if (!proposal) return;
    setSaving(true);
    try {
      if (flushable.current && !(await flushView())) return setSaid("Not saved: the page didn't finish preparing its draft. Try Save again.");
      await Promise.allSettled(inflight.current);
      const writes = page?.write_tools;
      if ([...refused.current].some(([name, seq]) => seq > proposedSeq.current && (!writes || writes.includes(name)))) return setSaid("Not saved: the page's latest change was refused. Fix it and press Save again.");
      const latestProposal = newest.current === undefined ? proposal : newest.current;
      if (!latestProposal) return;
      // The flush may have added settings the button was not enabled for: check the filed changes again against the proposal as sent.
      const sent = new Set(latestProposal.changes.map((c) => c.key));
      const filed = await api.settingsChanges().then((x) => x.changes, () => changesNow.current);
      const busy = filed.find((c) => IN_FLIGHT.includes(c.stage) && c.items.some((i) => "key" in i && sent.has(i.key)));
      if (busy) return setSaid(`Not saved: ${busy.identifier} changes the same settings and is still applying. Press Save once it is decided.`);
      // A newer proposal arrived during that read: it was not the one checked.
      if ((newest.current === undefined ? proposal : newest.current) !== latestProposal) return setSaid("Not saved: the page changed its proposal while checking. Press Save again.");
      const r = await api.viewSave(page!.id, latestProposal.changes);
      watched.current.add(r.identifier);
      setSaid(`Saved as ${r.identifier}: the change applies in a moment.`);
    } catch (e) {
      setSaid(`Not saved: ${(e as Error).message}`);
    } finally {
      await refresh(); // even a lost answer may have filed it: the lock then follows it
      setSaving(false);
    }
  }
  return (
    <Page className="module-view">
      <PageHeader title={page.title} />
      {proposal && (
        <div className="mv-proposal" role="region" aria-label="Proposed change" ref={bar}>
          <div className="mv-proposal-text">
            <b>Save this change to {page.module}'s settings?</b>
            {blocking && <p className="mv-said">{blocking.identifier} changes the same settings and is {blocking.stage === "waiting" ? "waiting for approval" : "being applied"}: Save unlocks once it is decided, and it starts the page over from the result.</p>}
            {proposal.changes.map((c) => (
              <pre key={c.key}>
                {c.key} = {JSON.stringify(c.value, null, 2)}
              </pre>
            ))}
          </div>
          <div className="mv-proposal-actions">
            <Button variant="quiet" onClick={() => ((newest.current = undefined, setProposal(null)), setAttempt((a) => a + 1))} /* a discarded edit must not linger in the page: it starts over from what is saved */ disabled={saving}>Discard</Button>
            <Button variant="primary" onClick={() => void save()} disabled={saving || !!blocking}>{saving ? "Saving…" : blocking ? "Applying…" : "Save"}</Button>
          </div>
        </div>
      )}
      {said && <p className="mv-said" role="status">{said}</p>}
      {broken ? (
        <div className="mv-broken" role="alert">
          <p>{broken}</p>
          <Button onClick={() => (setBroken(""), setAttempt((a) => a + 1))}>Try again</Button>
        </div>
      ) : (
        <iframe ref={frame} className="mv-frame" key={`${page.id}-${attempt}`} title={page.title} src={`/api/pages/${page.id}/frame`} sandbox="allow-scripts allow-forms" style={{ height }} onLoad={loaded} />
      )}
      {/* The page's sign-in keys (board.pages secret_maps), the board's own panel: values go to the vault from here, never through the frame. */}
      <SecretMaps page={page.id} reload={attempt} onSignIn={onSignIn} />
    </Page>
  );
}
