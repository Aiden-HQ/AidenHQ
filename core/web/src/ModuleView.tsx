// A module's Fleet page (board.pages): the module's own view (an MCP Apps resource) in a sandboxed frame, and this host's half of
// the MCP Apps bridge (modelcontextprotocol/ext-apps, 2026-01-26) over postMessage. The frame is an opaque origin with no network
// (the board serves it with a sandbox CSP), so everything it does goes through here: its tool calls go to the board's
// /api/pages/<page>/tools/<tool> (the kernel lets through only the tools its page declares), and a setting it proposes is saved only by
// the owner's own click on the bar below the frame. Docs: docs/design/board-ui.md "Modules".
import { useEffect, useRef, useState } from "react";
import { HttpStatusError } from "./kernel";
import { agentsApi, takesChat } from "./kernel-agents";
import { modulesApi, type PageRow } from "./kernel-modules";
import { settingsApi } from "./kernel-settings";
import { SavedReceipt, useLiveSave } from "./live-save";
import { SecretMaps } from "./SecretMaps";
import { agentOfPage } from "./Shell";
import { useQuery } from "./cache";
import { QUERIES } from "./queries";
import { Button, Page, PageHeader } from "./ui";
import { onThemeChange, resolvedTheme } from "./ui/theme";
import { openAsk } from "./AskAiden";
import { providerApi } from "./kernel-provider";
import { fits } from "./shared/model-catalog";
import "./modules.css";
import { errText, isRecord } from "./util.js";

const PROTOCOL = "2026-01-26";
type Params = { appCapabilities?: { flush?: unknown; navigate?: unknown }; height?: unknown; route?: unknown; url?: unknown; content?: unknown; name?: unknown; arguments?: Record<string, unknown> };
type Msg = { jsonrpc?: string; id?: string | number; method?: string; params?: Params; result?: unknown; error?: { message?: string } };
type Proposal = { changes: { key: string; value: unknown }[] };
/** A tool's proposed settings change as the bar shows it: the settings it names and the values it wants. */
const proposalOf = (items: unknown[]): Proposal["changes"] =>
  items.flatMap((x) => (typeof x === "object" && x !== null && "key" in x && typeof x.key === "string" ? [{ key: x.key, value: "value" in x ? x.value : null }] : []));
const plain = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
/** What the kernel's page route answers (the tool's structured answer, or its text) as the MCP CallToolResult the frame's kit reads. */
const ENVELOPE_KEYS = new Set(["content", "structuredContent", "isError", "_meta"]);
const PART_TYPES = new Set(["text", "image", "audio", "resource", "resource_link"]);
/** An upstream MCP CallToolResult: MCP part types in `content`, a structured answer or an error flag, and no other keys. A tool's own data with a `content` field is not one. */
const isEnvelope = (v: unknown): boolean =>
  isRecord(v) && Array.isArray(v.content)
  && v.content.every((c: unknown) => isRecord(c) && PART_TYPES.has(String(c.type)))
  && ("structuredContent" in v || "isError" in v || v.content.length > 0) && Object.keys(v).every((k) => ENVELOPE_KEYS.has(k));
const callResult = (v: unknown) =>
  isEnvelope(v)
    ? v
    : { content: [{ type: "text", text: plain(v) }], ...(typeof v === "object" && v !== null && !Array.isArray(v) ? { structuredContent: v } : {}) };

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
function visibleSlice(frame: { top: number; height: number; width: number }, box: { top: number; bottom: number }, vv?: { offsetTop: number; height: number } | null): { top: number; height: number; width: number } {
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

export function ModuleView({ page, sub }: { page: PageRow | undefined; /** The part of the address after the page's own (#/agents/m/<id>/<sub>): handed to the view in its host context. */ sub?: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(480);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const team = useQuery(QUERIES.roster);
  // The agent this page opens from, named above it.
  const owner = page && agentOfPage(page, team.data?.roster ?? []);
  const proposalRef = useRef(proposal);
  proposalRef.current = proposal;
  // The view's tool calls still on their way, and the newest proposal one of them brought: Save waits for the first and sends the second,
  // so a Save pressed right after the last keystroke carries it.
  const inflight = useRef(new Set<Promise<unknown>>());
  const newest = useRef<Proposal | null | undefined>(undefined);
  const calls = useRef(0);
  const proposedSeq = useRef(0);
  // Each tool's newest refused call, by name, recorded as it lands inside the call Save awaits. If a refusal landed after the
  // newest accepted proposal, Save must not file that earlier one (the page's latest edit was refused), so flush is no proof the
  // draft is whole.
  const refused = useRef(new Map<string, number>());
  // The tools that have proposed a settings change: only their refusals stop a Save (a failed read elsewhere on the page doesn't).
  const proposers = useRef(new Set<string>());
  // The view's question round-trips (ui/flush): numbered apart from the calls, answered by the frame's own message listener.
  // `flushable`: this frame said at ui/initialize that its kit answers ui/flush. An older page kit says nothing, and keeps Save's
  // old path (no request, no wait); a page that said yes but doesn't answer leaves the draft unsaved rather than saving a stale one.
  const asking = useRef(0);
  const flushable = useRef(false);
  // The setting revisions the page showed: read when the frame starts, so a Save is made on them and the kernel refuses it (stale_base,
  // "Changed elsewhere") if another tab changed a setting since, instead of overwriting that change with one read at Save time.
  const basis = useRef<Promise<Map<string, number>> | undefined>(undefined);
  // The revisions the page's settings stood at: kept for the Save, and dropped when the read fails so the next Save reads again.
  const readBasis = (m: string, p?: string) => {
    const read = settingsApi.read(m, p).then((r) => new Map(r.rows.flatMap((x) => (x.subject.kind === "setting" ? [[x.subject.key, x.rev] as const] : []))));
    basis.current = read;
    read.catch(() => void (basis.current === read && (basis.current = undefined)));
    return read;
  };
  // A page that keeps its place in the address (appCapabilities.navigate) is told of a route change in place; any other page starts over from it.
  const navigable = useRef(false);
  const subNow = useRef(sub);
  const seenSub = useRef(sub);
  const questions = useRef(new Map<string, (r: { result?: unknown; error?: { message?: string } }) => void>());
  const bar = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState("");
  // After an Undo the page starts over from the live settings (and their revisions); a proposal still on the bar (a save that
  // failed or is finishing) keeps the page as it is, and a successful save restarts it below.
  const saver = useLiveSave(() => void (newest.current === undefined && !proposalRef.current && setAttempt((a) => a + 1)));
  // The bar names each setting by its title.
  const [titles, setTitles] = useState<Record<string, string>>({});
  const module = page?.module;
  useEffect(() => {
    if (module) void settingsApi.read(module, id).then((r) => setTitles(Object.fromEntries(r.rows.flatMap((x) => (x.subject.kind === "setting" && x.decl ? [[x.subject.key, x.decl.title]] : [])))), () => {});
  }, [module]);
  // Saved from the bar, the page starts over from the live settings (a save is live at once; Undo is on the receipt).
  const [attempt, setAttempt] = useState(0);
  const [broken, setBroken] = useState("");
  const loads = useRef(0);
  const started = useRef(false);
  const id = page?.id;
  const roster = useRef<Promise<Record<string, string>> | undefined>(undefined);
  const names = () => (roster.current ??= Promise.race([agentsApi.read().then((r) => Object.fromEntries(r.roster.filter(takesChat).map((a) => [a.key, a.name])), () => ({})), new Promise<Record<string, string>>((ok) => setTimeout(() => ok({}), 1500))]));
  useEffect(() => {
    loads.current = 0;
    started.current = false;
    flushable.current = false;
    navigable.current = false;
    basis.current = undefined;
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
    setTimeout(() => frame.current === at && !started.current && setBroken("The page didn't start: it may be restarting or off."), 8_000);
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
      const m = e.data as Msg; // as: a message from the frame, read field by field below
      if (m?.jsonrpc !== "2.0") return;
      // The view's answer to a question this host asked it (ui/flush): hand it to the one waiting on it.
      if (m.id !== undefined && !m.method) { questions.current.get(String(m.id))?.(m); return; }
      if (m.method === "ui/initialize") {
        started.current = true;
        flushable.current = m.params?.appCapabilities?.flush === true;
        navigable.current = m.params?.appCapabilities?.navigate === true;
        if (module && !basis.current) {
          readBasis(module, id).catch(() => {});
        }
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
        const to = `#/agents/m/${id}${route ? `/${route}` : ""}`;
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
        const part: unknown = Array.isArray(content) ? content.find((c: unknown) => isRecord(c) && c.type === "text") : undefined;
        const text = isRecord(part) ? part.text : undefined;
        if (typeof text !== "string" || !text.trim()) return answer(m, { error: { code: -32602, message: "a message has text" } });
        // Aiden's composer appends it to the unsent draft it already holds (AskAiden's seed).
        openAsk({ text: text.slice(0, 4000) });
        return answer(m, { result: {} });
      }
      // The model catalog a page's picker lists (the board's own /api/models read, as ModelPicker's): the models that call tools, which every
      // module's agent and review runs need, and only while OpenRouter is the active provider (module model ids are OpenRouter's, as a routine's
      // are). Read afresh, so a provider switch is never answered from a kept list; [] when it can't be read, and the picker then offers its own models.
      if (m.method === "aidenhq/models") {
        const models = await providerApi.models().then((r) => (r.provider === "openrouter" ? r.models.filter((x) => fits(x, { tools: true })) : []), () => []);
        if (live && loads.current <= 1) answer(m, { result: { models } });
        return;
      }
      if (m.method !== "tools/call") return; // ui/notifications/initialized needs nothing; anything else isn't offered
      // The calls run side by side, each numbered as it arrives: a proposal counts only if no later call's proposal has landed, so the
      // newest edit wins however the answers are ordered, and a Save waits for every call, answer applied, before it sends.
      const seq = ++calls.current;
      const name = String(m.params?.name ?? "");
      const work = (async () => {
        // A refusal (a declared-tools check, a module that failed) reads as the JSON-RPC error the frame expects.
        let res: { result?: unknown; proposal?: unknown[]; error?: { code?: number; message?: string } };
        try {
          res = await modulesApi.tool(id!, name, m.params?.arguments ?? {}, `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`);
        } catch (err) {
          res = { error: { code: -32000, message: err instanceof HttpStatusError ? err.body.why : errText(err) } };
        }
        // A settings change the tool proposed: shown on the bar below, saved only by the owner's click. A newer call that failed
        // clears a proposal its own tool made, so the bar never holds values the draft on screen has left behind.
        const changes = res.proposal;
        // A refusal comes either as an error or, from the module itself, as a result with isError. Record it here, inside the
        // promise Save awaits, so Save can't check the old sequence before the refusal lands.
        const failed = !!res.error || (isRecord(res.result) && !!res.result.isError);
        if (failed && (refused.current.get(name) ?? 0) < seq) refused.current.set(name, seq);
        if (Array.isArray(changes)) proposers.current.add(name);
        if (live && Array.isArray(changes) && seq > proposedSeq.current) {
          proposedSeq.current = seq;
          // An explicit empty proposal (every edit put back) clears the bar.
          const list = proposalOf(changes);
          if (list.length) { newest.current = { changes: list }; setProposal(newest.current); setSaid(""); } else { newest.current = null; setProposal(null); }
        }
        return res;
      })();
      inflight.current.add(work);
      const r = await work.finally(() => inflight.current.delete(work));
      if (live && loads.current <= 1) answer(m, r.error ? { error: { code: r.error.code ?? -32000, message: String(r.error.message ?? "failed") } } : { result: callResult(r.result) });
    }
    window.addEventListener("message", onMessage);
    return () => (live = false, window.removeEventListener("message", onMessage), dark.removeEventListener("change", restyle), unTheme(), box?.removeEventListener("scroll", moved), window.removeEventListener("scroll", moved), window.removeEventListener("resize", moved), window.visualViewport?.removeEventListener("resize", moved), window.visualViewport?.removeEventListener("scroll", moved), cancelAnimationFrame(queued));
  }, [id, attempt]);

  // A proposal that arrives is the next thing to do (Save): bring its bar into view, whatever the page was scrolled to.
  const proposing = proposal !== null;
  useEffect(() => { if (proposing) bar.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }); }, [proposing]);
  if (!page)
    return (
      <Page>
        <PageHeader title="No such page" sub="What brought it is off or removed." />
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
    setSaid("");
    try {
      if (flushable.current && !(await flushView())) return setSaid("Not saved: the page didn't finish preparing its draft. Try Save again.");
      await Promise.allSettled(inflight.current);
      if ([...refused.current].some(([tool, seq]) => proposers.current.has(tool) && seq > proposedSeq.current)) return setSaid("Not saved: the page's latest change was refused. Fix it and press Save again.");
      const latestProposal = newest.current === undefined ? proposal : newest.current;
      if (!latestProposal) return;
      // Each key on the revision the page showed it at (read when it started); only the proposal's own keys are sent (the kernel limits them to this page's).
      const rows = await (basis.current ?? readBasis(page!.module, page!.id));
      const changes = latestProposal.changes.map((c) => ({ subject: { kind: "setting" as const, key: c.key }, value: c.value, base: rows.get(c.key) ?? 0 }));
      // A newer proposal arrived during that read: it was not the one sent.
      if ((newest.current === undefined ? proposal : newest.current) !== latestProposal) return setSaid("Not saved: the page changed its proposal while saving. Press Save again.");
      if (await saver.save(changes, page!.id)) {
        newest.current = undefined;
        setProposal(null);
        setAttempt((a) => a + 1);
      }
    } catch (e) {
      setSaid(`Not saved: ${errText(e)}`);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Page className="module-view">
      <PageHeader crumb={owner && <><a href="#/agents">Your team</a> / <a href={`#/agents/t/${owner.key}`}>{owner.name}</a></>} title={page.title} />
      {proposal && (
        <div className="mv-proposal" role="region" aria-label="Proposed change" ref={bar}>
          <div className="mv-proposal-text">
            <b>Save this change to {page.module}'s settings?</b>
            {proposal.changes.map((c) => (
              <div key={c.key} className="mv-change">
                <span>{titles[c.key] ?? c.key}</span>
                <pre>{plain(c.value)}</pre>
              </div>
            ))}
          </div>
          <div className="mv-proposal-actions">
            <Button variant="quiet" onClick={() => ((newest.current = undefined, setProposal(null)), setAttempt((a) => a + 1))} /* a discarded edit must not linger in the page: it starts over from what is saved */ disabled={saving}>Discard</Button>
            <Button variant="primary" onClick={() => void save()} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </div>
      )}
      {said && <p className="mv-said" role="status">{said}</p>}
      <SavedReceipt live={saver} />
      {broken ? (
        <div className="mv-broken" role="alert">
          <p>{broken}</p>
          <Button onClick={() => (setBroken(""), setAttempt((a) => a + 1))}>Try again</Button>
        </div>
      ) : (
        <iframe ref={frame} className="mv-frame" key={`${page.id}-${attempt}`} title={page.title} inert={saving} src={`/api/pages/${page.id}/frame`} sandbox="allow-scripts allow-forms" style={{ height }} onLoad={loaded} />
      )}
      {/* The page's sign-in keys (board.pages secret_maps), the board's own panel: values go to the vault from here, never through the frame. */}
      <SecretMaps page={page.id} reload={attempt} />
    </Page>
  );
}
