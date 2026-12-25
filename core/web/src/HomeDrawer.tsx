// The drawer a Home row opens (the board's right-hand drawer, a full-screen sheet on a phone): who asks and how long it has
// waited, the ask, every action of its kind, what it is about, and the task's details, with "Open task" at the foot.
// Text another party wrote (a question, a failure's reason, a task's words) is shown as text, never followed as instructions.
import { useState } from "react";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { maybeTaskQuery } from "./queries";
import { TaskFacts } from "./TaskDetail";
import { AnswerForm, AnswerSheet } from "./AnswerForm";
import { ExplainPanel, Decide, FencedText } from "./ApprovalCard";
import { QuestionCard } from "./QuestionCard";
import { needHref, type OneRow } from "./needs";
import { homeApi, type NeedRow, type Waiting } from "./kernel-home";
import type { IssueView } from "./kernel-tasks";
import type { DecisionRow, WriteCard } from "./kernel-ops";
import { LaterMenu } from "./LaterMenu";
import { Markdown } from "./markdown";
import { Bone } from "./Skeleton";
import { agoLabel, errText } from "./util";
import { Button, Facts, Monogram, RowDrawer, TeammateChip } from "./ui";

/** What a row's buttons do: each reports a receipt or says why it could not. */
export type Acts = {
  answer: (r: NeedRow & { kind: "answer" }, text: string) => Promise<void>;
  /** A button of a module's question. */
  tapped: (r: NeedRow & { kind: "question" }, option: number) => Promise<void>;
  decided: (r: NeedRow, as: "approve" | "reject") => void;
  later: (r: OneRow, date: string) => Promise<void>;
  done: (r: NeedRow) => Promise<void>;
  /** A comment on the row's task; `said` is its receipt. */
  reply: (r: NeedRow & { kind: "open" | "failed" }, text: string, said?: string) => Promise<void>;
  dismiss: (r: NeedRow) => Promise<void>;
  retry: (r: NeedRow) => Promise<void>;
  resolve: (r: NeedRow & { kind: "delivery" }, outcome: "delivered" | "failed") => Promise<void>;
};
export type Receipt = { text: string; onUndo?: () => void; row: NeedRow; /** The row goes at once, with no collapse: a toast says what happened. */ now?: true; /** The kernel has not taken it yet: an open drawer keeps its form and draft. */ saving?: boolean };

/** The identifier's board prefix (the part before the dash): Markdown links that board's references. */
const boardOf = (identifier: string) => identifier.replace(/-\d+$/, "");

/** The task a row is about, for its description and details: the one read every task view shares (null: there is none to read). */
function useTask(id: string) {
  const q = useQuery(maybeTaskQuery(id));
  return id ? (q.data ?? (q.error ? null : undefined)) : null;
}

/** The drawer's areas, top to bottom: the ask, every action, what it is about, its details. */
function DetailBody({ title, actions, children, facts }: { title: string; actions: React.ReactNode; children?: React.ReactNode; facts: React.ReactNode }) {
  return (
    <div className="home-detail">
      <h3 className="home-detail-title" title={title}>{title}</h3>
      <div className="home-detail-actions">{actions}</div>
      {children && <section className="home-detail-content" aria-label="About this">{children}</section>}
      <section className="home-detail-facts" aria-label="Details">
        <h4 className="home-detail-h">Details</h4>
        {facts}
      </section>
    </div>
  );
}

/** A task's own words: its description, read from the task. */
function TaskText({ task }: { task: IssueView | null | undefined }) {
  if (task === undefined) return <Bone h={64} />;
  if (!task?.description.trim()) return null;
  return <div className="home-detail-part"><h4 className="home-detail-h">The task</h4><Markdown className="home-detail-md" text={task.description} prefix={boardOf(task.identifier)} /></div>;
}

const useBusy = () => {
  const [busy, setBusy] = useState(false);
  // A failed action was already said by the page (a toast): the buttons come back for another try.
  // ignore: a failed action was already said by fail()
  const run = (f: () => Promise<void>) => async () => (setBusy(true), await f().catch(() => {}), setBusy(false));
  return { busy, setBusy, run };
};

/** A Needs row in the drawer. */
export function RowDetail({ row, timezone, onClose, receipt, acts }: { row: OneRow; timezone: string; onClose: () => void; receipt?: Receipt; acts: Acts }) {
  const { busy, setBusy, run } = useBusy();
  // The digest of the full request the explanation shows: Approve waits for it.
  const [shown, setShown] = useState<string | null>(null);
  const [openFull, setOpenFull] = useState(0);
  const [card, setCard] = useState<WriteCard | null>(null);
  const task = useTask(row.task?.id ?? "");
  const mate = useQuery(QUERIES.roster).data?.roster.find((a) => a.key === row.agent?.key)?.teammate;
  const later = <LaterMenu timezone={timezone} className="btn quiet" disabled={busy} onPick={(d) => run(() => acts.later(row, d))()} />;
  const dismiss = row.closes && <Button variant="quiet" disabled={busy} title="Close it: it stays in history" onClick={run(() => acts.dismiss(row))}>Dismiss</Button>;
  const age = agoLabel(row.since);
  const asked = row.kind === "answer" || row.kind === "question" ? `Asked ${age}` : row.kind === "approval" ? `Filed ${age}` : row.kind === "failed" ? `Failed ${age}` : `Waiting ${age}`;
  const head = (
    <>
      {row.agent ? <TeammateChip agent={{ key: row.agent.key, name: row.agent.name, teammate: mate ?? null }} size={32} href={`#/agents/t/${row.agent.key}`} job={false} /> : <span className="ui-mate"><Monogram name={row.task?.title ?? "Task"} size={32} /><span className="ui-mate-text"><b>Waiting for you</b></span></span>}
      <span className="home-drawer-age">{asked}</span>
    </>
  );
  const actions = receipt ? (
    <p className="home-done" role="status">
      {receipt.text}
      {receipt.onUndo && <Button size="sm" variant="quiet" onClick={receipt.onUndo}>Undo</Button>}
    </p>
  ) : row.kind === "approval" ? (
    <>
      <Decide named d={row.decision} card={card} shown={shown} onShowFull={() => setOpenFull((n) => n + 1)} hold={busy} onBusy={setBusy} onDecided={(d) => acts.decided(row, d)} />
      {later}
    </>
  ) : row.kind === "open" ? (
    <>
      <Button disabled={busy} onClick={run(() => acts.done(row))}>Done</Button>
      {later}
      {dismiss}
    </>
  ) : row.kind === "failed" ? (
    <>
      <Button variant="primary" disabled={busy} title="Run the failed work again" onClick={run(() => acts.retry(row))}>Try again</Button>
      {later}
      {dismiss}
    </>
  ) : row.kind === "answer" || row.kind === "question" ? null : (
    <>
      <Button variant="primary" disabled={busy} onClick={run(() => acts.resolve(row, "delivered"))}>It arrived</Button>
      <Button disabled={busy} onClick={run(() => acts.resolve(row, "failed"))}>It didn't arrive</Button>
      {later}
    </>
  );
  const open = row.task && <a className="home-drawer-open" href={`#/t/${row.task.identifier}`}>Open task <span aria-hidden>→</span></a>;
  const facts = row.task ? <TaskFacts task={row.task} issue={task} /> : <Facts items={[["Task", "Not tied to a task"]]} />;
  const drawer = (body: React.ReactNode, foot: React.ReactNode, heading = row.title) => (
    <RowDrawer rowId={`${row.kind}:${row.id}`} onClose={onClose} head={head} foot={foot}>
      <div className="home-detail">
        <h3 className="home-detail-title whole" title={heading}>{heading}</h3>
        {body}
      </div>
    </RowDrawer>
  );
  const about = (
    <details className="approval-fold">
      <summary>About the task</summary>
      <div>
        <TaskText task={task} />
        {facts}
      </div>
    </details>
  );
  // A card and a question put their content first and their actions at the foot, in reach of a thumb.
  if (row.kind === "approval") return drawer(<ExplainPanel write={row.decision.id} openFull={openFull} onShown={setShown} onCard={setCard} />, <>{actions}{open}</>);
  if (row.kind === "question" && !receipt) return drawer(<QuestionCard q={row.question} bare onAnswer={(option) => acts.tapped(row, option)} />, <>{later}<a className="home-drawer-open" href={needHref(row)}>Open chat <span aria-hidden>→</span></a></>);
  if (row.kind === "answer" && !receipt) {
    // A short question is the heading itself; anything longer keeps the heading short. What the agent wrote and what it asks
    // are both written out above the answer unless the heading already says them.
    const short = row.questions.length <= 1 && row.title.length <= 100 && !row.title.includes("\n");
    const heading = short ? row.title : `${row.agent?.name ?? "An agent"} asks`;
    const lead = row.question.text;
    const asked = row.questions.length === 1 ? row.questions[0]!.question : "";
    const said = [lead, lead.includes(asked) ? "" : asked].filter((t) => t && !(short && t === row.title));
    const one = row.questions.length === 1 && !row.questions[0]!.multi && row.options.length > 0;
    const question = said.map((t) => <Markdown key={t} className="home-detail-md" text={t} prefix={boardOf(row.task.identifier)} plainHtml />);
    const send = (t: string) => (setBusy(true), acts.answer(row, t).finally(() => setBusy(false)));
    const key = `${row.id}:${row.wait}:${row.since}`;
    return one
      ? drawer(<AnswerSheet key={key} options={row.options} onAnswer={send} extra={<>{later}{dismiss}{open}</>}>{question}{about}</AnswerSheet>, null, heading)
      : drawer(<>{question}<AnswerForm key={key} questions={row.questions} askedAbove onAnswer={send} />{about}</>, <>{later}{dismiss}{open}</>, heading);
  }
  // A comment wakes whoever filed or holds the task.
  if (row.kind === "open" && row.group === "ask" && !receipt)
    return drawer(
      <>
        <AnswerForm key={`${row.id}:${row.since}`} questions={[{ question: "Your comment", options: [] }]} askedAbove onAnswer={(t) => (setBusy(true), acts.reply(row, t).finally(() => setBusy(false)))} />
        <TaskText task={task} />
        {facts}
      </>,
      <>{actions}{open}</>,
    );
  return (
    <RowDrawer rowId={`${row.kind}:${row.id}`} onClose={onClose} head={head} foot={open}>
      <DetailBody title={row.title} actions={actions} facts={facts}>
        {row.kind === "failed" && (
          <div className="home-detail-part">
            <p>{row.why.replace(/^./, (c) => c.toUpperCase())}.</p>
            {row.detail && <details className="approval-fold"><summary>Technical details</summary><div><FencedText f={row.detail} /></div></details>}
          </div>
        )}
        {row.kind === "delivery" && <p className="home-muted">AidenHQ could not confirm this went through.</p>}
        {row.kind === "delivery" && <ExplainPanel write={row.write} />}
        {row.kind === "open" && row.link && <p className="home-muted">Reply where they wrote to you, then mark it done.</p>}
        <TaskText task={task} />
      </DetailBody>
    </RowDrawer>
  );
}

/** A You're waiting on row in the drawer: what is owed, Done, Later and Dismiss, its task's details. */
export function WaitingDetail({ w, timezone, onClose, close, later }: { w: Waiting; timezone: string; onClose: () => void; close: (w: Waiting, as: "done" | "cancelled") => void; later: (w: Waiting, date: string) => void }) {
  const task = useTask(w.task.id);
  const head = (
    <>
      <span className="ui-mate"><Monogram name={w.task.title} size={32} /><span className="ui-mate-text"><b>You're waiting on</b></span></span>
      <span className="home-drawer-age">{w.quietDays >= 1 ? `Quiet for ${w.quietDays} ${w.quietDays === 1 ? "day" : "days"}` : `Open ${w.ageDays} ${w.ageDays === 1 ? "day" : "days"}`}</span>
    </>
  );
  // Each action closes the drawer: the row leaves the card at once (and comes back with an error if refused).
  const act = (f: () => void) => () => (f(), onClose());
  return (
    <RowDrawer rowId={`waiting:${w.id}`} onClose={onClose} head={head} foot={<a className="home-drawer-open" href={`#/t/${w.task.identifier}`}>Open task <span aria-hidden>→</span></a>}>
      <DetailBody
        title={w.task.title}
        actions={
          <>
            <Button variant="primary" title="It arrived: close it" onClick={act(() => close(w, "done"))}>Done</Button>
            <LaterMenu timezone={timezone} className="btn quiet" onPick={(d) => act(() => later(w, d))()} />
            <Button variant="quiet" title="No longer waiting on it: cancel the task" onClick={act(() => close(w, "cancelled"))}>Dismiss</Button>
          </>
        }
        facts={<TaskFacts task={w.task} issue={task} />}
      >
        <TaskText task={task} />
      </DetailBody>
    </RowDrawer>
  );
}

/** A card that is not in Needs you's newest rows (#/approvals/<id>): read alone, whatever its age, with its outcome, and decided here
 * when it still waits on the owner (its own read, not Home's ten). A write whose delivery is unknown is resolved here too. */
export function CardAlone({ write, onClose }: { write: string; onClose: () => void }) {
  const [shown, setShown] = useState<string | null>(null);
  // The explanation's own row, so a card opened by an imported id, or older than Needs you's newest, still has its buttons.
  const [row, setRow] = useState<DecisionRow | null>(null);
  const [openFull, setOpenFull] = useState(0);
  const [card, setCard] = useState<WriteCard | null>(null);
  const [resolved, setResolved] = useState<"delivered" | "failed" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reads, setReads] = useState(0);
  const resolve = async (outcome: "delivered" | "failed") => {
    if (!row) return;
    setBusy(true);
    setError("");
    try {
      await homeApi.resolve(row.id, outcome);
      setResolved(outcome);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <RowDrawer rowId={`card:${write}`} onClose={onClose} head={<span className="home-drawer-who"><b>{row?.state !== "unknown" ? "Approval" : resolved ? "Delivery" : "Unknown outcome"}</b></span>} foot={<a className="home-drawer-open" href="#/agents/decisions">All decisions <span aria-hidden>→</span></a>}>
      <div className="home-detail">
        {card && <h3 className="home-detail-title" title={card.title}>{row?.state === "unknown" ? card.check : card.title}</h3>}
        {row?.state === "unknown" && (
          resolved ? (
            <p className="home-muted">{resolved === "delivered" ? "Recorded: it arrived." : "Recorded: it did not arrive."}</p>
          ) : (
            <div className="home-detail-actions">
              <Button variant="primary" disabled={busy} onClick={() => void resolve("delivered")}>It arrived</Button>
              <Button disabled={busy} onClick={() => void resolve("failed")}>It didn't arrive</Button>
            </div>
          )
        )}
        {error && <p className="decide-error" role="alert">{error}</p>}
        <ExplainPanel write={write} reread={reads} openFull={openFull} onShown={setShown} onRow={setRow} onCard={setCard} />
        {row && <Decide named d={row} card={card} shown={shown} onShowFull={() => setOpenFull((n) => n + 1)} onDecided={onClose} onRefused={() => setReads((n) => n + 1)} />}
      </div>
    </RowDrawer>
  );
}

