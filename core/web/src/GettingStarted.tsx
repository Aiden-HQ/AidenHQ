// Home's setup: the Get started card with one expanding item per thing left, and the Ask Aiden box under it. What is left comes
// from the kernel's `Home.getStarted`; each item opens the page that does it (Settings, Connections, Agents), so a thing is set
// up in one place only. "Finish setup" skips what is left (`POST /api/get-started`). Nothing here waits on a model.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { openAsk } from "./AskAiden";
import { HttpStatusError, SignInRequired } from "./kernel";
import { chatApi, sendRequests } from "./kernel-chat";
import { agentsApi, type TeammateRow } from "./kernel-agents";
import { homeApi, type GetStarted } from "./kernel-home";
import { titleOf as moduleTitle } from "./shared/library-title";
import { Button, Kbd, LinkButton, Tag } from "./ui";
import { askKey, paletteKey } from "./Shell";
import "./get-started.css";

type Step = GetStarted["steps"][number];
type StepId = Step["id"];

const Check = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden><path d="m5 12 5 5 9-10" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
);
const channelName = (t: string) => (t === "channel-telegram" ? "Telegram" : t === "slack" ? "Slack" : t === "channel-push" ? "the phone app" : t === "whatsapp" ? "WhatsApp" : t);

const titleOf = (id: StepId, gs: GetStarted) =>
  id === "model" ? "Connect a model" : id === "teammate" ? (gs.teammate ? `Meet ${gs.teammate.name}` : "Connect your mail and calendar") : "Choose where we reach you";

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

/** What setup came to, in a line. */
function summary(gs: GetStarted): string {
  const bits: string[] = [];
  for (const s of gs.steps) {
    if (s.id === "teammate") bits.push(`${gs.teammate?.name ?? "Teammate"} ${s.state === "done" ? "started" : "skipped"}`);
    else if (s.id === "reach") bits.push(s.state === "done" ? (gs.reach.transports.length ? `${channelName(gs.reach.transports[0]!)} connected` : "Board only") : "Channel skipped");
  }
  return `${bits.join(", ")}.`;
}

/** The teammate's first look, in a line: what its latest run did. */
const LOOK: Record<NonNullable<GetStarted["teammate"]>["look"], (name: string) => string> = {
  none: (name) => `${name} can read what you have connected. Open their page to see what they do.`,
  running: (name) => `${name} is taking a first look at what you have connected. Open their page to follow it.`,
  done: (name) => `${name} has taken a first look at what you have connected. Open their page to see it.`,
  failed: (name) => `${name}'s first look didn't finish. Open their page to see why.`,
};

function Item({ n, step, title, tag, status, href, after, open, onToggle, children }: { n: number; step: Step; title: string; tag?: string; status?: string; href?: string; after?: ReactNode; open: boolean; onToggle: () => void; children: ReactNode }) {
  const done = step.state === "done";
  const skipped = step.state === "skipped";
  return (
    <li className={`gs-item ${step.state}${open ? " open" : ""}`}>
      <button type="button" className="gs-item-btn" aria-expanded={open} onClick={onToggle}>
        <span className="gs-mark" aria-hidden>{done ? <Check /> : n}</span>
        <span className="gs-title">{title}</span>
        {tag && !done && <Tag tone="accent">{tag}</Tag>}
        <span className="gs-state">{done ? "Done" : skipped ? "Skipped" : ""}</span>
        <svg className="gs-chev" width="14" height="14" viewBox="0 0 16 16" aria-hidden><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      <div className="gs-body" hidden={!open}>{done ? <p className="gs-text">All set.</p> : children}</div>
      {/* The teammate's first look stays in view (not folded into the step) while its trial runs or after it fails. */}
      {status && <p className="gs-text gs-look">{status} {href && <a href={href}>Open their page</a>}{after}</p>}
    </li>
  );
}

/** Nothing a teammate reads is connected yet: the one action opens a chat in which Aiden walks them through connecting their mail and calendar. */
function ConnectEmail({ modelReady, onSignIn }: { modelReady: boolean; onSignIn: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // One request id until the chat lands: a press retried after a lost answer recovers the chat already started.
  const request = useRef(sendRequests());
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      const text = "Help me connect my email.";
      const { task } = await chatApi.start("chief-of-staff", text, request.current.idFor(text));
      request.current.landed();
      openAsk({ chat: task });
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <>
      <p className="gs-text">Your team starts with what it can read: your mail and calendar. Aiden walks you through connecting them, one step at a time.</p>
      <div className="gs-actions">
        {/* Aiden's chat can't start (he is off, say): the Connections page is the way, so it becomes the one primary action. */}
        <Button variant={error ? "default" : "primary"} disabled={busy || !modelReady} onClick={() => void start()}>{busy ? "Starting…" : "Connect your email"}</Button>
        <LinkButton href="#/connections" {...(error ? { variant: "primary" as const } : {})}>Open Connections</LinkButton>
        {!modelReady && <span className="gs-hint">Connect a model first: Aiden needs one to guide you.</span>}
      </div>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </>
  );
}

/** The teammate Get started recommends, as the Hire page lists it (its ref, module and the connections it reads). */
function useTeammateRow(key: string | undefined, onSignIn: () => void) {
  const [row, setRow] = useState<TeammateRow | null>(null);
  const load = useCallback(() => (key ? agentsApi.teammates().then((t) => setRow(t.rows.find((r) => r.key === key) ?? null), (e) => (e instanceof SignInRequired ? onSignIn() : setRow(null))) : Promise.resolve()), [key, onSignIn]);
  useEffect(() => void load(), [load]);
  return row;
}

/** Starts a teammate (its paused routines resume and its first look is filed); says why when it can't. */
function useStart(row: TeammateRow | null, reload: () => Promise<unknown>, onSignIn: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [noModel, setNoModel] = useState(false);
  // The start landed: said at once, since Home's own first-look state may stay "none" (a teammate without a first-look routine).
  const [started, setStarted] = useState(false);
  const run = (go: (ref: string) => Promise<unknown>) => async () => {
    if (!row) return;
    setBusy(true);
    setError("");
    setNoModel(false);
    try {
      const r = await go(row.ref);
      if (r && typeof r === "object" && "retried" in r && !r.retried) throw new Error(`${row.name}'s first look couldn't start again: check that what it reads is still connected.`);
      setStarted(true);
      await reload();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else (setError((e as Error).message), setNoModel(e instanceof HttpStatusError && e.code === "model_not_ready"));
    }
    setBusy(false);
  };
  return { busy, error, noModel, started, start: run(agentsApi.start), retry: run(agentsApi.retry) };
}

/** A first look that didn't finish: runs it again (the kernel files its failed runs once per press), then Home reads the look anew. */
function TryAgain({ t, onSignIn, reload }: { t: NonNullable<GetStarted["teammate"]>; onSignIn: () => void; reload: () => Promise<unknown> }) {
  const row = useTeammateRow(t.key, onSignIn);
  const { busy, error, retry } = useStart(row, reload, onSignIn);
  return (
    <>
      <Button size="sm" className="press" disabled={busy || !row} onClick={() => void retry()}>{busy ? "Starting…" : "Try again"}</Button>
      {error && <span className="gs-error" role="alert">{error}</span>}
    </>
  );
}

/** The recommended teammate: what it does, what it reads (each connection opens its Connect), and Start. Once started, its first look. */
function TeammateItem({ t, modelReady, onSignIn, reload }: { t: NonNullable<GetStarted["teammate"]>; modelReady: boolean; onSignIn: () => void; reload: () => Promise<unknown> }) {
  const row = useTeammateRow(t.key, onSignIn);
  const { busy, error, noModel, started, start } = useStart(row, reload, onSignIn);
  const startable = row?.onTeam === true && t.look === "none" && !started;
  return (
    <>
      <p className="gs-text">{row?.sample || LOOK[t.look](t.name)}</p>
      {row && row.connections.length > 0 && (
        <ul className="gs-needs" aria-label={`What ${t.name} reads`}>
          {row.connections.map((m) => (
            <li key={m}>
              <span>{moduleTitle(m)}</span>
              <LinkButton size="sm" href={`#/connections?connect=${encodeURIComponent(m)}`}>Connect</LinkButton>
            </li>
          ))}
        </ul>
      )}
      {t.look !== "none" && <p className="gs-text">{LOOK[t.look](t.name)}</p>}
      <div className="gs-actions">
        {startable ? <Button variant="primary" className="press" disabled={busy || !modelReady} onClick={() => void start()}>{busy ? "Starting…" : `Start ${t.name}`}</Button> : <LinkButton variant="primary" href={`#/agents/t/${t.key}`}>Open {t.name}</LinkButton>}
        {t.look === "failed" && <TryAgain t={t} onSignIn={onSignIn} reload={reload} />}
        {startable && !modelReady && <span className="gs-hint">{t.name} takes a first look as soon as a model is connected.</span>}
      </div>
      {started && t.look === "none" && <p className="gs-text" role="status">{t.name} is started.</p>}
      {error && <p className="gs-error" role="alert">{error}{noModel && <> <a href="#/settings/model">Connect a model</a></>}</p>}
    </>
  );
}

function Body({ id, gs, onSignIn, reload }: { id: StepId; gs: GetStarted; onSignIn: () => void; reload: () => Promise<unknown> }) {
  if (id === "model")
    return (
      <>
        <p className="gs-text">Aiden and your team think with an AI model. Pick where it comes from: your plan or a key. Nothing else here waits on it.</p>
        {/* "auth" also means never connected, so only a reached limit gets its own line. */}
        {gs.model.state === "quota" && <p className="gs-text gs-warn">Your model usage or credit limit is reached.</p>}
        <div className="gs-actions"><LinkButton variant="primary" href="#/settings/model">Connect a model</LinkButton></div>
      </>
    );
  if (id === "teammate")
    return gs.teammate ? <TeammateItem t={gs.teammate} modelReady={gs.model.ready} onSignIn={onSignIn} reload={reload} /> : <ConnectEmail modelReady={gs.model.ready} onSignIn={onSignIn} />;
  const on = gs.reach.transports[0];
  return (
    <>
      <p className="gs-text">Your morning brief and anything that needs you arrive where you choose, with buttons to decide in one tap. Everything also shows on this board.</p>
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
export function GetStartedCard({ gs, reload, onSignIn }: { gs: GetStarted; reload: () => Promise<unknown>; onSignIn: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<StepId | null | undefined>(undefined);
  // A step taken back from the summary opens the card again (setup stays finished on the kernel's side).
  const [reopened, setReopened] = useState(false);
  const [dismissed, setDismissed] = useState(readDismissed);
  const steps = gs.steps;
  // The first item left is open until the owner opens another.
  const shown = open === undefined ? steps.find((s) => s.state === "todo")?.id ?? null : open;
  // Skip, or take the skip back: the model step can't be skipped (nothing runs without one).
  const skip = async (step: "teammate" | "reach", skipped: boolean) => {
    setBusy(true);
    setError("");
    try {
      await homeApi.skipStep(step, skipped);
      await reload();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError((e as Error).message);
    }
    setBusy(false);
  };
  if (gs.phase === "done" && !reopened) {
    if (dismissed) return null;
    const skipped = steps.filter((x) => x.state !== "done");
    return (
      <section className="gs-card gs-done enter" aria-label="Get started">
        <span className="gs-done-mark" aria-hidden><Check /></span>
        <div className="gs-done-text">
          <b>You're set up</b>
          <span>{summary(gs)}</span>
          {skipped.length > 0 && (
            <span className="gs-done-skipped">
              {skipped.map((x) => <Button key={x.id} variant="quiet" size="sm" disabled={busy} onClick={() => void (x.state === "skipped" && x.id !== "model" ? skip(x.id, false) : Promise.resolve()).then(() => (setOpen(x.id), setReopened(true)))}>Set up: {titleOf(x.id, gs)}</Button>)}
            </span>
          )}
        </div>
        <Button variant="quiet" onClick={() => (setDismissed(true), keepDismissed())}>Dismiss</Button>
      </section>
    );
  }
  const finish = async () => {
    setBusy(true);
    setError("");
    try {
      await homeApi.finishGetStarted();
      await reload();
      // Back to the summary: a step taken back earlier no longer holds the card open.
      setReopened(false);
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <section className="gs-card enter" aria-label="Get started">
      <header className="gs-head">
        <h2>Get started</h2>
        <span className="gs-count">{steps.filter((s) => s.state === "done").length} of {steps.length} done</span>
      </header>
      <div className="gs-bars" aria-hidden>{steps.map((s) => <i key={s.id} className={s.state === "done" ? "on" : ""} />)}</div>
      <ol className="gs-items">
        {steps.map((s, i) => {
          const skippable = s.id === "model" ? null : s.id;
          return (
          <Item key={s.id} n={i + 1} step={s} title={titleOf(s.id, gs)} open={shown === s.id} onToggle={() => setOpen(shown === s.id ? null : s.id)} tag={s.id === "model" ? "Required" : undefined} status={s.id === "teammate" && gs.teammate && s.state === "done" ? LOOK[gs.teammate.look](gs.teammate.name) : undefined} href={gs.teammate ? `#/agents/t/${gs.teammate.key}` : undefined} after={s.id === "teammate" && gs.teammate?.look === "failed" && s.state === "done" ? <TryAgain t={gs.teammate} onSignIn={onSignIn} reload={reload} /> : undefined}>
            {!skippable ? (
              <Body id={s.id} gs={gs} onSignIn={onSignIn} reload={reload} />
            ) : s.state === "skipped" ? (
              <>
                <p className="gs-text">You skipped this. It is here whenever you want it.</p>
                <div className="gs-actions"><Button size="sm" disabled={busy} onClick={() => void skip(skippable, false)}>Set it up</Button></div>
              </>
            ) : (
              <>
                <Body id={s.id} gs={gs} onSignIn={onSignIn} reload={reload} />
                <div className="gs-actions"><Button variant="quiet" size="sm" disabled={busy} title="Skip this step: you can still set it up later" onClick={() => void skip(skippable, true)}>Skip this step</Button></div>
              </>
            )}
          </Item>
          );
        })}
      </ol>
      <p className="gs-skip"><Button variant="quiet" size="sm" disabled={busy} title="Skip what is left: you can still set each thing up later" onClick={() => void finish()}>{busy ? "Finishing…" : "Finish setup"}</Button></p>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </section>
  );
}

const STARTER = "What can you help me with before I connect anything?";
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
    { id: "hire", title: "Hire a teammate", text: "Describe the job in one sentence.", action: <LinkButton size="sm" href="#/agents/hire">Open Hire</LinkButton> },
    { id: "phone", title: "Decide from your phone", text: `Cards that need you arrive ${where ? `in ${where}` : "in your chosen channel"}. One tap approves.` },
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
    homeApi.tips(body).then(reload, (e: unknown) => setError(String((e as Error)?.message ?? e).slice(0, 300)));
  };
  return (
    <section className="gs-tips ui-card enter" aria-label="Tips" style={{ "--i": 7 } as CSSProperties}>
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
