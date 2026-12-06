// Home's setup (the board's only onboarding): the Get started card with one expanding item per thing left, the Ask Aiden box,
// the background first-look card and the Tips. What is left comes from the server (src/get-started.ts derives it from the
// instance's own state); only skips, the dismissal, the start and the tips choices are saved. Nothing here waits on a model.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { MODEL_FIRST } from "../../src/model-first";
import { SignInRequired, admin, api, type SetupFlowView } from "./api";
import { openAsk } from "./AskAiden";
import { ConnectButton, useConnectNeeded } from "./Connect";
import { useEvents, useLive } from "./events";
import { SetupFlow } from "./SetupFlow";
import { askKey } from "./Shell";
import { TeammateSetup, moduleTitle, quoted } from "./TeammateSetup";
import type { GetStartedStep, GetStartedView, SettingChange } from "./types";
import { Button, LinkButton, OptionCard, StatusDot, Tag } from "./ui";
import "./get-started.css";

type Step = GetStartedView["steps"][number];
type Team = NonNullable<GetStartedView["teammate"]>;

/** Home's setup state: null for anyone but the owner (and until read). Re-read on events, on focus and every 15 s. */
export function useGetStarted(onSignIn: () => void) {
  const [gs, setGs] = useState<GetStartedView | null>(null);
  const load = useCallback(
    () => api.getStarted().then(setGs, (e) => (e instanceof SignInRequired ? onSignIn() : undefined)),
    [onSignIn],
  );
  useLive(["home", "setup", "connections"], load, 15_000);
  // Back from the model step (a kernel page in another tab or this one): read again.
  useEffect(() => {
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);
  const act = useCallback(
    (a: Parameters<typeof api.getStartedDo>[0]) =>
      api.getStartedDo(a).then(load, (e) => (e instanceof SignInRequired ? onSignIn() : Promise.reject(e))),
    [load, onSignIn],
  );
  return { gs, reload: load, act };
}
type Act = ReturnType<typeof useGetStarted>["act"];

const searchKey = askKey.replace("J", "K");

// ------------------------------------------------------------------------------------------------------ the card

const Check = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden><path d="m5 12 5 5 9-10" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
);

/** The Get started card while anything is left, a one-line summary (with Dismiss) once nothing is, and nothing after Dismiss. */
export function GetStartedCard({ gs, reload, act, onSignIn }: { gs: GetStartedView; reload: () => Promise<unknown>; act: Act; onSignIn: () => void }) {
  const [error, setError] = useState("");
  const run = async (f: () => Promise<unknown>) => {
    setError("");
    try {
      await f();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const steps = gs.steps;
  const firstTodo = steps.find((s) => s.state === "todo")?.id;
  const [open, setOpen] = useState<GetStartedStep | null | undefined>(undefined);
  // The first item left is open until the owner opens another.
  const shown = open === undefined ? firstTodo ?? null : open;
  if (gs.phase === "hidden") return null;
  const done = steps.filter((s) => s.state === "done").length;
  if (gs.phase === "done") {
    const skipped = steps.filter((x) => x.state === "skipped");
    return (
      <section className="gs-card gs-done enter" aria-label="Get started">
        <span className="gs-done-mark" aria-hidden><Check /></span>
        <div className="gs-done-text">
          <b>You're set up</b>
          <span>{summary(gs)}</span>
          {skipped.length > 0 && (
            <span className="gs-done-skipped">
              {skipped.map((x) => <Button key={x.id} variant="quiet" size="sm" onClick={() => void run(() => act({ action: "skip", step: x.id as Exclude<GetStartedStep, "model">, skipped: false }))}>Set up: {titleOf(x.id, gs)}</Button>)}
            </span>
          )}
        </div>
        <Button variant="quiet" onClick={() => void run(() => act({ action: "dismiss" }))}>Dismiss</Button>
      </section>
    );
  }
  const body = (id: GetStartedStep, isOpen: boolean): ReactNode => {
    if (id === "model") return <ModelItem gs={gs} />;
    if (id === "teammate") return gs.teammate ? <TeammateItem t={gs.teammate} modelReady={gs.model.ready} reload={reload} act={act} onSignIn={onSignIn} run={run} /> : <ConnectEmailItem modelReady={gs.model.ready} onSignIn={onSignIn} />;
    return <ReachItem gs={gs} open={isOpen} reload={reload} onSignIn={onSignIn} />;
  };
  return (
    <section className="gs-card enter" aria-label="Get started">
      <header className="gs-head">
        <h2>Get started</h2>
        <span className="gs-count">{done} of {steps.length} done</span>
      </header>
      <div className="gs-bars" aria-hidden>{steps.map((s) => <i key={s.id} className={s.state === "done" ? "on" : ""} />)}</div>
      <ol className="gs-items">
        {steps.map((s, i) => (
          <Item key={s.id} n={i + 1} step={s} title={titleOf(s.id, gs)} open={shown === s.id} onToggle={() => setOpen(shown === s.id ? null : s.id)} canSkip={s.id !== "model"} onSkip={() => void run(() => act({ action: "skip", step: s.id as Exclude<GetStartedStep, "model"> }))} onUnskip={() => void run(() => act({ action: "skip", step: s.id as Exclude<GetStartedStep, "model">, skipped: false }))} tag={s.id === "model" ? "Required" : undefined}>
            {body(s.id, shown === s.id)}
          </Item>
        ))}
      </ol>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </section>
  );
}

const titleOf = (id: GetStartedStep, gs: GetStartedView) =>
  id === "model" ? "Connect a model" : id === "teammate" ? (gs.teammate ? `Set up ${gs.teammate.row.name}` : "Connect your email") : "Choose where we reach you";

function summary(gs: GetStartedView): string {
  const bits: string[] = [];
  for (const s of gs.steps) {
    if (s.id === "teammate") bits.push(`${gs.teammate?.row.name ?? "Teammate"} ${s.state === "done" ? "started" : "skipped"}`);
    else if (s.id === "reach") bits.push(s.state === "done" ? (gs.reach.transports.length ? `${channelName(gs.reach.transports[0]!)} connected` : "Board only") : "Channel skipped");
  }
  return `${bits.join(", ")}.`;
}
const channelName = (t: string) => (t === "channel-telegram" ? "Telegram" : t === "slack" ? "Slack" : t === "channel-push" ? "Phone app" : t === "whatsapp" ? "WhatsApp" : t);

function Item({ n, step, title, tag, open, onToggle, canSkip, onSkip, onUnskip, children }: { n: number; step: Step; title: string; tag?: string; open: boolean; onToggle: () => void; canSkip: boolean; onSkip: () => void; onUnskip: () => void; children: ReactNode }) {
  const state = step.state;
  return (
    <li className={`gs-item ${state}${open ? " open" : ""}`}>
      <button type="button" className="gs-item-btn" aria-expanded={open} onClick={onToggle}>
        <span className="gs-mark" aria-hidden>{state === "done" ? <Check /> : n}</span>
        <span className="gs-title">{title}</span>
        {tag && state !== "done" && <Tag tone="accent">{tag}</Tag>}
        <span className="gs-state">{state === "done" ? "Done" : state === "skipped" ? "Skipped" : ""}</span>
        <svg className="gs-chev" width="14" height="14" viewBox="0 0 16 16" aria-hidden><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      <div className="gs-body" hidden={!open}>
        {state === "done" ? <p className="gs-text">All set.</p> : children}
        {state === "skipped" && <p><Button variant="quiet" size="sm" onClick={onUnskip}>Set it up now</Button></p>}
        {state === "todo" && canSkip && <p className="gs-skip"><Button variant="quiet" size="sm" onClick={onSkip}>Skip for now</Button></p>}
      </div>
    </li>
  );
}

// ------------------------------------------------------------------------------------------------------ the items

function ModelItem({ gs }: { gs: GetStartedView }) {
  return (
    <>
      <p className="gs-text">Aiden and your team think with an AI model. Pick where it comes from: your plan or a key. Nothing else here waits on it.</p>
      {gs.model.state !== "ready" && <p className="gs-text gs-warn">{gs.model.state === "quota" ? "Your model usage or credit limit is reached." : "The sign-in expired or was revoked."}</p>}
      <div className="gs-actions">
        {admin.url ? <LinkButton variant="primary" href={`${admin.url}/setup/model`}>Connect a model</LinkButton> : <LinkButton variant="primary" href="#/settings/model">Connect a model</LinkButton>}
      </div>
    </>
  );
}

/** Nothing a teammate reads is connected yet: the one action is Aiden's guided setup (the connect-something skill walks the Google steps). */
function ConnectEmailItem({ modelReady, onSignIn }: { modelReady: boolean; onSignIn: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      const { identifier } = await api.newChat("Help me connect my email.");
      openAsk({ chat: identifier });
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
        <Button variant="primary" className="press" disabled={busy || !modelReady} onClick={() => void start()}>{busy ? "Starting…" : "Connect your email"}</Button>
        {!modelReady && <span className="gs-hint">Connect a model first: Aiden needs one to guide you.</span>}
      </div>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </>
  );
}

function TeammateItem({ t, modelReady, reload, act, onSignIn, run }: { t: Team; modelReady: boolean; reload: () => Promise<unknown>; act: Act; onSignIn: () => void; run: (f: () => Promise<unknown>) => Promise<void> }) {
  const row = t.row;
  const [busy, setBusy] = useState(false);
  const needed = useConnectNeeded({ signIn: true });
  const flows = row.connections;
  return (
    <>
      <p className="gs-text">{row.description || row.job}</p>
      {row.sample && <blockquote className="gs-sample"><span>Sample result</span>{quoted(row.sample)}</blockquote>}
      {(t.wanted || t.started) ? (
        <div className="gs-setup">
          {t.wanted && <TeammateSetup row={row} hold={!modelReady} onDone={() => void reload()} onSignIn={onSignIn} />}
          {t.started && <p className="gs-text"><StatusDot tone="ok">{row.name} is on</StatusDot></p>}
        </div>
      ) : (
        <>
          {flows.length > 0 && (
            <ul className="gs-needs" aria-label={`What ${row.name} reads`}>
              {flows.map((m) => {
                const c = needed.get(m);
                // This list is what the teammate reads: only a sign-in still owed; a connected one is not a setup step here.
                return (
                  <li key={m}>
                    <span>{moduleTitle(m)}</span>
                    {c && !c.connected ? <ConnectButton c={c.c} size="sm" word={c.word} /> : <LinkButton size="sm" href={`#/setup/${m}`}>Set up</LinkButton>}
                  </li>
                );
              })}
            </ul>
          )}
          <div className="gs-actions">
            <Button variant="primary" className="press" disabled={busy} onClick={() => { setBusy(true); void run(() => act({ action: "start", ref: row.ref })).finally(() => setBusy(false)); }}>
              {busy ? "Starting…" : `Start ${row.name}`}
            </Button>
            {!modelReady && <span className="gs-hint">{row.name} takes a first look as soon as a model is connected.</span>}
          </div>
        </>
      )}
    </>
  );
}

type Reach = "channel-telegram" | "slack" | "board";
type Test = { busy: boolean; sent?: boolean; reason?: string };

/** Where the team reaches the owner: Telegram, Slack or the board alone. A channel that is set up gets a test message the moment it is picked. */
function ReachItem({ gs, open, reload, onSignIn }: { gs: GetStartedView; open: boolean; reload: () => Promise<unknown>; onSignIn: () => void }) {
  const current = gs.reach.transports;
  const [pick, setPick] = useState<Reach>(() => (!gs.reach.set ? "channel-telegram" : current.length === 0 ? "board" : current[0] === "slack" ? "slack" : "channel-telegram"));
  const [flows, setFlows] = useState<SetupFlowView[] | null>(null);
  const [tests, setTests] = useState<Partial<Record<Reach, Test>>>({});
  const [saving, setSaving] = useState(false);
  // Filed, not yet applied: the item is done when the compiled setting says so (read again every few seconds meanwhile).
  const [applying, setApplying] = useState(false);
  // The owner picked a channel (or asked for the test): only then does a message go out.
  const [chosen, setChosen] = useState(false);
  const [error, setError] = useState("");
  const readFlows = useCallback(() => api.setupFlows().then((r) => setFlows(r.flows), (e) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message))), [onSignIn]);
  useEffect(() => void readFlows(), [readFlows, open]);
  // Slack or Telegram set up in another tab or its own page: read again when it says so or the owner comes back.
  useEvents(["setup", "connections"], readFlows);
  useEffect(() => {
    window.addEventListener("focus", readFlows);
    return () => window.removeEventListener("focus", readFlows);
  }, [readFlows]);
  const flow = pick === "board" ? undefined : flows?.find((f) => f.module === pick);
  const ready = pick === "board" || (!!flow && (pick === "slack" ? !!flow.advanced?.done : flow.done));
  const test: Test = tests[pick] ?? { busy: false };
  const tried = useRef(new Set<Reach>());
  const send = useCallback(async (to: Reach) => {
    if (to === "board") return;
    const set = (t: Test) => setTests((all) => ({ ...all, [to]: t }));
    set({ busy: true });
    try {
      const r = await api.notifyTest(to);
      set({ busy: false, sent: r.sent, reason: r.sent ? undefined : r.off ? "not set up yet" : (r.reason ?? "it wasn't delivered") });
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      set({ busy: false, sent: false, reason: (e as Error).message });
    }
  }, [onSignIn]);
  // The test goes out by itself, once per channel, as soon as the owner has picked it and it is ready.
  useEffect(() => {
    if (!chosen || pick === "board" || !ready || tried.current.has(pick)) return;
    tried.current.add(pick);
    void send(pick);
  }, [chosen, pick, ready, send]);
  useEffect(() => {
    if (!applying || gs.reach.set) return;
    const t = setInterval(() => void reload(), 3_000);
    // A change that doesn't apply within a minute is a failure the owner can retry, not a wait without end.
    const give = setTimeout(() => (setApplying(false), setError("That didn't apply. Try again, or look at the change on the Updates page.")), 60_000);
    return () => (clearInterval(t), clearTimeout(give));
  }, [applying, gs.reach.set, reload]);
  const choose = (to: Reach) => (setPick(to), setChosen(true));
  const title = pick === "slack" ? "Slack" : "Telegram";
  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const want = pick === "board" ? [] : [pick, ...current.filter((x) => x !== pick)];
      const change: SettingChange = { kind: "setting", key: "notify_transports", value: want };
      await api.changeSettings([change]);
      setApplying(true);
      void reload();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError((e as Error).message);
    }
    setSaving(false);
  };
  return (
    <>
      <p className="gs-text">Your morning brief and anything that needs you arrive here, with buttons to decide in one tap. Everything also shows on this board.</p>
      <div className="gs-options" role="radiogroup" aria-label="Where your team reaches you">
        <OptionCard type="radio" name="reach" value="channel-telegram" checked={pick === "channel-telegram"} onChange={() => choose("channel-telegram")} title="Telegram" badge={<Tag tone="ok">Recommended</Tag>} sub="Brief and one-tap decisions in a chat." />
        <OptionCard type="radio" name="reach" value="slack" checked={pick === "slack"} onChange={() => choose("slack")} title="Slack" sub="A direct message from AidenHQ in your Slack." />
        <OptionCard type="radio" name="reach" value="board" checked={pick === "board"} onChange={() => choose("board")} title="Board only" sub="Nothing is pushed; check Home when you want." />
      </div>
      {open && pick === "channel-telegram" && flow && !ready && <div className="gs-flow"><SetupFlow key={pick} inline module={pick} onDone={() => void readFlows()} onSignIn={onSignIn} /></div>}
      {pick === "slack" && !ready && <p className="gs-text">Slack messages come from your own Slack app. <a href="#/setup/slack">Set it up</a>, then come back here.</p>}
      {pick !== "board" && ready && !chosen && <p className="gs-text"><Button size="sm" onClick={() => setChosen(true)}>Send a test message</Button></p>}
      {pick === "slack" && ready && <p className="gs-hint">Slack carries messages and questions. Approval cards go to your next channel, or stay on this board.</p>}
      {pick !== "board" && ready && chosen && (
        <p className="gs-text" role="status">
          {test.busy ? "Sending a test message…" : test.sent ? <StatusDot tone="ok">Sent ✓ · check your {pick === "slack" ? "Slack" : "Telegram"}</StatusDot> : test.reason ? <span className="gs-warn">Not sent: {test.reason}. <button type="button" className="link-btn" onClick={() => void send(pick)}>Try again</button></span> : null}
        </p>
      )}
      <div className="gs-actions">
        <Button variant="primary" className="press" disabled={saving || applying || !ready || (pick !== "board" && test.busy)} onClick={() => void save()}>
          {saving ? "Saving…" : applying && !gs.reach.set ? "Applying…" : pick === "board" ? "Use the board only" : `Use ${title}`}
        </Button>
        {applying && !gs.reach.set && <span className="gs-hint" role="status">Saved. It takes effect in a moment.</span>}
      </div>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </>
  );
}

// ------------------------------------------------------------------------------------------------------ first look

/** The teammate's first look runs in the background; until its results land on Home, this says where it stands. */
export function FirstLook({ gs, reload, onSignIn }: { gs: GetStartedView; reload: () => Promise<unknown>; onSignIn: () => void }) {
  const [retrying, setRetrying] = useState(false);
  const [why, setWhy] = useState("");
  const t = gs.teammate;
  if (!t || !(t.wanted || (t.started && (t.look === "running" || t.look === "failed")))) return null;
  const n = t.row.name;
  const waitingOn = [...(gs.model.ready ? [] : ["a model"]), ...t.row.connections.map((m) => moduleTitle(m))];
  return (
    <section className="gs-look enter" aria-label={`${n}'s first look`}>
      {t.look === "failed" ? (
        <>
          <StatusDot tone="failed"><b>{n}'s first look didn't finish.</b></StatusDot>
          {" "}
          <Button size="sm" disabled={retrying} onClick={() => { setRetrying(true); setWhy(""); void api.teammateStart(t.row.ref, {}).then(reload, (e) => (e instanceof SignInRequired ? onSignIn() : setWhy((e as Error).message))).finally(() => setRetrying(false)); }}>{retrying ? "Starting…" : "Try again"}</Button>
          {why && <span className="gs-error" role="alert"> {why}</span>}
          {" "}
          <a href={`#/team/${t.row.key}`}>Open {n}'s page</a>
        </>
      ) : t.wanted && waitingOn.length ? (
        <StatusDot tone="idle"><b>{n} is queued.</b> The first look starts once {waitingOn.join(" and ")} {waitingOn.length === 1 && waitingOn[0] !== "a model" ? "is" : waitingOn.length === 1 ? "is" : "are"} connected.</StatusDot>
      ) : (
        <StatusDot tone="working"><b>{n} is taking a first look.</b> Results land here.</StatusDot>
      )}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------------ Ask Aiden

const STARTER = "What can you help me with before I connect anything?";
const ASK_DRAFT = "draft:home-ask";

/** Home's ask box: a suggested question, prefilled and never sent for the owner. Secondary while Get started is open (one primary per screen). */
export function HomeAsk({ secondary, onSignIn }: { secondary: boolean; onSignIn: () => void }) {
  // The words stay until they are sent, across the trip to the model step and back.
  const [text, setText] = useState(() => {
    try {
      return localStorage.getItem(ASK_DRAFT) || STARTER;
    } catch {
      return STARTER;
    }
  });
  const latest = useRef(text);
  const edit = (t: string) => {
    latest.current = t;
    setText(t);
    try {
      if (t && t !== STARTER) localStorage.setItem(ASK_DRAFT, t);
      else localStorage.removeItem(ASK_DRAFT);
    } catch {
      /* ignore: a draft kept in memory only */
    }
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const sent = text;
      const { identifier } = await api.newChat(text.trim());
      // Words typed while it was sending are the next question: only the sent draft is cleared.
      if (latest.current === sent) edit("");
      openAsk({ chat: identifier });
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <section className="gs-ask ui-card enter" aria-label="Ask Aiden">
      <label className="gs-ask-label" htmlFor="home-ask">Ask Aiden</label>
      <textarea id="home-ask" rows={2} value={text} onChange={(e) => edit(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send(); }} />
      <div className="gs-actions">
        <Button variant={secondary ? "default" : "primary"} className="press" disabled={busy || !text.trim()} onClick={() => void send()}>{busy ? "Sending…" : "Ask Aiden"}</Button>
        {text === STARTER && !error && <span className="gs-hint">A suggested first question. Replace it with your own.</span>}
      </div>
      {error && (
        <p className="gs-error" role="alert">
          {error.startsWith(MODEL_FIRST) ? <>{error} <a href={admin.url ? `${admin.url}/setup/model` : "#/settings/model"}>Connect a model</a></> : error}
        </p>
      )}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------------ tips

interface Tip { id: string; title: string; text: ReactNode; action?: ReactNode }

function tipsFor(gs: GetStartedView): Tip[] {
  // Only a channel the owner chose is named; the default list isn't his choice yet.
  const chosen = gs.reach.set ? gs.reach.transports[0] : undefined;
  const where = chosen ? channelName(chosen) : "";
  const name = gs.teammate?.row.name;
  return [
    { id: "talk", title: "Talk to Aiden", text: <>Press <kbd>{askKey}</kbd> on any page{where ? `, or message him on ${where}` : ""}.</>, action: <Button size="sm" onClick={() => openAsk()}>Try it</Button> },
    { id: "cc", title: "cc an agent", text: <>Write “cc {name ?? "a teammate's name"}” in any Slack, Telegram or email thread of yours and they pick it up.</> },
    { id: "others", title: "Others can reach your agents too", text: "Teammates can DM or @mention your Slack bot, or email an agent's address." },
    { id: "hire", title: "Hire a teammate", text: "Describe the job in one sentence.", action: <LinkButton size="sm" href="#/team/hire">Open Team</LinkButton> },
    { id: "phone", title: "Decide from your phone", text: `Cards that need you arrive ${where ? `in ${where}` : "in your chosen channel"}. One tap approves.` },
    { id: "search", title: "Search everything", text: <>Press <kbd>{searchKey}</kbd> from anywhere.</> },
  ];
}

export function Tips({ gs, act }: { gs: GetStartedView; act: Act }) {
  const tips = tipsFor(gs).filter((t) => !gs.tips.dismissed.includes(t.id));
  const [error, setError] = useState("");
  if (gs.tips.hidden || !tips.length) return null;
  const say = (a: Parameters<Act>[0]) => {
    setError("");
    void act(a).catch((e) => setError(String((e as Error)?.message ?? e).slice(0, 300)));
  };
  return (
    <section className="gs-tips ui-card enter" aria-label="Tips" style={{ "--i": 4 } as CSSProperties}>
      <header className="gs-tips-head">
        <h2>Tips</h2>
        <button type="button" className="link-btn" onClick={() => say({ action: "tips", hidden: true })}>Hide tips</button>
      </header>
      <ul>
        {tips.map((t) => (
          <li key={t.id} className="gs-tip">
            <div className="gs-tip-text"><b>{t.title}</b><span>{t.text}</span></div>
            {t.action}
            <button type="button" className="gs-x" aria-label={`Dismiss: ${t.title}`} onClick={() => say({ action: "tip", id: t.id })}>
              <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </section>
  );
}
