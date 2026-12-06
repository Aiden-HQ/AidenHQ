// Home's setup: the Get started card with one expanding item per thing left, and the Ask Aiden box under it. What is left comes
// from the kernel's `Home.getStarted`; each item opens the page that does it (Settings, Connections, Agents), so a thing is set
// up in one place only. "Finish setup" skips what is left (`POST /api/get-started`). Nothing here waits on a model.
import { useState, type ReactNode } from "react";
import { openAsk } from "./AskAiden";
import { SignInRequired } from "./kernel";
import { homeApi, type GetStarted } from "./kernel-home";
import { Button, LinkButton, Tag } from "./ui";
import "./get-started.css";

type Step = GetStarted["steps"][number];
type StepId = Step["id"];

const Check = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden><path d="m5 12 5 5 9-10" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
);
const channelName = (t: string) => (t === "channel-telegram" ? "Telegram" : t === "slack" ? "Slack" : t === "channel-push" ? "the phone app" : t === "whatsapp" ? "WhatsApp" : t);

const titleOf = (id: StepId, gs: GetStarted) =>
  id === "model" ? "Connect a model" : id === "teammate" ? (gs.teammate ? `Meet ${gs.teammate.name}` : "Connect your mail and calendar") : "Choose where we reach you";

function Item({ n, step, title, tag, open, onToggle, children }: { n: number; step: Step; title: string; tag?: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  const done = step.state === "done";
  return (
    <li className={`gs-item ${step.state}${open ? " open" : ""}`}>
      <button type="button" className="gs-item-btn" aria-expanded={open} onClick={onToggle}>
        <span className="gs-mark" aria-hidden>{done ? <Check /> : n}</span>
        <span className="gs-title">{title}</span>
        {tag && !done && <Tag tone="accent">{tag}</Tag>}
        <span className="gs-state">{done ? "Done" : ""}</span>
        <svg className="gs-chev" width="14" height="14" viewBox="0 0 16 16" aria-hidden><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      <div className="gs-body" hidden={!open}>{done ? <p className="gs-text">All set.</p> : children}</div>
    </li>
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
  if (id === "teammate")
    return gs.teammate ? (
      <>
        <p className="gs-text">{gs.teammate.name} can read what you have connected. Open their page to see what they do and start their first look.</p>
        <div className="gs-actions"><LinkButton variant="primary" href={`#/agents/${gs.teammate.key}`}>Open {gs.teammate.name}</LinkButton></div>
      </>
    ) : (
      <>
        <p className="gs-text">Your team starts with what it can read: your mail and calendar. Connect them and a teammate picks them up.</p>
        <div className="gs-actions"><LinkButton variant="primary" href="#/connections">Open Connections</LinkButton></div>
      </>
    );
  const on = gs.reach.transports[0];
  return (
    <>
      <p className="gs-text">Your morning brief and anything that needs you arrive where you choose, with buttons to decide in one tap. Everything also shows on this board.</p>
      {gs.reach.set && <p className="gs-text">{on ? `Reaching you on ${channelName(on)}.` : "Board only: nothing is pushed."}</p>}
      <div className="gs-actions"><LinkButton variant="primary" href="#/settings/notifications">Choose where</LinkButton></div>
    </>
  );
}

/** The Get started card while anything is left; nothing once setup is finished. */
export function GetStartedCard({ gs, reload, onSignIn }: { gs: GetStarted; reload: () => Promise<unknown>; onSignIn: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<StepId | null | undefined>(undefined);
  if (gs.phase === "done") return null;
  const steps = gs.steps;
  // The first item left is open until the owner opens another.
  const shown = open === undefined ? steps.find((s) => s.state === "todo")?.id ?? null : open;
  const finish = async () => {
    setBusy(true);
    setError("");
    try {
      await homeApi.finishGetStarted();
      await reload();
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
        {steps.map((s, i) => (
          <Item key={s.id} n={i + 1} step={s} title={titleOf(s.id, gs)} open={shown === s.id} onToggle={() => setOpen(shown === s.id ? null : s.id)} tag={s.id === "model" ? "Required" : undefined}>
            <Body id={s.id} gs={gs} />
          </Item>
        ))}
      </ol>
      <p className="gs-skip"><Button variant="quiet" size="sm" disabled={busy} title="Skip what is left: you can still set each thing up later" onClick={() => void finish()}>{busy ? "Finishing…" : "Finish setup"}</Button></p>
      {error && <p className="gs-error" role="alert">{error}</p>}
    </section>
  );
}

const STARTER = "What can you help me with before I connect anything?";

/** Home's ask box: a suggested question, prefilled and never sent for the owner. It opens Ask Aiden with the words in the composer. Secondary while Get started is open (one primary per screen). */
export function HomeAsk({ secondary }: { secondary: boolean }) {
  const [text, setText] = useState(STARTER);
  return (
    <section className="gs-ask ui-card enter" aria-label="Ask Aiden">
      <label className="gs-ask-label" htmlFor="home-ask">Ask Aiden</label>
      <textarea id="home-ask" rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) openAsk({ text: text.trim() }); }} />
      <div className="gs-actions">
        <Button variant={secondary ? "default" : "primary"} className="press" disabled={!text.trim()} onClick={() => openAsk({ text: text.trim() })}>Ask Aiden</Button>
        {text === STARTER && <span className="gs-hint">A suggested first question. Replace it with your own.</span>}
      </div>
    </section>
  );
}
