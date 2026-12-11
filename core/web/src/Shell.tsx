// The board's frame: a slim top bar with the five doors (Home · Tasks · Agents · Connections · Settings), then Search ⌘K and
// Ask Aiden ⌘J; a door's own pages on its left (on a phone, a strip of chips under the title); the phone's bottom bar with
// its More sheet; and the ⌘K palette that jumps anywhere from what the board already has cached. Navigation only: every
// page is App.tsx's.
import { useEffect, useMemo, useRef, useState } from "react";
import { peek } from "./cache";
import { chatApi } from "./kernel-chat";
import { prefetchView, QUERIES } from "./queries";
import { CATEGORIES } from "./settings-layout";
import { openAsk, useAskOpen } from "./AskAiden";
import type { C, Of } from "./kernel";
import { isTeammate, takesChat, type RosterAgent } from "./kernel-agents";
import type { ModuleRow } from "./kernel-modules";
import { appsApi } from "./modules/apps-platform/apps-api";
import { Face, Kbd } from "./ui";
import { Icon, isIcon, type IconName } from "./ui/icons";
import { THEMES, setTheme, useTheme } from "./ui/theme";
import { Ticker } from "./ui/Ticker";
import { useGlobalKey } from "./ui/keys";
import { usd } from "./format";

type PageRow = Of<typeof C.PageRow>;
type SpendNow = Of<typeof C.SpendNow>;

export type NavView = "home" | "tasks" | "scheduled" | "teammates" | "agents" | "hire" | "modules" | "library" | "costs" | "flow" | "decisions" | "connections" | "settings";
type Item = { name: string; icon: IconName; href: string };

const ITEMS: Record<NavView, Item> = {
  home: { name: "Home", icon: "brief", href: "#/" },
  tasks: { name: "Tasks", icon: "tasks", href: "#/tasks" },
  scheduled: { name: "Scheduled", icon: "calendar", href: "#/tasks/scheduled" },
  teammates: { name: "Teammates", icon: "agents", href: "#/agents" },
  agents: { name: "All agents", icon: "agents", href: "#/agents/all" },
  hire: { name: "Hire", icon: "hire", href: "#/agents/hire" },
  modules: { name: "Modules", icon: "modules", href: "#/agents/modules" },
  library: { name: "Library", icon: "library", href: "#/agents/library" },
  costs: { name: "Costs", icon: "costs", href: "#/agents/costs" },
  flow: { name: "Flow", icon: "flow", href: "#/agents/flow" },
  decisions: { name: "Decisions", icon: "approvals", href: "#/agents/decisions" },
  connections: { name: "Connections", icon: "plug", href: "#/connections" },
  settings: { name: "Settings", icon: "settings", href: "#/settings" },
};
export const hrefOf = (v: NavView) => ITEMS[v].href;

const AGENTS = "Agents";
/** The five doors; a door's groups are its own pages, listed on its left when it has more than one. Settings keeps its own category nav. */
export const SECTIONS: { name: string; groups: { label?: string; views: NavView[] }[] }[] = [
  { name: "Home", groups: [{ views: ["home"] }] },
  // Scheduled is a tab of Tasks (Tasks.tsx TasksTabs), so the door has no sidebar.
  { name: "Tasks", groups: [{ views: ["tasks"] }] },
  {
    name: AGENTS,
    groups: [
      { views: ["teammates", "agents", "hire"] },
      { label: "Add to your team", views: ["modules", "library"] },
      { label: "How it's going", views: ["costs", "flow", "decisions"] },
    ],
  },
  { name: "Connections", groups: [{ views: ["connections"] }] },
  { name: "Settings", groups: [{ views: ["settings"] }] },
];
const viewsOf = (sec: (typeof SECTIONS)[number]) => sec.groups.flatMap((g) => g.views);
/** A module's page (board.pages) lives under Agents. */
const pageHref = (p: { id: string }) => `#/agents/m/${p.id}`;
/** A view's door; a module page's view is "page", under Agents. */
const sectionOf = (view: string) => SECTIONS.find((s) => viewsOf(s).includes(view as NavView) || (view === "page" && s.name === AGENTS) || (view === "scheduled" && s.name === "Tasks"));
const iconOf = (p: PageRow): IconName => (isIcon(p.icon) ? p.icon : "modules");
const byOrder = (pages: PageRow[]) => [...pages].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));

type SideLink = { key: string; name: string; href: string; icon: IconName; on: boolean; view?: NavView };
/**
 * The door's sidebar for `view`: its own pages in their groups, then (Agents only) the enabled modules' pages under
 * "Features". Null when the door has one page, or for Settings (its own category nav).
 */
export function sidebarOf(view: string, pages: PageRow[], page?: string): { label?: string; links: SideLink[] }[] | null {
  const sec = sectionOf(view);
  if (!sec || viewsOf(sec).length < 2) return null;
  const groups = sec.groups.map((g) => ({ label: g.label, links: g.views.map((v): SideLink => ({ key: v, view: v, name: ITEMS[v].name, href: ITEMS[v].href, icon: ITEMS[v].icon, on: view === v })) }));
  if (sec.name !== AGENTS || !pages.length) return groups;
  // TODO(apps-platform E2): Apps returns as the first Features page when the apps platform module serves its page (R11, 3b).
  return [...groups, { label: "Features", links: byOrder(pages).map((p) => ({ key: `m-${p.id}`, name: p.title, href: pageHref(p), icon: iconOf(p), on: view === "page" && page === p.id })) }];
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const paletteKey = isMac ? "⌘K" : "Ctrl K";
export const askKey = isMac ? "⌘J" : "Ctrl J";

/** The chief of staff's face, for Ask Aiden (the roster's front agent; seeded when it isn't loaded yet). */
function AidenFace({ size }: { size: number }) {
  const roster = peek<{ roster: RosterAgent[] }>(QUERIES.roster.key)?.data.roster ?? [];
  const a = roster.find((r) => r.key === "chief-of-staff");
  return <Face seed="chief-of-staff" size={size} label={a?.name ?? "Aiden"} />;
}

export function TopNav({ view, needs, working, onNav, spend, onPalette }: {
  view: string;
  /** Home's badge: the things that need the owner. */
  needs: number;
  /** Agents working now: the Agents door's live dot. */
  working: number;
  onNav: (v: NavView) => void;
  /** Today's model spend against the day limit, on the Agents door. */
  spend: SpendNow | null | undefined;
  onPalette: () => void;
}) {
  const askOpen = useAskOpen();
  const over = !!spend && spend.day.spent >= spend.day.cap;
  return (
    <header className="topnav">
      <a className="tn-brand" href="#/" onClick={(e) => (e.preventDefault(), onNav("home"))} title="AidenHQ">
        <img src="/icon.png" alt="" />
        <span>AidenHQ</span>
      </a>
      <nav className="tn-items" aria-label="Doors">
        {SECTIONS.map((sec) => {
          const on = sectionOf(view) === sec;
          const first = viewsOf(sec)[0]!;
          return (
            <a
              key={sec.name}
              className={`tn-item${on ? " on" : ""}`}
              href={hrefOf(first)}
              aria-current={on ? "page" : undefined}
              onClick={(e) => (e.preventDefault(), onNav(first))}
              onPointerEnter={() => viewsOf(sec).forEach(prefetchView)}
              onFocus={() => viewsOf(sec).forEach(prefetchView)}
            >
              {sec.name}
              {/* A count of zero keeps its space, so the door is the width it will be once Home answers. */}
              {first === "home" && <span className="tn-badge" key={needs} hidden={needs === 0} aria-hidden={needs === 0 || undefined} title={`${needs} thing${needs === 1 ? " needs" : "s need"} you`}>{needs || 0}</span>}
              {sec.name === AGENTS && working > 0 && <span className="tn-live" title={`${working} agent${working === 1 ? "" : "s"} working now`}><i /></span>}
              {sec.name === AGENTS && spend && (
                <span className={`tn-spend${over ? " over" : ""}`} title={`Spent today: ${usd(spend.day.spent)} of ${usd(spend.day.cap)}`}>
                  <Ticker value={spend.day.spent} format={usd} />
                </span>
              )}
            </a>
          );
        })}
      </nav>
      <span className="spacer" />
      <button type="button" className="tn-search" onClick={onPalette} title={`Search and jump (${paletteKey})`}>
        <Icon name="search" />
        <span>Search</span>
        <Kbd>{paletteKey}</Kbd>
      </button>
      <button type="button" className={`tn-ask${askOpen ? " on" : ""}`} aria-expanded={askOpen} aria-controls="ask-aiden" onClick={() => openAsk({ toggle: true })} title={`Ask Aiden (${askKey})`}>
        <AidenFace size={20} />
        <span>Ask Aiden</span>
        <Kbd>{askKey}</Kbd>
      </button>
    </header>
  );
}

/** The open door's pages, on its left (Tasks, Agents with its Features); nothing for a door of one page. */
export function SubNav({ view, onNav, pages, page, go }: { view: string; onNav: (v: NavView) => void; pages: PageRow[]; page?: string; go: (hash: string) => void }) {
  const groups = sidebarOf(view, pages, page);
  if (!groups) return null;
  return (
    <nav className="subnav" aria-label={sectionOf(view)?.name}>
      {groups.map((g, i) => (
        <div key={g.label ?? i} className="sn-group">
          {g.label && <div className="sn-name">{g.label}</div>}
          {g.links.map((l) => (
            <a
              key={l.key}
              className={`sn-item${l.on ? " on" : ""}`}
              href={l.href}
              title={l.name}
              aria-current={l.on ? "page" : undefined}
              onClick={(e) => (e.preventDefault(), l.view ? onNav(l.view) : go(l.href))}
              onPointerEnter={() => l.view && prefetchView(l.view)}
              onFocus={() => l.view && prefetchView(l.view)}
            >
              <Icon name={l.icon} />
              <span className="sn-label">{l.name}</span>
            </a>
          ))}
        </div>
      ))}
    </nav>
  );
}

/** The phone's strip of the open door's own pages (its Features are in More). */
export function PhoneSub({ view, onNav }: { view: string; onNav: (v: NavView) => void }) {
  const sec = sectionOf(view);
  const views = sec ? viewsOf(sec) : [];
  if (views.length < 2) return null;
  return (
    <nav className="phone-sub" aria-label={sec!.name}>
      {views.map((v) => (
        <a key={v} className={view === v ? "on" : ""} href={hrefOf(v)} aria-current={view === v ? "page" : undefined} onClick={(e) => (e.preventDefault(), onNav(v))}>
          {ITEMS[v].name}
        </a>
      ))}
    </nav>
  );
}

/** "GitHub needs reconnecting", or how many do: the line under Connections in More. */
export const reconnectLine = (names: string[]) => (!names.length ? undefined : names.length === 1 ? `${names[0]} needs reconnecting` : `${names.length} connections need reconnecting`);

/** The phone's doors: Home · Tasks · Ask Aiden (centre) · Agents · More (Connections, Settings, Features, the brief and Search). */
export function BottomBar({ view, needs, working, onNav, pages, page, go, reconnect, onPalette }: { view: string; needs: number; working: number; onNav: (v: NavView) => void; pages: PageRow[]; page?: string; go: (hash: string) => void; /** The reconnect line under Connections. */ reconnect?: string; onPalette: () => void }) {
  const [more, setMore] = useState(false);
  const askOpen = useAskOpen();
  const door = sectionOf(view)?.name;
  const inMore = door === "Connections" || door === "Settings";
  const tab = (v: NavView, name: string, icon: IconName, on: boolean, extra?: React.ReactNode) => (
    <a className={`bb-item${on ? " on" : ""}`} href={hrefOf(v)} aria-current={on ? "page" : undefined} onClick={(e) => (e.preventDefault(), setMore(false), onNav(v))}>
      <span className="bb-icon">
        <Icon name={icon} size={20} />
        {extra}
      </span>
      <span>{name}</span>
    </a>
  );
  const link = (key: string, name: string, icon: IconName, href: string, on = false, sub?: string) => (
    <a key={key} className={`sn-item${on ? " on" : ""}`} href={href} aria-current={on ? "page" : undefined} onClick={(e) => (e.preventDefault(), setMore(false), go(href))}>
      <Icon name={icon} />
      <span className="sn-label">
        {name}
        {sub && <span className="bb-sub">{sub}</span>}
      </span>
    </a>
  );
  return (
    <>
      <nav className="bottombar" aria-label="Doors">
        {tab("home", "Home", "brief", door === "Home", needs > 0 && <span className="tn-badge">{needs}</span>)}
        {tab("tasks", "Tasks", "tasks", door === "Tasks")}
        <button type="button" className={`bb-item bb-ask${askOpen ? " on" : ""}`} aria-expanded={askOpen} aria-controls="ask-aiden" onClick={() => (setMore(false), openAsk({ toggle: true }))}>
          <span className="bb-icon">
            <AidenFace size={28} />
          </span>
          <span>Ask Aiden</span>
        </button>
        {tab("teammates", "Agents", "agents", door === AGENTS, working > 0 && <span className="bb-live" />)}
        <button type="button" className={`bb-item${inMore || more ? " on" : ""}`} aria-expanded={more} onClick={() => setMore(!more)}>
          <span className="bb-icon">
            <Icon name="more" size={20} />
          </span>
          <span>More</span>
        </button>
      </nav>
      {more && (
        <div className="bb-sheet-backdrop" onPointerDown={(e) => e.target === e.currentTarget && setMore(false)}>
          <div className="bb-sheet" role="dialog" aria-label="More">
            {link("connections", "Connections", "plug", hrefOf("connections"), door === "Connections", reconnect)}
            {link("settings", "Settings", "settings", hrefOf("settings"), door === "Settings")}
            {pages.length > 0 && (
              <>
                <div className="bb-sep" />
                <h3 className="bb-head">Features</h3>
                <div className="bb-two">{byOrder(pages).map((p) => link(`m-${p.id}`, p.title, iconOf(p), pageHref(p), view === "page" && page === p.id))}</div>
              </>
            )}
            <div className="bb-sep" />
            <div className="bb-two">
              <button type="button" className="sn-item" onClick={() => (setMore(false), onPalette())}>
                <Icon name="search" />
                <span className="sn-label">Search</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

type Entry = { id: string; kind: string; label: string; hint?: string; icon: IconName; run: () => void };
type PaletteEntry = Entry;

/** Characters of `q` in order inside `s`; earlier, tighter and word-start matches score higher. -1: no match. */
function score(s: string, q: string): number {
  if (!q) return 0;
  const t = s.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct * 2 - (direct > 0 && t[direct - 1] !== " " ? 50 : 0);
  let at = -1, gaps = 0;
  for (const c of q) {
    const i = t.indexOf(c, at + 1);
    if (i < 0) return -1;
    if (at >= 0) gaps += i - at - 1;
    at = i;
  }
  return gaps > q.length * 3 ? -1 : 500 - gaps;
}

export function Palette({ open, onClose, go, roster, onNewTask, tasks = [] }: { open: boolean; onClose: () => void; go: (hash: string) => void; roster: RosterAgent[]; onNewTask: () => void; /** Tasks' own entries (My tasks, Delegated). */ tasks?: PaletteEntry[] }) {
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!open) return;
    setQ("");
    setAt(0);
    requestAnimationFrame(() => input.current?.focus());
  }, [open]);
  const theme = useTheme();
  // Earlier conversations, read fresh each time the palette opens (their text is never cached on the device).
  const [earlier, setEarlier] = useState<{ agent: RosterAgent; id: string; title: string }[]>([]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void Promise.all(roster.filter(takesChat).map((a) => chatApi.chats(a.key).then((c) => c.earlier.map((e) => ({ agent: a, id: e.task.id, title: e.task.title })), () => []))).then((rows) => live && setEarlier(rows.flat()));
    return () => void (live = false);
  }, [open, roster]);
  // The apps the apps platform runs, read each time the palette opens (none when that module is off).
  const [apps, setApps] = useState<{ name: string; title?: string }[]>([]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    appsApi.list().then((d) => live && setApps(d.apps), () => live && setApps([]));
    return () => void (live = false);
  }, [open]);
  const entries = useMemo<Entry[]>(() => {
    if (!open) return [];
    const nav = (hash: string) => () => (onClose(), go(hash));
    const modules = peek<{ modules: ModuleRow[] }>(QUERIES.modules.key)?.data.modules ?? [];
    const pages = peek<{ pages: PageRow[] }>(QUERIES.pages.key)?.data.pages ?? [];
    return [
      { id: "ask", kind: "Action", label: "Ask Aiden", hint: askKey, icon: "chat", run: () => (onClose(), openAsk()) },
      { id: "new-task", kind: "Action", label: "New task", icon: "plus", run: () => (onClose(), onNewTask()) },
      ...THEMES.filter(([t]) => t !== theme).map(([t, name]) => ({ id: `theme-${t}`, kind: "Action", label: t === "system" ? "Use system theme" : `Switch to ${name.toLowerCase()} theme`, icon: "palette" as const, run: () => (onClose(), setTheme(t)) })),
      ...tasks.map((t) => ({ ...t, run: () => (onClose(), t.run()) })),
      ...(Object.entries(ITEMS) as [NavView, Item][]).map(([v, i]) => ({ id: `v-${v}`, kind: "Go to", label: i.name, icon: i.icon, run: nav(i.href) })),
      ...byOrder(pages).map((p) => ({ id: `pg-${p.id}`, kind: "Go to", label: p.title, icon: iconOf(p), run: nav(pageHref(p)) })),
      ...CATEGORIES.map((c) => ({ id: `s-${c.key}`, kind: "Settings", label: c.name, icon: "settings" as const, run: nav(`#/settings/${c.key}`) })),
      ...roster.filter(isTeammate).map((a) => ({ id: `a-${a.key}`, kind: "Teammate", label: `${a.name} · ${a.teammate!.job}`, icon: "agents" as const, run: nav(`#/agents/t/${a.key}`) })),
      ...roster.filter((a) => !isTeammate(a)).map((a) => ({ id: `a-${a.key}`, kind: "Agent", label: a.name, icon: "agents" as const, run: nav(`#/agents/all/${a.key}`) })),
      ...earlier.map((c) => ({ id: `chat-${c.id}`, kind: "Chat", label: c.title, hint: c.agent.name, icon: "chat" as const, run: nav(`#/agents/t/${c.agent.key}/c/${c.id}`) })),
      ...apps.map((a) => ({ id: `app-${a.name}`, kind: "App", label: a.title || a.name, icon: "apps" as const, run: nav(`#/agents/m/apps/${a.name}`) })),
      ...modules.map((m) => ({ id: `m-${m.name}`, kind: "Module", label: m.title || m.name, hint: m.description, icon: "modules" as const, run: nav(`#/agents/modules/${m.name}`) })),
      { id: "help", kind: "Go to", label: "Keyboard shortcuts", icon: "help", run: nav("#/help") },
    ];
  }, [open, roster, earlier, apps, go, onClose, onNewTask, tasks, theme]);

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t) return entries.filter((e) => e.kind !== "Module" && e.kind !== "Settings" && !e.id.startsWith("theme-")).slice(0, 14);
    return entries
      .map((e) => ({ e, s: Math.max(score(e.label, t), score(e.hint ?? "", t) - 300, e.kind.toLowerCase().startsWith(t) ? 100 : -1) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 30)
      .map((x) => x.e);
  }, [entries, q]);
  useEffect(() => setAt(0), [q]);
  useEffect(() => list.current?.querySelector<HTMLElement>(`[data-i="${at}"]`)?.scrollIntoView({ block: "nearest" }), [at]);
  // Escape closes the palette wherever focus is in it, before the layers under it hear the press.
  useGlobalKey((e) => e.key === "Escape" && (e.preventDefault(), onClose()), open, { on: "document", capture: true });

  if (!open) return null;
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") return e.preventDefault(), setAt((i) => Math.min(shown.length - 1, i + 1));
    if (e.key === "ArrowUp") return e.preventDefault(), setAt((i) => Math.max(0, i - 1));
    if (e.key === "Enter") return e.preventDefault(), shown[at]?.run();
  };
  return (
    <div className="palette-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Search and jump">
        <div className="palette-input">
          <Icon name="search" />
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
            placeholder="Jump to a page, teammate, chat or module…"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={shown[at] ? `pal-${shown[at].id}` : undefined}
          />
          <kbd>Esc</kbd>
        </div>
        <ul className="palette-list" id="palette-list" role="listbox" ref={list}>
          {shown.map((e, i) => (
            <li key={e.id} id={`pal-${e.id}`} data-i={i} role="option" aria-selected={i === at} className={i === at ? "on" : ""} onPointerMove={() => setAt(i)} onClick={e.run}>
              <Icon name={e.icon} />
              <span className="pal-label">{e.label}</span>
              {e.hint && <span className="pal-hint">{e.hint}</span>}
              <span className="pal-kind">{e.kind}</span>
            </li>
          ))}
          {!shown.length && <li className="palette-empty">Nothing matches “{q}”.</li>}
        </ul>
      </div>
    </div>
  );
}

