// Home's setup: the Get started card (the step the owner is on beside the list of steps) and the Ask Aiden box. What is left comes
// from the kernel's `Home.getStarted`; each item opens the page that does it (Connections, Agents), so a thing is set
// up in one place only. "Finish setup" skips what is left (`POST /api/get-started`), and with nothing left the card finishes by itself. Nothing here waits on a model.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { NEEDS_REPLY } from "../../sdk/src/state-names";
import { openAsk } from "./AskAiden";
import { channelName } from "./channel-names";
import { chatApi, sendRequests } from "./kernel-chat";
import { agentsApi } from "./kernel-agents";
import { homeApi, type GetStarted } from "./kernel-home";
import { Button, Kbd, LinkButton } from "./ui";
import { askKey, paletteKey } from "./Shell";
import "./get-started.css";
import { errText, cssVars } from "./util.js";


type Step = GetStarted["steps"][number];
type StepId = Step["id"];

const Check = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden><path d="m5 12 5 5 9-10" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
);

const titleOf = (id: StepId) => (id === "model" ? "Connect a model" : id === "teammate" ? "See what needs your reply" : "Choose where Aiden reaches you");
/** The hero's heading for the step on screen. */
const headingOf = (id: StepId) => (id === "teammate" ? "See which messages need your reply" : titleOf(id));
/** What the page's headline says while setup is open: it matches the step the owner is on. */
export function setupHeadline(gs: GetStarted): string {
  const next = gs.steps.find((s) => s.state === "todo")?.id;
  return next === "model" ? "First, give your team a model to think with." : next === "teammate" ? "Let's start with your inbox." : next === "reach" ? "Last, choose where Aiden reaches you." : "";
}

const DISMISSED = "aidenhq.gs-dismissed";
const readDismissed = () => {
  try {
    return localStorage.getItem(DISMISSED) === "1";
    // ignore: no storage: the summary shows
  } catch {
    return false;
  }
};
const keepDismissed = () => {
  try {
    localStorage.setItem(DISMISSED, "1");
    // ignore: no storage: the choice isn't kept
  } catch {}
};

/** A finished setup with a step left, said as what that step gets the owner. */
const LEFT: Record<StepId, string> = { model: "Connect a model to start your team", teammate: "See which messages need your reply", reach: "Choose where Aiden reaches you" };

/** The teammate's first look, in a line: what its latest run did. */
const LOOK: Record<NonNullable<GetStarted["teammate"]>["look"], (name: string) => string> = {
  none: (name) => `${name} can read what you have connected. Open their page to see what they do.`,
  running: (name) => `${name} is taking a first look at what you have connected. Open their page to follow it.`,
  done: (name) => `${name} has taken a first look at what you have connected. Open their page to see it.`,
  failed: (name) => `${name}'s first look didn't finish. Open their page to see why.`,
};

/** The first job: one press asks Aiden which messages need a reply; connecting mail happens on the way, in that chat. */
function FirstJob({ modelReady }: { modelReady: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // One request id until the chat lands: a press retried after a lost answer recovers the chat already started.
  const request = useRef(sendRequests());
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      const text = NEEDS_REPLY;
      const { task } = await chatApi.start("chief-of-staff", text, request.current.idFor(text));
      request.current.landed();
      openAsk({ chat: task });
    } catch (e) {
      setError(errText(e));
    }
    setBusy(false);
  };
  return (
    <>
      <p className="gs-text">Aiden reads your recent mail and picks out up to three messages waiting for your answer. You connect Gmail or Outlook on the way.</p>
      <div className="gs-actions">
        {/* Aiden's chat can't start (he is off, say): the Connections page is the way, so it becomes the one primary action. */}
        <Button variant={error ? "default" : "primary"} disabled={busy || !modelReady} onClick={() => void start()}>{busy ? "Starting…" : NEEDS_REPLY}</Button>
        <LinkButton href="#/connections" {...(error ? { variant: "primary" as const } : {})}>Open Connections</LinkButton>
        {!modelReady && <span className="gs-hint">Connect a model first: Aiden needs one to read your mail.</span>}
      </div>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </>
  );
}

const LOOK_LINE = (t: NonNullable<GetStarted["teammate"]>) => LOOK[t.look](t.name);

/** A first look that didn't finish: runs it again (the kernel files its failed runs once per press), then Home reads the look anew. */
function TryAgain({ t, reload }: { t: NonNullable<GetStarted["teammate"]>; reload: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const retry = async () => {
    setBusy(true);
    setError("");
    try {
      const row = (await agentsApi.teammates()).rows.find((r) => r.key === t.key);
      const r = row && (await agentsApi.retry(row.ref));
      if (!r?.retried) throw new Error(`${t.name}'s first look couldn't start again: check that what it reads is still connected.`);
      await reload();
    } catch (e) {
      setError(errText(e));
    }
    setBusy(false);
  };
  return (
    <>
      <Button size="sm" className="press" disabled={busy} onClick={() => void retry()}>{busy ? "Starting…" : "Try again"}</Button>
      {error && <span className="gs-error" role="alert">{error}</span>}
    </>
  );
}

function Body({ id, gs }: { id: StepId; gs: GetStarted }) {
  if (id === "model")
    return (
      <>
        <p className="gs-text">Aiden and your team think with an AI model. Pick where it comes from: your plan or a key. Nothing else here waits on it.</p>
        {/* "auth" also means never connected, so only a reached limit gets its own line. */}
        {gs.model.state === "quota" && <p className="gs-text gs-warn">Your model usage or credit limit is reached.</p>}
        <div className="gs-actions"><LinkButton variant="primary" href="#/settings/model">Connect a model</LinkButton></div>
      </>
    );
  if (id === "teammate") return <FirstJob modelReady={gs.model.ready} />;
  const on = gs.reach.transports[0];
  return (
    <>
      <p className="gs-text">Your morning brief and anything that needs you arrive where you choose: tap one to open the decision. Everything also shows on this board.</p>
      {gs.reach.set && <p className="gs-text">{on ? `Reaching you on ${channelName(on)}.` : "Board only: nothing is pushed."}</p>}
      <div className="gs-actions"><LinkButton variant="primary" href="#/settings/notifications">Choose where</LinkButton></div>
    </>
  );
}

/**
 * A model pause that outlasts Get started: the provider's plan limit or a lost sign-in stops every run, so Home says it here
 * (until the cause is fixed) with where to fix it, rather than only a notice that goes once seen.
 */
export function ModelPauseCard({ model }: { model: GetStarted["model"] }) {
  // Only a reached plan limit keeps runs waiting here: a rejected sign-in ends the run with its own plain reply instead
  // (the loop's AuthEnd), so a "waiting" card for it would promise a resume that will not come.
  if (model.state !== "quota") return null;
  return (
    <section className="gs-card gs-pause enter" aria-label="Model paused">
      <p className="gs-text"><b>Paused:</b> your model plan's usage or credit limit is reached, so every run is waiting for it to reset or credit to be added.</p>
      <div className="gs-actions"><LinkButton variant="primary" href="#/settings/model">Settings › Model and provider</LinkButton></div>
    </section>
  );
}

/** The Get started card while anything is left; nothing once setup is finished. */
/** `fresh`: `gs` was read since Home opened, not painted from the cache. */
export function GetStartedCard({ gs, fresh, reload }: { gs: GetStarted; fresh: boolean; reload: () => Promise<unknown> }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // The step the owner picked, held only while it stays as it was: once it is done or skipped, the next one shows.
  const [open, setOpen] = useState<{ id: StepId; was: string } | undefined>(undefined);
  // A step taken back from the summary opens the card again (setup stays finished on the kernel's side).
  const [reopened, setReopened] = useState(false);
  const [dismissed, setDismissed] = useState(readDismissed);
  const steps = gs.steps;
  // The first step left is on screen until the owner picks another.
  const shown = steps.find((s) => s.id === open?.id && s.state === open.was) ?? steps.find((s) => s.state === "todo") ?? steps[0];
  // Skip, or take the skip back: the model step can't be skipped (nothing runs without one).
  const skip = async (step: "teammate" | "reach", skipped: boolean) => {
    setBusy(true);
    setError("");
    try {
      await homeApi.skipStep(step, skipped);
      await reload();
    } catch (e) {
      setError(errText(e));
    }
    setBusy(false);
  };
  const finish = async () => {
    setBusy(true);
    setError("");
    try {
      await homeApi.finishGetStarted();
      await reload();
      // Back to the summary: a step taken back earlier no longer holds the card open.
      setReopened(false);
    } catch (e) {
      setError(errText(e));
    }
    setBusy(false);
  };
  // With every step done or skipped nothing is left to press for: finishing is what starts the after-setup runs. Once per
  // mount, so a failure shows and leaves "Finish setup" to try again.
  const autoFinished = useRef(false);
  const nothingLeft = fresh && gs.phase === "open" && steps.every((s) => s.state !== "todo");
  useEffect(() => {
    if (!nothingLeft || autoFinished.current) return;
    autoFinished.current = true;
    void finish();
  }, [nothingLeft]);
  if (gs.phase === "done" && !reopened) {
    if (dismissed) return null;
    // Only a finished setup gets the tick: one with steps left says the first of them, with its one button.
    // A missing channel is Home's own banner to say.
    const left = steps.find((x) => x.state !== "done" && !(x.id === "reach" && !gs.reach.set));
    if (!left && !gs.reach.set) return null;
    const dismiss = () => (setDismissed(true), keepDismissed());
    const take = (x: typeof left & object) => void (x.state === "skipped" && x.id !== "model" ? skip(x.id, false) : Promise.resolve()).then(() => (setOpen({ id: x.id, was: x.state === "skipped" ? "todo" : x.state }), setReopened(true)));
    return (
      <section className={`gs-card gs-done enter${left ? " gs-left" : ""}`} aria-label="Get started">
        {!left && <span className="gs-done-mark" aria-hidden><Check /></span>}
        <div className="gs-done-text">
          <b>{left ? LEFT[left.id] : "You're set up"}</b>
          {left && <span className="gs-done-act">{left.id === "model" ? <LinkButton variant="primary" size="sm" href="#/settings/model">Connect a model</LinkButton> : <Button size="sm" disabled={busy} onClick={() => take(left)}>Set it up</Button>}</span>}
        </div>
        {left ? <button type="button" className="gs-x" aria-label="Dismiss" onClick={dismiss}>×</button> : <Button variant="quiet" onClick={dismiss}>Dismiss</Button>}
      </section>
    );
  }
  if (!shown) return null;
  const at = steps.indexOf(shown);
  const skippable = shown.id === "model" ? null : shown.id;
  const mate = shown.id === "teammate" ? gs.teammate : null;
  return (
    <section className="gs-card gs-hero enter" aria-label="Get started">
      <div className="gs-now">
        <p className="gs-count">Step {at + 1} of {steps.length}</p>
        <h2>{headingOf(shown.id)}</h2>
        <div className="gs-body">
          {shown.state === "done" ? <p className="gs-text">All set.</p> : shown.state === "skipped" ? <p className="gs-text">You skipped this. It is here whenever you want it.</p> : <Body id={shown.id} gs={gs} />}
          {shown.state === "skipped" && skippable && <div className="gs-actions"><Button size="sm" disabled={busy} onClick={() => void skip(skippable, false)}>Set it up</Button></div>}
          {shown.state === "todo" && skippable && <div className="gs-actions"><Button variant="quiet" size="sm" disabled={busy} title="Skip this step: you can still set it up later" onClick={() => void skip(skippable, true)}>Skip this step</Button></div>}
          {/* The recommended teammate's first look stays in view while its trial runs or after it fails. */}
          {mate && mate.look !== "none" && (
            <p className="gs-text gs-look">
              {LOOK_LINE(mate)} <a href={`#/agents/t/${mate.key}`}>Open their page</a> {mate.look === "failed" && <TryAgain t={mate} reload={reload} />}
            </p>
          )}
        </div>
        {error && <p className="gs-error" role="alert">{error}</p>}
      </div>
      <div className="gs-side">
        <ol className="gs-items">
          {steps.map((s, i) => (
            <li key={s.id} className={`gs-item ${s.state}`}>
              <button type="button" className="gs-item-btn" aria-current={s === shown ? "step" : undefined} onClick={() => setOpen({ id: s.id, was: s.state })}>
                <span className="gs-mark" aria-hidden>{s.state === "done" ? <Check /> : i + 1}</span>
                <span className="gs-title">{titleOf(s.id)}</span>
                <span className="gs-state">{s.state === "done" ? "Done" : s.state === "skipped" ? "Skipped" : ""}</span>
              </button>
            </li>
          ))}
        </ol>
        <p className="gs-skip"><Button variant="quiet" size="sm" disabled={busy} title="Skip what is left: you can still set each thing up later" onClick={() => void finish()}>{busy ? "Finishing…" : "Finish setup"}</Button></p>
      </div>
    </section>
  );
}

const STARTER = "Plan my week with me";
const DRAFT = "draft:home-ask";
const readDraft = () => {
  try {
    return localStorage.getItem(DRAFT) ?? "";
    // ignore: no storage: the box starts empty
  } catch {
    return "";
  }
};
const keepDraft = (text: string | null) => {
  try {
    if (text === null) localStorage.removeItem(DRAFT);
    else localStorage.setItem(DRAFT, text);
    // ignore: no storage: the draft isn't kept
  } catch {}
};

/** Home's ask box: empty, with the suggested question as its placeholder, while the owner has no draft of their own (a draft survives a trip to another page). The suggestion button sends it; typed words only open Ask Aiden with them in the composer. Secondary while Get started is open (one primary per screen). */
export function HomeAsk({ secondary }: { secondary: boolean }) {
  const [text, setText] = useState(readDraft);
  const edit = (t: string) => (setText(t), keepDraft(t));
  const send = (words: string) => (keepDraft(null), openAsk({ text: words.trim() }), setText(""));
  return (
    <section className="gs-ask ui-card enter" aria-label="Ask Aiden">
      <label className="gs-ask-label" htmlFor="home-ask">Ask Aiden</label>
      <textarea id="home-ask" rows={2} value={text} placeholder={STARTER} onChange={(e) => edit(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) send(text); }} />
      <div className="gs-actions">
        <Button variant={secondary ? "default" : "primary"} className="press" disabled={!text.trim()} onClick={() => send(text)}>Ask Aiden</Button>
        {!text.trim() && <Button variant="quiet" size="sm" onClick={() => send(STARTER)}>Try: {STARTER}</Button>}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------------------------------------------ tips

interface Tip { id: string; title: string; text: ReactNode; action?: ReactNode }

/** The six things worth knowing first. Only a channel the owner chose is named; the default list isn't their choice yet. */
function tipsFor(gs: GetStarted): Tip[] {
  const chosen = gs.reach.set ? gs.reach.transports[0] : undefined;
  const where = chosen ? channelName(chosen) : "";
  return [
    { id: "talk", title: "Talk to Aiden", text: <>Ask Aiden from the button on every page{where ? `, or message them on ${where}` : ""}, or press <Kbd>{askKey}</Kbd>. A browser extension can take {askKey} before the page does.</>, action: <Button size="sm" onClick={() => openAsk()}>Try it</Button> },
    { id: "cc", title: "cc an agent", text: <>Write “cc {gs.teammate?.name ?? "a teammate's name"}” in any Slack, Telegram or email thread of yours and they pick it up.</> },
    { id: "others", title: "Others can reach your agents too", text: "Teammates can DM or @mention your Slack bot, or email an agent's address." },
    ...(gs.represent ? [] : [{ id: "represent", title: "Let Aiden answer for you", text: "When a colleague tags or messages you, Aiden can reply when it has a confident, useful answer. It is off until you turn it on.", action: <LinkButton size="sm" href="#/settings/autonomy">Turn on</LinkButton> }]),
    { id: "hire", title: "Add a teammate", text: "Describe the job in one sentence.", action: <LinkButton size="sm" href="#/agents/add">Open Add</LinkButton> },
    { id: "phone", title: "Decide from your phone", text: `Cards that need you arrive ${where ? `in ${where}` : "in your chosen channel"}. Tapping one opens the decision.` },
    { id: "search", title: "Search everything", text: <>Press <Kbd>{paletteKey}</Kbd> from anywhere.</> },
  ];
}

/** Home's Tips: each dismissed on its own, or all hidden at once. Both are the owner's, kept on their account. */
export function Tips({ gs, reload }: { gs: GetStarted; reload: () => void }) {
  const tips = tipsFor(gs).filter((t) => !gs.tips.dismissed.includes(t.id));
  const [error, setError] = useState("");
  if (gs.tips.hidden || !tips.length) return null;
  const say = (body: { hidden: boolean } | { dismiss: string }) => {
    setError("");
    homeApi.tips(body).then(reload, (e: unknown) => setError(String(errText(e) ?? e).slice(0, 300)));
  };
  return (
    <section className="gs-tips ui-card enter" aria-label="Tips" style={cssVars({ "--i": 7 })}>
      <header className="gs-tips-head">
        <h2>Tips</h2>
        <button type="button" className="link-btn" onClick={() => say({ hidden: true })}>Hide tips</button>
      </header>
      <ul>
        {tips.map((t) => (
          <li key={t.id} className="gs-tip">
            <div className="gs-tip-text"><b>{t.title}</b><span>{t.text}</span></div>
            {t.action}
            <button type="button" className="gs-x" aria-label={`Dismiss: ${t.title}`} onClick={() => say({ dismiss: t.id })}>
              <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </section>
  );
}
