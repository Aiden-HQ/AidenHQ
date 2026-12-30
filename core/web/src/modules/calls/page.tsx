// The Board's Calls page (`pages: calls`): what the assistant is doing about your calls with one button when there is something
// to do, the next week's calls with a way to add it, and the last ones with their recap. Set up once on the same page, in one card.
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "../../cache";
import { QUERIES } from "../../queries";
import { Icon } from "../../ui/icons";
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
/** Its browser is open on a call that turned it away, not on a sign-in. */
const checking = (s: CallsState) => signingIn(s) && s.service?.signed_in === true;
const signedOutAgain = (s: CallsState) => s.past.length > 0 && s.service?.signed_in === false;
/** Set up on this page until the first call: after that, only a lost sign-in brings the card back. */
const settingUp = (s: CallsState) => (s.past.length === 0 && s.service !== null) || signedOutAgain(s) || signingIn(s);

/** One line of state, and the one button when there is something to do. While the setup card shows, the primary button is its own. */
function headline(s: CallsState, act: Act, busy: boolean): { line: string; button?: React.ReactNode } {
  const press = (label: string, action: Action, args?: Record<string, unknown>) => <Button variant={settingUp(s) ? "default" : "primary"} disabled={busy} onClick={() => act(action, args)}>{label}</Button>;
  const cancel = <Button disabled={busy} onClick={() => act("calls_leave")}>Cancel</Button>;
  const c = s.current;
  if (c?.phase === "in_call") return { line: `In “${c.title}”${c.since ? ` since ${clockTime(c.since)}` : ""}`, button: press("Leave", "calls_leave") };
  if (c?.phase === "rejoining") return { line: `“${c.title}” broke off. Going back in…`, button: press("Leave", "calls_leave") };
  if (c?.phase === "waiting") return { line: `Waiting to be let in to “${c.title}”. Ask the host to let ${s.name} in.`, button: cancel };
  if (c?.phase === "leaving") return { line: `Leaving “${c.title}”…` };
  if (c) return { line: `Joining “${c.title}”…`, button: cancel };
  if (s.check && !signingIn(s)) return { line: `Google Meet turned ${s.name} away from “${s.past[0]?.title}”. Ask the host to let it in, or do Google's check yourself.`, button: press(`Open ${s.name}'s screen`, "calls_signin", { check: true }) };
  if (s.paused) return { line: `Stopped joining: Google Meet turned ${s.name} away twice in a row.`, button: press("Resume", "calls_resume") };
  if (!s.service) return { line: `${s.name} isn't running yet. It starts by itself; the first time takes a few minutes.` };
  if (signingIn(s)) return { line: checking(s) ? `${s.name}'s screen is open` : "Signing in…" };
  if (signedOutAgain(s)) return { line: `Needs you: sign ${s.name} in again` };
  if (s.calendar === false) return { line: "Your calendar can't be read.", ...(settingUp(s) ? {} : { button: <LinkButton variant="primary" href="#/connections">Check Connections</LinkButton> }) };
  if (s.service.signed_in !== true || !s.address) return { line: "Not set up yet" };
  return { line: `Ready to join when invited. ${s.name} doesn't announce itself, so tell people it takes notes.` };
}

/** The step the owner is on; undefined once set up, when only a lost sign-in asks for them again. */
function stepOf(s: CallsState, hasAccount: boolean): "calendar" | "account" | "signin" | "try" | undefined {
  if (!settingUp(s)) return undefined;
  if (signingIn(s) || signedOutAgain(s)) return "signin";
  if (s.calendar === false) return "calendar";
  if (s.service?.signed_in !== true) return hasAccount ? "signin" : "account";
  return s.address ? "try" : "signin";
}

function SignIn({ s, act, busy, save }: { s: CallsState; act: Act; busy: boolean; save: (address: string) => void }) {
  const [address, setAddress] = useState("");
  const [viewer] = useState(viewerId);
  if (signingIn(s))
    return (
      <>
        <p>{checking(s) ? `Do what Google asks, but don't join. ${s.name} goes into the call by itself once you're done.` : `Sign in with ${s.name}'s own account, not yours. This closes by itself once Google lets it in.`}</p>
        <Screen url={screenUrl(viewer)} driving />
        <div className="cl-acts"><Button variant={checking(s) ? "primary" : "default"} disabled={busy} onClick={() => act("calls_signin_done")}>{checking(s) ? "Done" : "I've signed in"}</Button></div>
      </>
    );
  if (s.service?.signed_in !== true) return <div className="cl-acts"><Button variant="primary" disabled={busy || !s.service} onClick={() => act("calls_signin")}>Sign {s.name} in</Button></div>;
  return (
    <>
      <p>It's signed in. Which address is it? That's what you invite to a call.</p>
      <form className="cl-form" onSubmit={(e) => (e.preventDefault(), save(address.trim()))}>
        <Input type="email" required aria-label={`${s.name}'s email address`} placeholder={`${s.name}'s email address`} value={address} onChange={(e) => setAddress(e.target.value)} />
        <Button type="submit" variant="primary" disabled={busy || !address.trim()}>Save</Button>
      </form>
    </>
  );
}

/** A short call with only the owner and the assistant: made on their calendar, then opened from here. */
function TryCall({ s, act, busy, variant }: { s: CallsState; act: Act; busy: boolean; variant?: "primary" }) {
  const look = variant ? { variant } : {};
  if (s.current) return <LinkButton {...look} external href={s.current.url}>Open the call</LinkButton>;
  return <Button {...look} disabled={busy} onClick={() => act("calls_try")}>Try a call</Button>;
}

/** The one card: an account for the assistant, its sign-in, and a call to try it. Every step shows; the one the owner is on is open. */
function Setup({ s, step, act, busy, save, onAccount }: { s: CallsState; step: NonNullable<ReturnType<typeof stepOf>>; act: Act; busy: boolean; save: (address: string) => void; onAccount: () => void }) {
  const signIn = <SignIn s={s} act={act} busy={busy} save={save} />;
  // Set up before: only the sign-in was lost.
  if (s.past.length > 0) return <section className="cl-card" aria-label={checking(s) ? "Google's check" : "Sign in again"}><h3>{checking(s) ? `${s.name}'s screen` : `Sign ${s.name} in again`}</h3>{signIn}</section>;
  const steps = [
    ...(s.calendar === false ? [{ id: "calendar", title: "Connect your calendar", body: <div className="cl-acts"><LinkButton variant="primary" href="#/connections">Connect your calendar</LinkButton></div> }] : []),
    {
      id: "account",
      title: `Create ${s.name}'s Google account`,
      body: (
        <>
          <p>Name it so people can tell it's an AI, like “{s.name} (AI)”.</p>
          <div className="cl-acts">
            <LinkButton variant="primary" external href="https://accounts.google.com/signup">Create account</LinkButton>
            <Button onClick={onAccount}>I have one</Button>
          </div>
        </>
      ),
    },
    { id: "signin", title: `Sign ${s.name} in`, body: signIn },
    {
      id: "try",
      title: "Try a call",
      body: (
        <>
          <p>A 10-minute call with only you and {s.name}. In it, ask “{s.name}, what can you do?”</p>
          <div className="cl-acts">
            <TryCall s={s} act={act} busy={busy} variant="primary" />
          </div>
          <p className="cl-note">If the call can't be made, paste a Meet link under Next calls.</p>
        </>
      ),
    },
  ];
  const at = steps.findIndex((x) => x.id === step);
  return (
    <section className="cl-card" aria-label="Set up calls">
      <p className="cl-lead">Your calendar tells {s.name} when to join. Its own Google account is what others see.</p>
      <ol className="cl-steps">
        {steps.map((x, i) => (
          <li key={x.id} className={i === at ? "cl-step" : "cl-step cl-later"} aria-current={i === at ? "step" : undefined}>
            <span className="cl-num" aria-hidden>{i < at ? <Icon name="check" size={14} /> : i + 1}</span>
            <div>
              <h3>{x.title}{i < at && <span className="sr-only"> (done)</span>}</h3>
              {i === at && x.body}
            </div>
          </li>
        ))}
      </ol>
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
  const args = { event_id: c.event_id };
  const press = (action: Action) => (c.repeats ? setChoosing(action) : act(action, args));
  const pick = (every: boolean) => (setChoosing(null), act(choosing!, { ...args, ...(every ? { every } : {}) }));
  return (
    <li className="cl-row">
      <div className="cl-what">
        <strong>{c.title}</strong>
        <span>{dayOf(c.start)} {clockTime(c.start)}{c.organizer ? ` · ${c.organizer}'s call` : ""}{c.repeats ? " · Repeats" : ""}</span>
        {c.asks && <span className="cl-needs">{name} was added to it. Should it join?</span>}
        {c.by_link && !c.now && <span>Ask the host to let {name} in.</span>}
      </div>
      <div className="cl-acts">
        {choosing ? (
          <>
            <Button disabled={busy} autoFocus onClick={() => pick(false)}>This call</Button>
            <Button disabled={busy} onClick={() => pick(true)}>Every time</Button>
            <Button variant="quiet" onClick={() => setChoosing(null)}>Cancel</Button>
          </>
        ) : c.now ? (
          <span className="cl-coming">In the call now</span>
        ) : c.asks ? (
          <>
            {/* Asked once for the whole series. */}
            <Button disabled={busy} aria-label={`Join ${c.title}`} onClick={() => act("calls_join", { ...args, ...(c.repeats ? { every: true } : {}) })}>Join</Button>
            <Button disabled={busy} aria-label={`Don't join ${c.title}`} onClick={() => act("calls_skip", { ...args, ...(c.repeats ? { every: true } : {}) })}>Don't join</Button>
          </>
        ) : c.coming ? (
          <>
            <span className="cl-coming">{name} is coming</span>
            <Button variant="quiet" disabled={busy} aria-label={`Remove ${name} from ${c.title}`} onClick={() => press("calls_skip")}>Remove</Button>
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
  unheard: "Left: couldn't write or speak",
  page_changed: "Left early",
  lost: "Broke off",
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
      title={call?.title ?? "Recap"}
      wide
      actions={
        <>
          <span role="status">{copied}</span>
          <Button variant="primary" onClick={() => void copy()}>Copy recap for attendees</Button>
        </>
      }
    >
      {/* What is copied opens with the name of the call, which the dialog already says. */}
      <p className="cl-recap">{call?.recap?.replace(`${call.title}\n\n`, "")}</p>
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
  const [hasAccount, setHasAccount] = useState(false);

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
  const step = stepOf(s, hasAccount);
  // Nothing can be invited before there is an account to invite.
  const calls = s.past.length > 0 || step === undefined || step === "try";
  return (
    <Page className="calls" label="Calls">
      <PageHeader
        title="Calls"
        status={<span role="status">{head.line}</span>}
        sub={!s.used ? `Add ${s.name} to a call like you'd add a person. Say “${s.name}, …” to ask it something. Get the notes and tasks when the call ends.` : undefined}
        actions={head.button}
      />
      {error && <Banner tone="warn">Can't reach Calls just now. Trying again.</Banner>}
      {refused && <Banner tone="warn">{refused}</Banner>}
      {note && <Banner>{note}</Banner>}
      {step && <Setup s={s} step={step} act={act} busy={busy} save={(a) => void run(() => callsApi.saveAddress(a))} onAccount={() => setHasAccount(true)} />}
      {calls && <Section title="Next calls" hint="7 days">
        {s.next.length ? (
          <ul className="cl-list">{s.next.map((c) => <NextRow key={c.event_id} c={c} name={s.name} act={act} busy={busy} />)}</ul>
        ) : (
          <p className="cl-empty">No calls with a Google Meet link in the next 7 days.</p>
        )}
        <form className="cl-form" onSubmit={(e) => (e.preventDefault(), void run(() => callsApi.act("calls_join", { url: link.trim() }).then((n) => (setLink(""), n))))}>
          <Input type="url" required aria-label="Google Meet link" placeholder="Paste a Meet link" value={link} onChange={(e) => setLink(e.target.value)} />
          <Button type="submit" disabled={busy || !link.trim() || s.service?.signed_in !== true}>Join now</Button>
          {/* While the setup card shows, the trial is its last step. */}
          {!step && s.calendar !== false && s.service?.signed_in === true && s.address && <TryCall s={s} act={act} busy={busy} />}
        </form>
      </Section>}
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
