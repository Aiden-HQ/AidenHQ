// The Board's Calls page (`pages: calls`): what the assistant is doing about your calls with one button when there is something
// to do, the next week's calls with a way to add it, and the last ones with their recap. Set up once on the same page, in one card.
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "../../cache";
import { QUERIES } from "../../queries";
import { SkeletonLines } from "../../Skeleton";
import { clockTime, dayDate, todayIn } from "../../util";
import { Banner, Button, Dialog, EmptyState, Input, LinkButton, Page, PageHeader, Section } from "../../ui";
import { Screen } from "../browser/Screen";
import { viewerId } from "../browser/data";
import { CALLS_PAGE, callsApi, screenUrl, type Action, type CallsState, type Next, type Past } from "./data";
import "../browser/browser.css";
import "./calls.css";

const POLL_MS = 3_000;

/** The state, read again while the page is looked at. An answer to an older question never replaces a newer one. */
function useCalls(on: boolean) {
  const [state, setState] = useState<CallsState | null>(null);
  const [error, setError] = useState("");
  const asked = useRef(0);
  const shown = useRef(0);
  const read = useCallback(async () => {
    const n = ++asked.current;
    try {
      const next = await callsApi.state();
      if (n > shown.current) ((shown.current = n), setState(next), setError(""));
    } catch (e) {
      if (n > shown.current) setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    if (!on) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") await read();
      clearTimeout(timer);
      if (!over) timer = setTimeout(loop, POLL_MS);
    };
    const back = () => void loop();
    document.addEventListener("visibilitychange", back);
    void loop();
    return () => {
      over = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, [on, read]);
  return { state, error, read };
}

type Act = (action: Action, args?: Record<string, unknown>) => void;
const signingIn = (s: CallsState) => s.service?.state === "signing_in";
const signedOutAgain = (s: CallsState) => s.past.length > 0 && s.service?.signed_in === false;
/** Set up on this page until the first call: after that, only a lost sign-in brings the card back. */
const settingUp = (s: CallsState) => (s.past.length === 0 && s.service !== null) || signedOutAgain(s) || signingIn(s);

/** One line of state, and the one button when there is something to do. While the setup card shows, the primary button is its own. */
function headline(s: CallsState, act: Act, busy: boolean): { line: string; button?: React.ReactNode } {
  const press = (label: string, action: Action) => <Button variant={settingUp(s) ? "default" : "primary"} disabled={busy} onClick={() => act(action)}>{label}</Button>;
  const c = s.current;
  if (c?.phase === "in_call") return { line: `In “${c.title}”${c.since ? ` since ${clockTime(c.since)}` : ""}`, button: press("Leave", "calls_leave") };
  if (c?.phase === "waiting") return { line: `Waiting to be let in to “${c.title}”. Ask the host to let ${s.name} in.` };
  if (c?.phase === "leaving") return { line: `Leaving “${c.title}”…` };
  if (c) return { line: `Joining “${c.title}”…` };
  if (s.paused) return { line: `Stopped joining: Google Meet turned ${s.name} away twice in a row.`, button: press("Resume", "calls_resume") };
  if (!s.service) return { line: `${s.name} isn't running yet. It starts by itself; the first time takes a few minutes.` };
  if (signingIn(s)) return { line: "Signing in…" };
  if (signedOutAgain(s)) return { line: `Needs you: sign ${s.name} in again` };
  if (s.calendar === false) return { line: "Your calendar can't be read.", ...(settingUp(s) ? {} : { button: <LinkButton variant="primary" href="#/connections">Check Connections</LinkButton> }) };
  if (s.service.signed_in !== true || !s.address) return { line: "Not set up yet" };
  return { line: "Ready to join when invited" };
}

function Step({ n, title, children }: { n: number; title: string; children?: React.ReactNode }) {
  return (
    <div className="cl-step">
      <span className="cl-num" aria-hidden>{n}</span>
      <div>
        <h3>{title}</h3>
        {children}
      </div>
    </div>
  );
}

/** The one card: an account for the assistant, its sign-in, and a call to try it. Only the step the owner is on has a button. */
function Setup({ s, act, busy, save }: { s: CallsState; act: Act; busy: boolean; save: (address: string) => void }) {
  const [hasAccount, setHasAccount] = useState(false);
  const [address, setAddress] = useState("");
  const [viewer] = useState(viewerId);
  const signedIn = s.service?.signed_in === true;
  const account = hasAccount || signedIn || signingIn(s) || signedOutAgain(s);
  const step = s.calendar === false ? 0 : !account ? 1 : !signedIn || !s.address ? 2 : 3;
  return (
    <section className="cl-card" aria-label="Set up calls">
      <p className="cl-lead">Your calendar tells {s.name} when to join. Its own Google account is what others see.</p>
      {step === 0 && (
        <Step n={1} title="Connect your calendar">
          <div className="cl-acts"><LinkButton variant="primary" href="#/connections">Connect your calendar</LinkButton></div>
        </Step>
      )}
      {step === 1 && (
        <Step n={1} title={`Create ${s.name}'s Google account`}>
          <div className="cl-acts">
            <LinkButton variant="primary" external href="https://accounts.google.com/signup">Create account</LinkButton>
            <Button onClick={() => setHasAccount(true)}>I have one</Button>
          </div>
        </Step>
      )}
      {step === 2 && (
        <Step n={2} title={signedOutAgain(s) ? `Sign ${s.name} in again` : `Sign ${s.name} in`}>
          {signingIn(s) ? (
            <>
              <p>Sign in with {s.name}'s own account, not yours. This closes by itself once Google lets it in.</p>
              <Screen url={screenUrl(viewer)} driving />
              <div className="cl-acts"><Button disabled={busy} onClick={() => act("calls_signin_done")}>I've signed in</Button></div>
            </>
          ) : signedIn ? (
            <form className="cl-form" onSubmit={(e) => (e.preventDefault(), save(address.trim()))}>
              <Input type="email" required aria-label={`${s.name}'s email address`} placeholder={`${s.name}'s email address`} value={address} onChange={(e) => setAddress(e.target.value)} />
              <Button type="submit" variant="primary" disabled={busy || !address.trim()}>Save</Button>
            </form>
          ) : (
            <div className="cl-acts"><Button variant="primary" disabled={busy || !s.service} onClick={() => act("calls_signin")}>Sign {s.name} in</Button></div>
          )}
        </Step>
      )}
      {step === 3 && (
        <Step n={3} title="Try a call">
          <p>
            A 10-minute call with only you and {s.name}. In it, ask “{s.name}, what are we testing?”
          </p>
          <div className="cl-acts">
            {s.current ? <LinkButton variant="primary" external href={s.current.url}>Open the call</LinkButton> : <Button variant="primary" disabled={busy} onClick={() => act("calls_try")}>Try a call</Button>}
          </div>
          <p className="cl-note">If the call can't be made, paste a Meet link under Next calls.</p>
        </Step>
      )}
    </section>
  );
}

const dayOf = (iso: string) => {
  const day = todayIn(undefined, new Date(iso));
  if (day === todayIn(undefined)) return "Today";
  return day === todayIn(undefined, new Date(Date.now() + 86_400_000)) ? "Tomorrow" : dayDate(day);
};

function NextRow({ c, name, act, busy }: { c: Next; name: string; act: Act; busy: boolean }) {
  // A repeating call asks which: this one, or every time.
  const [choosing, setChoosing] = useState<Action | null>(null);
  const args = { event_id: c.event_id, ...(c.account ? { account: c.account } : {}) };
  const press = (action: Action) => (c.repeats ? setChoosing(action) : act(action, args));
  const pick = (every: boolean) => (setChoosing(null), act(choosing!, { ...args, ...(every ? { every } : {}) }));
  return (
    <li className="cl-row">
      <div className="cl-what">
        <strong>{c.title}</strong>
        <span>{dayOf(c.start)} {clockTime(c.start)}{c.organizer ? ` · ${c.organizer}'s call` : ""}{c.repeats ? " · Repeats" : ""}</span>
        {c.asks && <span className="cl-needs">{name} was added to it. Should it join?</span>}
        {c.by_link && <span>Ask the host to let {name} in.</span>}
      </div>
      <div className="cl-acts">
        {choosing ? (
          <>
            <Button disabled={busy} autoFocus onClick={() => pick(false)}>This call</Button>
            <Button disabled={busy} onClick={() => pick(true)}>Every time</Button>
            <Button variant="quiet" onClick={() => setChoosing(null)}>Cancel</Button>
          </>
        ) : c.asks ? (
          <>
            {/* Asked once for the whole series. */}
            <Button disabled={busy} aria-label={`Join ${c.title}`} onClick={() => act("calls_join", { ...args, ...(c.repeats ? { every: true } : {}) })}>Join</Button>
            <Button disabled={busy} aria-label={`Don't join ${c.title}`} onClick={() => act("calls_skip", { ...args, ...(c.repeats ? { every: true } : {}) })}>Don't join</Button>
          </>
        ) : c.coming ? (
          <>
            <span className="cl-coming">{name} is coming</span>
            <Button variant="quiet" disabled={busy} aria-label={`Undo: ${name} is coming to ${c.title}`} onClick={() => press("calls_skip")}>Undo</Button>
          </>
        ) : (
          <Button disabled={busy} aria-label={`Invite ${name} to ${c.title}`} onClick={() => press("calls_join")}>Invite</Button>
        )}
      </div>
    </li>
  );
}

const OUTCOME: Record<string, string> = {
  missed: "Missed",
  refused: "Google Meet turned it away",
  not_admitted: "Not let in",
  bot_check: "Stopped by Google's check",
  signed_out: "Signed out",
  removed: "Removed",
  chat_off: "Left: chat was off",
  page_changed: "Left early",
  broke: "Broke off",
  crashed: "Broke off",
};

function Recap({ call, onClose }: { call: Past | null; onClose: () => void }) {
  const [copied, setCopied] = useState("");
  const copy = () =>
    navigator.clipboard.writeText(call?.recap ?? "").then(
      () => setCopied("Copied"),
      () => setCopied("Couldn't copy: select the text instead"),
    );
  return (
    <Dialog
      open={call !== null}
      onClose={() => (setCopied(""), onClose())}
      title="Recap"
      wide
      actions={
        <>
          <span role="status">{copied}</span>
          <Button variant="primary" onClick={() => void copy()}>Copy recap for attendees</Button>
        </>
      }
    >
      <p className="cl-recap">{call?.recap}</p>
      <p className="cl-note">Made only from what was said in the call.</p>
    </Dialog>
  );
}

export function CallsPage() {
  const pages = useQuery(QUERIES.pages);
  const modules = useQuery(QUERIES.modules);
  const on = pages.data?.pages.some((p) => p.id === CALLS_PAGE);
  const { state: s, error, read } = useCalls(on === true);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");
  const [note, setNote] = useState("");
  const [link, setLink] = useState("");
  const [recap, setRecap] = useState<Past | null>(null);

  if (on === false)
    return (
      <Page className="calls" label="Calls">
        <PageHeader title="Calls" />
        <EmptyState action={<LinkButton variant="primary" href="#/agents/modules/calls">Turn it on</LinkButton>}>
          <strong>Calls are off.</strong> {modules.data?.modules.find((m) => m.name === CALLS_PAGE)?.turnOnNote}
        </EmptyState>
      </Page>
    );
  if (!s)
    return (
      <Page className="calls" label="Calls">
        <PageHeader title="Calls" />
        {error || pages.error ? <EmptyState action={<Button variant="primary" onClick={() => void (on ? read() : pages.reload())}>Try again</Button>}><strong>Couldn't load Calls.</strong> {error || pages.error}</EmptyState> : <SkeletonLines lines={6} />}
      </Page>
    );

  const run = async (work: () => Promise<string | void>) => {
    setBusy(true);
    setRefused("");
    setNote("");
    try {
      setNote((await work()) || "");
    } catch (e) {
      setRefused(e instanceof Error ? e.message : String(e));
    }
    await read();
    setBusy(false);
  };
  const act: Act = (action, args) => void run(() => callsApi.act(action, args));
  const head = headline(s, act, busy);
  const setup = settingUp(s);
  return (
    <Page className="calls" label="Calls">
      <PageHeader
        title="Calls"
        status={<span role="status">{head.line}</span>}
        sub={`Add ${s.name} to a call like you'd add a person. Say “${s.name}, …” to ask it something. Get the notes and tasks when the call ends.`}
        actions={head.button}
      />
      {error && <Banner tone="warn">Can't reach Calls just now. Trying again.</Banner>}
      {refused && <Banner tone="warn">{refused}</Banner>}
      {note && <Banner>{note}</Banner>}
      {setup && <Setup s={s} act={act} busy={busy} save={(a) => void run(() => callsApi.saveAddress(a))} />}
      <Section title="Next calls" hint="7 days">
        {s.next.length ? (
          <ul className="cl-list">{s.next.map((c) => <NextRow key={c.event_id} c={c} name={s.name} act={act} busy={busy} />)}</ul>
        ) : (
          <p className="cl-empty">No calls with a Google Meet link in the next 7 days.</p>
        )}
        <form className="cl-form" onSubmit={(e) => (e.preventDefault(), void run(() => callsApi.act("calls_join", { url: link.trim() }).then((n) => (setLink(""), n))))}>
          <Input type="url" required aria-label="Google Meet link" placeholder="Paste a Meet link" value={link} onChange={(e) => setLink(e.target.value)} />
          <Button type="submit" disabled={busy || !link.trim() || s.service?.signed_in !== true}>Join now</Button>
        </form>
      </Section>
      {s.past.length > 0 && (
        <Section title="Past calls">
          <ul className="cl-list">
            {s.past.map((c) => (
              <li key={c.id} className="cl-row">
                <div className="cl-what">
                  <strong>{c.title}</strong>
                  <span>{dayOf(c.at) === "Today" ? "Today" : dayDate(todayIn(undefined, new Date(c.at)))} {clockTime(c.at)}{OUTCOME[c.outcome] ? ` · ${OUTCOME[c.outcome]}` : ""}</span>
                </div>
                {c.recap && <div className="cl-acts"><Button aria-label={`Recap of ${c.title}`} onClick={() => setRecap(c)}>Recap</Button></div>}
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Recap call={recap} onClose={() => setRecap(null)} />
    </Page>
  );
}
