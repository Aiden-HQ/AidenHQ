// Home's one list, row by row: what an agent asks (answered on the row where the row can show all of it) and the owner's to-dos.
import { useEffect, useState } from "react";
import { CardContent, Decide } from "./ApprovalCard";
import type { Acts, Receipt } from "./HomeDrawer";
import { MateFace } from "./HomeTeam";
import type { NeedRow } from "./kernel-home";
import { LaterMenu } from "./LaterMenu";
import { needDom, needKey, oneTap, type OneRow } from "./needs";
import { usePast } from "./QuestionCard";
import { stoppedFix } from "./run-fix";
import { Button, Input, LinkButton, Monogram, safeHref } from "./ui";
import { ago, closestTo, SOURCE_NAMES } from "./util";

const CONTROLS = "button, a, input, textarea, select, label, form";
/** A card the row can show whole: every argument, and a text short enough to read in place. */
const short = (text: string) => text.length <= 600 && text.split("\n").length <= 10;
const readHere = (c: (NeedRow & { kind: "approval" })["card"]) => c.complete && short(c.body ?? "");

/** Options no longer than this together fit beside the question. */
const FLAT_OPTIONS = 48;

type RowProps<R extends NeedRow = OneRow> = {
  row: R;
  /** The first ask: its button is the page's one filled button. */
  lead: boolean;
  active: boolean;
  receipt: Receipt | null;
  leaving: boolean;
  onGone: () => void;
  /** The row's source, by name ("Open in Slack"). */
  linkLabel: string;
  timezone: string;
  acts: Acts;
  onPick: () => void;
};

const DISMISS = "Close it: it stays in history";

const Source = ({ row, label }: { row: NeedRow; label: string }) =>
  row.link && safeHref(row.link.url) !== "#" ? <a className="hl-src" href={safeHref(row.link.url)} target="_blank" rel="noopener noreferrer">{label} <span aria-hidden>↗</span></a> : null;

const Ended = ({ receipt }: { receipt: Receipt }) => (
  <div className="hl-ended" role="status">
    {receipt.text}
    {receipt.onUndo && <Button size="sm" variant="quiet" onClick={receipt.onUndo}>Undo</Button>}
  </div>
);

/** A failed action was already said (a toast): the buttons come back for another try. */
function useRun() {
  const [busy, setBusy] = useState(false);
  // ignore: a failed action was already said (a toast)
  const run = (f: () => Promise<void>) => async () => (setBusy(true), await f().catch(() => {}), setBusy(false));
  return { busy, setBusy, run };
}

/** A module's live question: how long is left, told as it passes. */
function useTimeLeft(at: string | undefined): string {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!at) return;
    const t = window.setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, [at]);
  if (!at) return "";
  const min = Math.ceil((Date.parse(at) - Date.now()) / 60_000);
  return min <= 0 ? "ended" : min < 90 ? `${min} min left` : `${Math.round(min / 60)}h left`;
}

export function AskRow({ row, lead, active, receipt, leaving, onGone, linkLabel, timezone, acts, onPick, onOpen, pick, onExpired }: RowProps & { onOpen: () => void; pick?: { on: boolean; toggle: () => void } | undefined; onExpired: () => void }) {
  const { busy, setBusy, run } = useRun();
  // The inline comment box: what Comment opens.
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const question = row.kind === "question" ? row.question : null;
  const past = usePast(question?.expiresAt);
  const left = useTimeLeft(question?.expiresAt);
  useEffect(() => {
    // Not while a tap is on its way: the kernel may still take it, and says how it ended.
    if (past && question && !receipt && !busy) onExpired();
  }, [past, !!question, !!receipt, busy]);
  // What an agent said around its question: an answer on the row is offered only where all of it shows.
  const context = row.kind === "answer" && row.question.text.trim() !== row.title.trim() ? row.question.text : null;
  const whole = !context || short(context);
  const who = row.agent?.name;
  const said = context && whole ? "asked you a question" : row.why;
  const why = who ? `${who} · ${said}` : said.replace(/^./, (c) => c.toUpperCase());
  const stopped = row.kind === "open" && !!row.agent;
  const main = (label: string, act: () => void) => <Button size="sm" variant={lead ? "primary" : "default"} className="press" disabled={busy} onClick={act}>{label}</Button>;
  const quiet = (label: string, act: () => void) => <Button size="sm" variant="quiet" className="press" disabled={busy} onClick={act}>{label}</Button>;
  const comment = quiet("Comment", () => setWriting(true));
  const dismiss = row.closes && <Button size="sm" variant="quiet" className="press" disabled={busy} title={DISMISS} onClick={run(() => acts.dismiss(row))}>Dismiss</Button>;
  // Nothing to read before acting: the buttons sit on the row's own line where it is wide enough.
  const flat = !writing && !receipt && !(context && whole) && (row.kind === "failed" || row.kind === "open" || row.kind === "delivery" || (row.kind === "answer" && row.options.slice(0, 3).join("").length <= FLAT_OPTIONS));
  const buttons = () => {
    switch (row.kind) {
      case "approval":
        return <Decide d={row.decision} card={row.card} shown={readHere(row.card) ? row.decision.decision?.digest ?? null : null} onShowFull={onOpen} named row={{ primary: lead }} hold={busy} onBusy={setBusy} onDecided={(as) => acts.decided(row, as)} onRefused={onOpen} />;
      case "answer":
        return oneTap(row) && whole ? (
          <>
            {row.options.slice(0, 3).map((o, i) => (
              <Button key={o} size="sm" variant={lead && i === 0 ? "primary" : "default"} className="press hl-option" title={o} disabled={busy} onClick={run(() => acts.answer(row, o))}>{o}</Button>
            ))}
            {quiet("Other…", onOpen)}
            {dismiss}
          </>
        ) : <>{main("Answer", onOpen)}{dismiss}</>;
      case "question":
        return row.question.options.map((o, i) => <Button key={o} size="sm" variant={lead && i === 0 ? "primary" : "default"} className="press hl-option" disabled={busy || past} onClick={run(() => acts.tapped(row, i))}>{o}</Button>);
      case "failed":
        return <>{main("Try again", run(() => acts.retry(row)))}{comment}{dismiss}</>;
      case "delivery":
        return <>{main("It arrived", run(() => acts.resolve(row, "delivered")))}<Button size="sm" className="press" disabled={busy} onClick={run(() => acts.resolve(row, "failed"))}>It didn't arrive</Button></>;
      case "open":
        return <>{stopped && main("Carry on", run(() => acts.reply(row, "Carry on", "Told to carry on")))}{comment}{!stopped && quiet("Done", run(() => acts.done(row)))}{dismiss}</>;
    }
  };
  return (
    <div id={needDom(row)} role="option" aria-selected={active} className={`hl-ask${question ? " live wide" : ""}${writing ? " wide" : ""}${flat ? " flat" : ""}${leaving ? " need-out" : ""}`} onAnimationEnd={leaving ? (e) => e.target === e.currentTarget && onGone() : undefined} onClick={(e) => (onPick(), !receipt && !closestTo(e.target, CONTROLS) && onOpen())}>
      {pick ? <input type="checkbox" className="home-pick" checked={pick.on} onChange={pick.toggle} aria-label={`Select: ${who ?? "An agent"}, ${row.title}`} /> : <span className="hl-face">{row.agent ? <MateFace agent={row.agent} size={28} state="needs" /> : <Monogram name={row.task?.title ?? "Task"} size={28} />}</span>}
      <button type="button" className="hl-title" onClick={onOpen}>{row.title}</button>
      <span className={`hl-age${question ? " soon" : ""}`}>{question ? left : ago(row.since)}</span>
      <div className="hl-why">{why}{row.link && safeHref(row.link.url) !== "#" && <> · <Source row={row} label={linkLabel} /></>}</div>
      {row.kind === "approval" && row.note?.concern && <div className="hl-why hl-note">AI reviewer: {row.note.note}</div>}
      {row.kind === "approval" && <div className={`hl-full${readHere(row.card) ? "" : " cut"}`}><CardContent card={row.card} connection={row.decision.connection} tool={row.decision.tool} /></div>}
      {question?.quote && <blockquote className="home-draft">{question.quote.text}</blockquote>}
      {context && whole && <blockquote className="home-draft">{context}</blockquote>}
      {receipt ? <Ended receipt={receipt} /> : (
        <>
          {!writing && (
            <div className="hl-acts">
              {buttons()}
              {!question && <span className="hl-later"><LaterMenu timezone={timezone} className="btn quiet sm press" disabled={busy} onPick={(d) => run(() => acts.later(row, d))()} /></span>}
            </div>
          )}
          {writing && (row.kind === "open" || row.kind === "failed") && (
            <form className="hl-reason" onSubmit={(e) => (e.preventDefault(), text.trim() && void run(() => acts.reply(row, text.trim(), "Comment sent"))())}>
              <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={stopped ? `Tell ${who} what to do` : "Your comment"} aria-label={stopped ? `Tell ${who} what to do` : "Your comment"} autoFocus />
              <Button type="submit" size="sm" variant={lead ? "primary" : "default"} disabled={busy || !text.trim()}>Send</Button>
              <Button size="sm" variant="quiet" disabled={busy} onClick={() => setWriting(false)}>Cancel</Button>
            </form>
          )}
        </>
      )}
    </div>
  );
}

/** A stopped row's tasks shown before "Show all". */
const SHOWN = 5;

/** Work stopped for one cause: its fix, and the tasks it holds. It leaves when they run again, so it takes no receipt and no Later. */
export function StoppedRow({ row, lead, active, onPick, onRetry }: { row: NeedRow & { kind: "stopped" }; lead: boolean; active: boolean; onPick: () => void; onRetry: (task: string) => Promise<void> }) {
  const { busy, run } = useRun();
  const [all, setAll] = useState(false);
  const fix = stoppedFix(row);
  // With no fix to make, the first Try again is the row's filled button.
  const first = fix ? undefined : row.tasks.find((t) => t.retry);
  return (
    <div id={needDom(row)} role="option" aria-selected={active} className="hl-ask hl-stopped wide flat" onClick={onPick}>
      <span className="hl-face hl-mark" aria-hidden>!</span>
      <span className="hl-title">{row.title}</span>
      <span className="hl-age">{ago(row.since)}</span>
      <div className="hl-why">{row.why}</div>
      <ul className="hl-tasks">
        {(all ? row.tasks : row.tasks.slice(0, SHOWN)).map((t) => (
          <li key={t.id}>
            <a href={`#/t/${t.identifier}`}>{t.title}</a>
            {t.retry && <Button size="sm" variant={lead && t === first ? "primary" : "quiet"} className="press" disabled={busy} aria-label={`Try again: ${t.title}`} onClick={run(() => onRetry(t.id))}>Try again</Button>}
          </li>
        ))}
        {!all && row.tasks.length > SHOWN && <li><button type="button" className="link-btn small" onClick={() => setAll(true)}>Show all {row.tasks.length}</button></li>}
      </ul>
      {fix && <div className="hl-acts"><LinkButton size="sm" variant={lead ? "primary" : undefined} href={fix.href}>{fix.label}</LinkButton></div>}
    </div>
  );
}

export function TodoRow({ row, active, receipt, leaving, onGone, linkLabel, timezone, acts, onPick, onOpen }: Omit<RowProps<NeedRow & { kind: "open" }>, "lead"> & { onOpen: () => void }) {
  const { busy, run } = useRun();
  return (
    <div id={needDom(row)} role="option" aria-selected={active} data-row={needKey(row)} className={`hl-todo${leaving ? " need-out" : ""}`} onAnimationEnd={leaving ? (e) => e.target === e.currentTarget && onGone() : undefined} onClick={onPick}>
      <button type="button" role="checkbox" aria-checked={!!receipt} aria-label={`Mark done: ${row.title}`} className="home-chk" disabled={busy || !!receipt} onClick={run(() => acts.done(row))} />
      <a className="hl-todo-title" href={`#/t/${row.task.identifier}`} title={row.title}>{row.title}</a>
      {receipt ? <Ended receipt={receipt} /> : (
        <>
          {row.chip && <span className="home-day-chip">{SOURCE_NAMES[row.chip] ?? row.chip}</span>}
          {row.carried ? <span className="home-day-when">Carried {row.carried}d</span> : null}
          <span className="hl-hover">
            <LaterMenu timezone={timezone} className="btn quiet sm press" disabled={busy} onPick={(d) => run(() => acts.later(row, d))()} />
          </span>
          <Source row={row} label={linkLabel} />
          {row.closes && <button type="button" className="hl-x" aria-label={`Dismiss: ${row.title}`} title={DISMISS} disabled={busy} onClick={run(() => acts.dismiss(row))}>×</button>}
          {/* A touch screen has no hover: its drawer holds Later. */}
          <button type="button" className="hl-touch" aria-label={`More: ${row.title}`} onClick={onOpen}>⋯</button>
        </>
      )}
    </div>
  );
}
