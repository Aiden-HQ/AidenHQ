// The Board's Browser page (`pages: browser`): the live screen of the browser the owner and the agents share, who is
// driving it, and the owner's one next step. The Board draws it itself; everything comes from the module's owner tools.
import { useCallback, useEffect, useRef, useState } from "react";
import { NEEDS_YOU } from "../../../../sdk/src/state-names";
import { useQuery } from "../../cache";
import { QUERIES } from "../../queries";
import { SkeletonLines } from "../../Skeleton";
import { clockTime } from "../../util";
import { Banner, Button, Dialog, EmptyState, LinkButton, Menu, Page, PageHeader } from "../../ui";
import { BROWSER_PAGE, browserApi, screenUrl, viewerId, type Action, type BrowserState } from "./data";
import { Screen } from "./Screen";
import "./browser.css";

/** How often the state is read: the module needs to hear from an open page at least once a minute, hidden or not. */
const POLL_MS = { visible: 2_000, hidden: 20_000 };

/** The state, read again and again while the page is open. An answer to an older question never replaces a newer one. */
function useBrowser(viewer: string, on: boolean) {
  const [state, setState] = useState<BrowserState | null>(null);
  const [error, setError] = useState("");
  const asked = useRef(0);
  const shown = useRef(0);
  const read = useCallback(async () => {
    const n = ++asked.current;
    try {
      const next = await browserApi.state(viewer);
      if (n > shown.current) ((shown.current = n), setState(next), setError(""));
    } catch (e) {
      if (n > shown.current) setError(e instanceof Error ? e.message : String(e));
    }
  }, [viewer]);
  useEffect(() => {
    if (!on) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      clearTimeout(timer);
      await read();
      clearTimeout(timer);
      if (!over) timer = setTimeout(loop, document.visibilityState === "visible" ? POLL_MS.visible : POLL_MS.hidden);
    };
    const back = () => document.visibilityState === "visible" && void loop();
    document.addEventListener("visibilitychange", back);
    void loop();
    return () => {
      over = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, [on, read]);
  /** An action's answer is the newest state there is. */
  const take = (next: BrowserState) => ((shown.current = ++asked.current), setState((s) => (s && next.generation < s.generation ? s : next)), setError(""));
  return { state, error, read, take };
}

const NEEDS: Record<string, string> = {
  sign_in: "Sign in for the agent",
  code: "Enter a code",
  challenge: "Get past the site's check",
  blocked: "This site blocks the browser",
};

function Status({ s, mine }: { s: BrowserState; mine: boolean }) {
  const who = s.taking ? "Taking control…" : s.holder === "owner" ? (mine ? "You're driving" : "Another tab has control") : s.holder === "agent" ? "An agent is driving" : s.handoffId ? NEEDS_YOU : "Nobody is driving";
  return (
    <span className="bs-who" role="status">
      {who}
      {s.taskId && <a href={`#/t/${encodeURIComponent(s.taskId)}`}>Open the task</a>}
    </span>
  );
}

export function BrowserPage() {
  const pages = useQuery(QUERIES.pages);
  const modules = useQuery(QUERIES.modules);
  const on = pages.data?.pages.some((p) => p.id === BROWSER_PAGE);
  const [viewer] = useState(viewerId);
  const { state: s, error, read, take } = useBrowser(viewer, on === true);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");
  const [forget, setForget] = useState(false);

  if (on === false)
    return (
      <Page className="browser" label="Browser">
        <PageHeader title="Browser" />
        <EmptyState action={<LinkButton variant="primary" href="#/agents/modules/browser">Turn it on</LinkButton>}>
          <strong>The browser is off.</strong> {modules.data?.modules.find((m) => m.name === BROWSER_PAGE)?.turnOnNote}
        </EmptyState>
      </Page>
    );
  if (!s)
    return (
      <Page className="browser" label="Browser">
        <PageHeader title="Browser" />
        {error || pages.error ? <EmptyState action={<Button onClick={() => void (on ? read() : pages.reload())}>Try again</Button>}><strong>Couldn't load the browser.</strong> {error || pages.error}</EmptyState> : <SkeletonLines lines={6} />}
      </Page>
    );

  const mine = s.holder === "owner" && s.controllerId === viewer;
  const act = async (action: Action) => {
    setBusy(true);
    setRefused("");
    const args = { generation: s.generation, ...(action === "browser_reset" ? {} : { viewer }), ...((action === "browser_done" || action === "browser_skip") && s.handoffId ? { handoffId: s.handoffId } : {}) };
    try {
      const answer = await browserApi.act(action, args);
      take(answer.state);
      if (!answer.applied) setRefused(answer.why || "That didn't apply. The page now shows how things stand.");
    } catch (e) {
      setRefused(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  };

  return (
    <Page className="browser" label="Browser">
      <PageHeader
        title="Browser"
        status={<Status s={s} mine={mine} />}
        actions={
          <>
            {s.handoffId && <Button disabled={busy} onClick={() => void act("browser_skip")}>Skip</Button>}
            {mine ? (
              <Button variant="primary" disabled={busy} onClick={() => void act("browser_done")}>Done</Button>
            ) : (
              <Button variant="primary" disabled={busy || s.taking || s.browser !== "up"} onClick={() => void act("browser_take")}>{s.holder === "owner" ? "Take control here" : "Take control"}</Button>
            )}
            <Menu label="Browser options" items={[{ label: "Forget all sign-ins", danger: true, onSelect: () => setForget(true) }]} />
          </>
        }
      />
      {error && <Banner tone="warn">Can't reach the browser just now. Trying again.</Banner>}
      {refused && <Banner tone="warn">{refused}</Banner>}
      {s.reason && s.handoffId && (
        <Banner tone="warn">
          <strong>{NEEDS[s.reason.kind] ?? "An agent needs you here"}.</strong> {s.reason.text}
          {s.expiresAt && ` The browser is kept for you until ${clockTime(s.expiresAt)}.`}
        </Banner>
      )}
      {s.uncertain && <Banner tone="warn"><strong>The last action may have happened.</strong> Check the screen before doing it again.</Banner>}
      {s.profile === "damaged" && <Banner tone="warn"><strong>Sign in again.</strong> The saved sign-ins couldn't be opened.</Banner>}
      {s.profile === "held" && <Banner tone="warn"><strong>Sign-ins are held after a rollback.</strong> This browser version can't open them: update again, or forget all sign-ins.</Banner>}
      {s.browser === "up" ? (
        <Screen url={screenUrl(viewer)} driving={mine} />
      ) : (
        <div className="bs-off" role="status">{s.browser === "starting" ? "Starting the browser…" : "The browser isn't running. It starts by itself; the first time takes a few minutes."}</div>
      )}
      <Dialog
        open={forget}
        onClose={() => setForget(false)}
        title="Forget all sign-ins?"
        actions={
          <>
            <Button variant="quiet" onClick={() => setForget(false)}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={() => (setForget(false), void act("browser_reset"))}>Forget all</Button>
          </>
        }
      >
        <p>Every site signs out, for you and your agents, and the browser restarts. This can't be undone.</p>
      </Dialog>
    </Page>
  );
}
