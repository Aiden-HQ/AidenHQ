import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { ErrorBoundary } from "./ErrorBoundary";
import { Invite } from "./Invite";
import { PasswordReset } from "./PasswordReset";
import { Consent, SignIn } from "./SignIn";
import { RecoveryStep } from "./RecoveryCode";
import { clearCache, clearSession, setAccount, useQuery } from "./cache";
import { listen } from "./events";
import { FreshnessStrip } from "./FreshnessStrip";
import { isSignedOut, onSignedOut, reconnecting, type C, type Of } from "./kernel";
import { QUERIES, useHome } from "./queries";
import { BriefDrawer } from "./Brief";
import { bootedBuild, recheckBuild } from "./build-check";
import { AskAiden, closeAsk, toggleAsk } from "./AskAiden";
import { PoweredBy } from "./components";
import { ReconnectBanner } from "./ReconnectBanner";
import { TaskPage } from "./Drawer";
import { SetupFlow } from "./SetupFlow";
import { setTimeFormat, useMobile } from "./util";
import { go } from "./route";
import { dismissToast, useToasts } from "./toast";
import { isTyping, overlayOpen, useGlobalKey } from "./ui/keys";
import { setAppHosts } from "./markdown";
import { BottomBar, Palette, PhoneSub, SubNav, TopNav, reconnectLine } from "./Shell";
import { PageLoading, RunPage, navOf, parseRoute, renderPage, titleOf, viewOf, type NavView, type Route, type View } from "./pages";
import { useTasks } from "./tasks-state";
import { Icon } from "./ui/icons";
import { Banner, Button, EmptyState } from "./ui";
import { accountApi } from "./kernel-account";
import { keepDeviceKey } from "./phone";
import "./shell.css";

type SessionView = Of<typeof C.SessionView>;

/** A signed-in member on the owner's Board: Sign out is the one way on (the session ends once the kernel confirmed it). */
function NotOwner({ name }: { name: string }) {
  const [error, setError] = useState("");
  const signOut = () =>
    void accountApi.signOut().then(
      () => (clearSession(), location.reload()),
      (e: Error) => setError(`Sign-out didn't finish: ${e.message}. Try again.`),
    );
  return (
    <div className="splash">
      <EmptyState action={<Button variant="primary" onClick={signOut}>Sign out</Button>}>
        This Board is for the owner. {name ? `You're signed in as ${name}.` : "You're signed in with a member account."}
        {error && <><br />{error}</>}
      </EmptyState>
    </div>
  );
}

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function App() {
  // The session ended: Sign in replaces the whole board, so no view is left to ask the kernel again (a sign-in reloads the page).
  const signedOut = useSyncExternalStore(onSignedOut, isSignedOut);
  // The cache belonged to the account that was signed in.
  useEffect(() => void (signedOut && clearCache()), [signedOut]);
  const [route, setRoute] = useState<Route>(parseRoute);
  const [view, setViewState] = useState<View>(() => viewOf(route) ?? "home");
  const viewRef = useRef(view);
  viewRef.current = view;
  /** The last address that wasn't an overlay: closing a task, a run or help goes back there (never history.back(),
   * which would leave the board when the overlay came from a Telegram or Slack link). */
  const underHash = useRef(viewOf(route) ? location.hash || "#/" : "#/");
  const closeOverlay = useCallback(() => go(underHash.current), []);
  /** The page under an overlay: the last route that is a page, so a task opened from a teammate's chat keeps that chat mounted. */
  const pageRef = useRef<Route>(viewOf(route) ? route : { kind: "home" });
  if (viewOf(route)) pageRef.current = route;
  /** Shows view `v` (and `next`, the route that led there, in the same commit, so no in-between page is drawn). */
  const setView = useCallback((v: View, next?: Route) => {
    const commit = () => {
      if (next) setRoute(next);
      setViewState(v);
    };
    // A new page cross-fades in (the View Transitions API, where the browser has it; never with reduced motion).
    if (v !== viewRef.current && document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      viewRef.current = v;
      document.startViewTransition(() => flushSync(commit));
    } else commit();
  }, []);
  useEffect(() => {
    const hash = () => {
      const r = parseRoute();
      // A page's address shows that page; an overlay's keeps the page under it.
      const v = viewOf(r);
      if (v) {
        underHash.current = location.hash || "#/";
        setView(v, r);
      } else setRoute(r);
      // A task opens inside .app-main, under Ask Aiden's panel; and below 1000px Ask Aiden is a full-screen sheet.
      if (r.kind === "task" || matchMedia("(max-width: 1000px)").matches) closeAsk();
    };
    hash();
    window.addEventListener("hashchange", hash);
    return () => {
      window.removeEventListener("hashchange", hash);
    };
  }, []);

  if (route.kind === "consent") return <Consent />;
  if (route.kind === "invite") return <Invite code={route.code} />;
  if (route.kind === "reset") return <PasswordReset code={route.code} />;
  if (signedOut || route.kind === "sign-in") return <SignIn />;
  return <Frame route={route} view={view} page={pageRef.current} closeOverlay={closeOverlay} />;
}

/** The signed-in board: every read the frame makes lives here, so signing out (App) unmounts them all. */
function Frame({ route, view, page, closeOverlay }: { route: Route; view: View; page: Route; closeOverlay: () => void }) {
  const sessionQ = useQuery(QUERIES.session);
  const reconnectingNow = useSyncExternalStore(reconnecting.subscribe, reconnecting.get);
  // Live updates for every read the frame's views show.
  useEffect(listen, []);
  // Held in state: adopting the account (setAccount below) can clear the cache entry it came from.
  const [session, setSession] = useState<SessionView | null>(null);
  // The account whose device cache is in use (set once the session has been checked against it): nothing cached shows before that.
  const [adopted, setAdopted] = useState<string | null>(null);
  useEffect(() => void (sessionQ.data && setSession(sessionQ.data)), [sessionQ.data]);
  // Home's badge: the one Home entry Home itself reads (one event, one server build), refetched on Home's events.
  const homeQ = useHome();
  const needsCount = homeQ.count;
  // A deploy landed while this tab was open: the session read names the server's build.
  const [booted] = useState(bootedBuild);
  const reloadSession = sessionQ.reload;
  useEffect(() => recheckBuild(reloadSession), [reloadSession]);
  const newBuild = !!booted && !!sessionQ.data?.build && sessionQ.data.build !== booted;
  const reconnectQ = useQuery(QUERIES.reconnect);
  const toasts = useToasts();
  // The palette's New task: Tasks opens its dialog and clears this.
  const [creating, setCreating] = useState(false);
  const mobile = useMobile();
  const [palette, setPalette] = useState(false);
  const closePalette = useCallback(() => setPalette(false), []);
  const newTask = useCallback(() => (go("#/tasks"), setCreating(true)), []);
  // ⌘K / Ctrl K opens the palette and ⌘J / Ctrl J toggles Ask Aiden, from anywhere, typing included. A dialog, menu or sheet keeps
  // the palette from opening behind it.
  useGlobalKey((e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "k") e.preventDefault();
    if (k === "k" && (palette || !overlayOpen(".drawer-backdrop"))) setPalette((o) => !o);
    if (k === "j") (e.preventDefault(), toggleAsk());
  });

  // Tasks' board and writes: the Tasks page, the task page and Home's "Your day" read the one copy.
  const tasks = useTasks();
  // One board read for the whole frame (tasks-state.ts refreshes it on task and fleet events): Tasks, Home's day, the Agents door's
  // live dot.
  const board = tasks.board;
  setTimeFormat(board?.timeFormat);
  setAppHosts(board?.appHosts ?? {});

  // The cache (cache.ts) belongs to the signed-in account; adopting another account empties it, so the board is read again.
  const reloadBoard = tasks.reload;
  useEffect(() => {
    if (!session) return;
    setAccount(session.role === "owner" ? session.user : null);
    setAdopted(session.user);
    void reloadBoard();
    // ignore: a phone without its key still gets notifications, only without Approve and Reject; the next start tries again
    if (session.role === "owner") void keepDeviceKey().catch(() => {});
  }, [session, reloadBoard]);

  // The board's global keys; each page's own keys are its own (Tasks' map is task-keys.ts). The overlays a route opens (help, a run, the
  // task page) are drawers Escape closes here; any other layer over them keeps the keys.
  useGlobalKey((e) => {
    if (overlayOpen(".drawer-backdrop")) return;
    const el = e.target;
    const typing = isTyping(el);
    if (e.key === "Escape") {
      // A pane (Home's detail, Ask Aiden, the task page) already took this press.
      if (e.defaultPrevented) return;
      if (typing) return el instanceof HTMLElement ? el.blur() : undefined;
      if (!viewOf(route)) return closeOverlay();
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey || !viewOf(route)) return;
    if (e.key === "b" && homeQ.data?.brief) return go("#/brief");
    if (e.key === "?") return go("#/help");
    // On Tasks A assigns (task-keys.ts); elsewhere it opens Agents.
    if (e.key === "a" && view !== "tasks") return go("#/agents");
  });

  // Every hook runs before the early returns below (React needs the same hooks on every render).
  const pagesQ = useQuery(QUERIES.pages);
  const rosterQ = useQuery(QUERIES.roster);
  const pages = pagesQ.data?.pages ?? [];

  // A member's session is real but the Board is the owner's: the kernel answers its reads 403 not_owner, so say so (never a connectivity splash).
  if (session?.role === "member") return <NotOwner name={session.name} />;
  // Nothing of the board shows before the session is confirmed: a cached copy may be another account's or a revoked one's. The frame then
  // paints at once: the board's inventory (Tasks, the door's live dot) fills in when it lands, from this device's copy first.
  const unreachable = session ? null : sessionQ.error;
  if (!session || adopted !== session.user)
    return unreachable ? (
      <div className="splash">
        Can't reach the board: {unreachable}
        <Button onClick={() => (void reloadSession(), void reloadBoard())}>Try again</Button>
      </div>
    ) : reconnectingNow ? (
      <div className="splash" role="status">Reconnecting…</div>
    ) : (
      <div className={`app boot${mobile ? " mobile" : ""}`} aria-busy="true" aria-label="Loading">
        {!mobile && <div className="topnav" />}
        <div className="app-main" />
      </div>
    );

  // An owner who signs in through the company's identity provider saves a recovery code before the board: a backup opens with it.
  if (session.recoveryNeeded) return <RecoveryStep onDone={() => void reloadSession()} />;
  // Every section has its own address, so the hash and the page never disagree (a click on the page already shown is a no-op).
  const nav = (v: NavView) => go(navOf(v).href);
  // A settings category open on a phone takes the whole screen (back arrow to the list).
  const fullPhone = mobile && view === "settings" && route.kind === "settings" && route.cat !== null;
  // So does a chat: its own header has back, the agent, search and the rest behind "…".
  const chatPhone = mobile && page.kind === "teammate";
  return (
    <div className={`app${mobile ? " mobile" : ""}`}>
      {!mobile && (
        <TopNav
          view={view}
          needs={needsCount}
          working={board?.agentsActive ?? 0}
          onNav={nav}
          onPalette={() => setPalette(true)}
        />
      )}
      <div className="app-row">
      {!mobile && <SubNav view={view} onNav={nav} pages={pages} roster={rosterQ.data?.roster ?? []} page={route.kind === "page" ? route.id : undefined} />}
      <div className="app-main">
      {mobile && (
        <header className="topbar" hidden={fullPhone || chatPhone}>
          <a className="brand" href="#/">
            <img src="/icon.png" alt="" />
          </a>
          <span className="topbar-title">{titleOf(view)}</span>
          <div className="topbar-tools">
            <button type="button" className="icon-btn" onClick={() => setPalette(true)} aria-label="Search and jump">
              <Icon name="search" size={20} />
            </button>
          </div>
        </header>
      )}
      {mobile && !fullPhone && !chatPhone && <PhoneSub view={view} onNav={nav} />}

      <FreshnessStrip />
      {newBuild && <Banner action={<Button onClick={() => location.reload()}>Reload</Button>}>A new version is ready.</Banner>}
      {view !== "connections" && <ReconnectBanner />}


      <ErrorBoundary resetKey={`${view}:${JSON.stringify(route)}`}>
      <Suspense fallback={<PageLoading />}>{renderPage(view, { page, front: route.kind === "home", mobile, search: () => setPalette(true), name: session.name, timezone: board?.timezone ?? browserZone, tasks, creating, created: () => setCreating(false), pages })}</Suspense>
      </ErrorBoundary>

      <ErrorBoundary noun="panel" resetKey={`overlay:${JSON.stringify(route)}`}>
      {route.kind === "task" && <TaskPage key={route.focus ?? route.ref} refId={route.focus ?? route.ref} t={tasks} onClose={closeOverlay} />}
      {route.kind === "run" && <Suspense fallback={null}><RunPage key={route.id} id={route.id} onClose={closeOverlay} /></Suspense>}
      {route.kind === "brief" && homeQ.data?.brief && <BriefDrawer key={homeQ.data.brief.task} brief={homeQ.data.brief} onClose={closeOverlay} onRead={() => void homeQ.reload()} />}
      {route.kind === "help" && <Help onClose={closeOverlay} />}
      {route.kind === "setup" && <SetupFlow key={route.module} module={route.module} onDone={route.back ? () => go(route.back!) : closeOverlay} />}
      </ErrorBoundary>

      {mobile && !fullPhone && route.kind !== "task" && <BottomBar view={view} needs={needsCount} working={board?.agentsActive ?? 0} onNav={nav} pages={pages} roster={rosterQ.data?.roster ?? []} page={route.kind === "page" ? route.id : undefined} reconnect={reconnectLine((reconnectQ.data?.rows ?? []).map((r) => r.name))} onPalette={() => setPalette(true)} />}
      </div>
      <AskAiden />
      </div>
      <Palette
        open={palette}
        onClose={closePalette}
       
        roster={rosterQ.data?.roster ?? []}
        onNewTask={newTask}
        tasks={[
          { id: "t-mine", kind: "Go to", label: "My tasks", icon: "tasks", run: () => go("#/tasks?view=mine") },
          { id: "t-work", kind: "Go to", label: "Delegated", icon: "tasks", run: () => go("#/tasks?view=delegated") },
          { id: "t-all", kind: "Go to", label: "All tasks", icon: "tasks", run: () => go("#/tasks?view=all") },
          ...(homeQ.data?.brief ? [{ id: "brief", kind: "Go to", label: "Today's brief", icon: "brief" as const, run: () => go("#/brief") }] : []),
        ]}
      />
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.leaving ? " leaving" : ""}`} role="status">
            <span>{t.text}</span>
            {t.action && (
              <button
                onClick={() => {
                  t.action!.run();
                  dismissToast(t.id);
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function Help({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = [
    ["⌘K", "Search and jump to any page, agent or app"],
    ["b", "Today's brief"],
    ["⌘J", "Ask Aiden"],
    ["j / k  ↓ ↑", "Tasks (Mine, Delegated, All): select next / previous"],
    ["Enter", "Open the selected task"],
    ["e", "Done"],
    ["x", "Dismiss (it stays in history)"],
    ["a", "Tasks: assign the selected task. Elsewhere: Agents"],
    ["l", "Later"],
    ["⇧J / ⇧K", "Rank the task one place down / up its column"],
    ["← →", "Board: select the next column's task"],
    ["o", "Open the task page"],
    ["m", "Merge the task into another"],
    ["d", "All: show or hide the Done column"],
    ["1 – 5", "Move the task to that column of the view, left to right"],
    ["c", "New task"],
    ["/", "Search tasks"],
    ["J / K", "On Home: move through the list; Enter opens, E does the row's main button, X dismisses, S is later"],
    ["?", "This list"],
    ["⌘↵", "Send"],
    ["Esc", "Close"],
  ];
  return (
    <div className="drawer-backdrop center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="help" role="dialog" aria-label="Keyboard shortcuts">
        <h2>Keyboard</h2>
        <dl>
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>
                <kbd>{k}</kbd>
              </dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <p className="muted small">In All and Mine's board, drag a card to another column to move it, or between cards to rank it; Tomorrow moves into Today at the start of the next workday, below what's left over. Open a task to bring it back on a date or make it repeat.</p>
        <p className="small">
          Something not working? <a href="#/settings/privacy?report">Report a problem</a>
        </p>
        <PoweredBy />
      </div>
    </div>
  );
}

/**
 * A new task: just a todo for you, or someone from the crew starts on it with your
 * instructions. Either way it's your task, in New.
 */
