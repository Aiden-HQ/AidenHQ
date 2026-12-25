// The chat pane: a conversation with one agent. A chat is a task whose comments are the thread; an agent has many, and its
// channel chat is `chat_task`. A message is a comment from the owner and the reply streams in as it is written, then the
// journaled reply replaces it. A chat is settled out of the active list and comes back when anything is said on it. Shown on a
// agent page's Chat tab (AgentChat.tsx), in Ask Aiden (AskAiden.tsx) and as a task's side chat (Drawer.tsx).
import { CHAT_WORD } from "../../sdk/src/state-names";
import { CopyReply, FailedRun, ReplyFiles, stepWords, type Step } from "./ChatReply";
import { ReadAloud } from "./ReadAloud";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnswerForm } from "./AnswerForm";
import { ApprovalCard } from "./ApprovalCard";
import { QuestionCard } from "./QuestionCard";
import { homeApi } from "./kernel-home";
import { BriefLine, ConnectCard, ConnectedLine, ReadFailed, Reply } from "./ChatConnect";
import { CloseIcon } from "./components";
import { agentReplies, addDelta, foldNotes, lineOf, liveOf, prefixOf, ranFor, shortTitle, type Line, type Stream } from "./conversation";
import { isTeammate } from "./kernel-agents";
import { answerTask, StaleAnswer, tasksApi } from "./kernel-tasks";
import { chatApi, sendRequests, streamPath, type RosterAgent, type Thread } from "./kernel-chat";
import { HttpStatusError, SignInRequired } from "./kernel";
import { Markdown } from "./markdown";
import { QUERIES, chatsQuery, threadQuery } from "./queries";
import { useQuery } from "./cache";
import { SkeletonLines } from "./Skeleton";
import { Composer, UnconfirmedSend, jobOf, type Mate } from "./Composer";
import { carryDraft, carryDraftFiles, dropDraft, dropDraftFile } from "./drafts";
import { Face, Tag, faceProps } from "./ui";
import type { MenuItem } from "./ui/Menu";
import { clockTime as clock, elapsed, fileSize, stamp, useMobile, errText, frameOf } from "./util";
import { toast } from "./toast";
import { go } from "./route";

function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (d.toDateString() === new Date().toDateString()) return "Today";
  if (d.toDateString() === new Date(Date.now() - 86_400_000).toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

/** Whom "@" offers: the teammates (hidden staff never). */
export const matesOf = (roster: RosterAgent[]): Mate[] => roster.filter(isTeammate).map((a) => ({ key: a.key, name: a.name, job: a.teammate?.job, face: a.teammate?.face ?? null }));
export function useMates(): Mate[] {
  const roster = useQuery(QUERIES.roster).data?.roster;
  return useMemo(() => matesOf(roster ?? []), [roster]);
}

/** The agent's face: its own key seeds it, so a rename never changes it. */
const Speaker = ({ name, agentKey, size, mates }: { name: string; agentKey?: string; size: number; mates: Mate[] }) => {
  const mate = agentKey ? mates.find((m) => m.key === agentKey) : undefined;
  return <Face seed={agentKey ?? name} {...faceProps(mate?.face)} size={size} label={name} />;
};

// ------------------------------------------------------------------ the conversation

/** The phone's one header for a chat, drawn by the agent page: it takes this chat's title and actions in place of `conv-head`. */
export type ChatHead = (chat: { title?: string; archived?: boolean; items: MenuItem[] }) => React.ReactNode;

type Chat = { header?: ChatHead; agent: { key: string; name: string }; mates: Mate[]; /** The page of a teammate's chats, or Ask Aiden's sheet (`WORDS`). */ variant?: "page" | "sheet"; /** A message the caller takes instead (Ask Aiden: "@Max …" goes to Max's chat); true when it did. */ intercept?: (text: string, files: File[]) => Promise<boolean>; /** Words to put in the composer once (a bumped `n` seeds again), and example asks for the empty chat. */ seed?: { text: string; n: number }; /** Called with the seed's `n` once a composer started from it. */ onSeeded?: (n: number) => void; starters?: string[]; /** The empty chat's words. */ empty?: React.ReactNode; /** What an empty chat opens with, over `empty` and `starters`. */ opening?: Opening; /** A draft key whose words seed this chat's composer when its own key is empty (a channel chat keeps its first-message draft). */ draftFrom?: string };

/** A chat nothing has been said in yet: its greeting, its example asks, and what choosing one does beyond filling the box. */
export type Opening = { greeting: React.ReactNode; starters: string[]; needsModel?: () => void; waiting?: boolean };

/** What a conversation shows by where it sits: Ask Aiden's sheet has no face or attempts strip. */
const SHOWS = { page: { face: true, attempts: true }, sheet: { face: false, attempts: false } } as const;

/** A message as it is sent: shown at once, then "Not sent" with Retry when the kernel refused it. `attached` counts the
 * files the kernel already took, so a retry never uploads one twice; `landed` says the words themselves are in the chat. */
export type Pending = { id: number; text: string; files: File[]; attached: number; landed?: boolean; task?: string; state: "sending" | "failed" | "unconfirmed"; error?: string };

/** The message a chat-creating send shows until its thread arrives; `Conversation` draws its own sends with the same classes. */
export function PendingBubble({ text, files, state, error, failedLabel = "Not sent", retry }: { text: string; files: string[]; state: "sending" | "failed" | "unconfirmed"; error?: string; failedLabel?: string; retry?: () => void }) {
  return (
    <div className={`msg owner pending ${state}`}>
      <div className="bubble">{text || files.join(", ")}</div>
      <div className="msg-meta">
        {state === "unconfirmed" ? (
          <span className="bad">Couldn't confirm{error ? `: ${error}` : ""}</span>
        ) : state === "failed" ? (
          <>
            <span className="bad">{failedLabel}{error ? `: ${error}` : ""}</span> ·{" "}
            {retry && (
              <button className="link-btn" onClick={retry}>
                Retry
              </button>
            )}
          </>
        ) : files.length ? (
          "Uploading…"
        ) : (
          "Sending…"
        )}
      </div>
    </div>
  );
}

/** One chat's thread, with its composer, live reply text and the Archive / Unarchive button. */
export function Conversation({ agent: asked, task, mates, header, variant = "page", intercept, seed, onSeeded, starters, empty, opening, draftFrom }: Chat & { task: string }) {
  const shows = SHOWS[variant];
  const mobile = useMobile();
  const query = useQuery(threadQuery(task));
  const thread = query.data ?? null;
  // Whom the chat is with: what the kernel says once the thread is read, else who the caller opened it for.
  const agent = thread?.chat?.agent ?? asked;
  const load = query.reload;
  // Cards shown from an earlier load can't be decided until the fresh copy lands.
  const hold = query.stale;
  const [sheet, setSheet] = useState(false);
  const [sending, setSending] = useState<{ id: number; text: string; files: string[] }[]>([]);
  const replies = thread ? agentReplies(thread) : 0;

  // The reply as the agent writes it: text streams from the kernel while an attempt runs, then the journaled comment
  // is the final rendering. The stream is dropped once that comment is in the thread (or the kernel says it is done).
  const [stream, setStream] = useState<Stream>(null);
  const startedAt = useRef(0);
  // The tool a running attempt is calling now, for the live line.
  const [step, setStep] = useState<{ attempt: string; step: Step | null } | null>(null);
  const repliesNow = useRef(replies);
  repliesNow.current = replies;
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource(streamPath(task));
    es.addEventListener("delta", (e) => {
      try {
        const d: { attempt: string; delta: string } = JSON.parse(frameOf(e));
        setStream((s) => {
          if (!s) startedAt.current = repliesNow.current;
          return addDelta(s, d);
        });
      // ignore: a frame that isn't JSON carries no text
      } catch {}
    });
    // A reconnect may have missed a call's end: the stream sends what is running now, and nothing when nothing is.
    es.addEventListener("open", () => setStep(null));
    es.addEventListener("step", (e) => {
      try {
        setStep(JSON.parse(frameOf(e)));
      // ignore: a frame that isn't JSON names no step
      } catch {}
    });
    // An attempt's end clears only its own preview: a follow-up's attempt may already be streaming.
    es.addEventListener("done", (e) => {
      let attempt: string | undefined;
      try {
        const done: { attempt?: string } = JSON.parse(frameOf(e));
        attempt = done.attempt;
      // ignore: a done with no JSON names no attempt, and ends whatever streams
      } catch {}
      setStep((s) => (attempt && s && s.attempt !== attempt ? s : null));
      void Promise.resolve(load()).finally(() => setStream((s) => (attempt && s && s.attempt !== attempt ? s : null)));
    });
    return () => es.close();
  }, [task, load]);
  useEffect(() => void (stream && replies > startedAt.current && setStream(null)), [replies, stream]);

  const requests = useRef(sendRequests());
  const send = async (text: string, files: File[]) => {
    if (intercept && (await intercept(text, files))) return;
    const id = Date.now() + Math.random();
    setSending((p) => [...p, { id, text, files: files.map((f) => f.name) }]);
    (stick.current = true), setAtEnd(true);
    try {
      for (const f of files) await chatApi.attach(task, f);
      if (text.trim()) await tasksApi.comment(task, text, { request: requests.current.idFor(text) });
      requests.current.landed();
      await Promise.resolve(load());
    } finally {
      setSending((p) => p.filter((x) => x.id !== id));
    }
  };
  // A stale answer (the question was replaced) says so under the form, and the thread is read again to show the new question.
  const answer = (text: string) => {
    const wait = thread?.waiting?.wait;
    if (!wait) return Promise.reject(new Error("There is no question to answer."));
    return answerTask(task, text, wait).then(() => load(), (e) => (e instanceof StaleAnswer && void load(), Promise.reject(e)));
  };
  const retry = () => tasksApi.retry(task).then(() => load(), (e: Error) => toast(`Couldn't retry: ${e.message}`));
  // Archive only at rest: the kernel says so when the agent is working or waits on the owner, and that is shown as it is said.
  const [settling, setSettling] = useState(false);
  const settle = async (settled: boolean) => {
    setSettling(true);
    try {
      await chatApi.settle(task, settled);
      await Promise.resolve(load());
    } catch (e) {
      toast(`Couldn't ${(settled ? CHAT_WORD.archive : CHAT_WORD.unarchive).toLowerCase()} this chat: ${errText(e)}`);
    } finally {
      setSettling(false);
    }
  };
  // Stops the run in progress; the refusal (a delivery still unsettled) is said as it is.
  const stop = async () => {
    try {
      const running = thread?.attempts.find((a) => a.state === "running")?.id;
      if (!running) return "Nothing was running.";
      const r = await tasksApi.stop(task, running);
      await Promise.resolve(load());
      return r.stopped ? "" : "Nothing was running.";
    } catch (e) {
      return e instanceof HttpStatusError ? e.message : `Couldn't stop: ${errText(e)}`;
    }
  };
  const notRight = useCallback(
    (reply: string, text: string) =>
      chatApi.notRight(task, text, reply).then(
        () => void load(),
        (e: Error) => {
          throw e;
        },
      ),
    [task, load],
  );

  const lines = useMemo(() => foldNotes((thread?.comments ?? []).map(lineOf)), [thread?.comments]);
  // A finished chat has no Archive button: it is listed as archived already, and a message sent in it opens it again.
  const closed = thread?.status === "done" || thread?.status === "cancelled";
  const lastAgentComment = useMemo(() => thread?.comments.findLast((c) => c.author.kind === "agent" && c.kind === "comment"), [thread?.comments]);
  const lastAgent = lastAgentComment?.id;
  const state = thread ? liveOf(thread) : "idle";
  const prefix = prefixOf(thread?.identifier ?? "");

  const scroller = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const count = (thread?.comments.length ?? 0) + sending.length + (thread?.decisions.length ?? 0) + (thread?.questions?.length ?? 0);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [count, stream?.text, state]);
  // At the end, stay there as the conversation grows under you (rows drawn at their real height, a card's outcome).
  const shown = !!thread;
  useEffect(() => {
    const el = scroller.current;
    const inner = el?.firstElementChild;
    if (!el || !inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => stick.current && (el.scrollTop = el.scrollHeight));
    ro.observe(inner);
    return () => ro.disconnect();
  }, [shown]);
  const toEnd = () => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });

  const connect = thread?.connect;
  // "Connected, carrying on" sits where it happened: before the first line said after it.
  const carried = connect?.connected;
  const carriedAt = carried ? lines.findIndex((l) => l.at >= carried.at) : -1;
  const rows = useMemo(
    () =>
      lines.map((l, i) => {
        const prev = lines[i - 1];
        const at = l.at;
        const sep = !prev || new Date(prev.at).toDateString() !== new Date(at).toDateString();
        return (
          <div key={"type" in l ? l.key : l.id} className="conv-item">
            {sep && <div className="day-sep">{dayLabel(at)}</div>}
            {carried && i === carriedAt && <ConnectedLine label={carried.label} />}
            {"type" in l ? <NoteFold lines={l.items} from={l.at} until={l.until} prefix={prefix} /> : <LineView l={l} mates={mates} prefix={prefix} task={task} files={thread?.files} notRight={notRight} run={l.who === "agent" ? l.ran ?? null : null} />}
            {!("type" in l) && connect?.brief?.after === l.id && <BriefLine nextAt={connect.brief.nextAt} />}
          </div>
        );
      }),
    [lines, mates, prefix, task, thread?.files, notRight, connect, carried, carriedAt],
  );

  const archived = !!thread?.chat?.settled || closed;
  const archivable = thread?.chat && !thread.asideOf && !closed ? thread.chat : null;
  const lastRun = thread && shows.attempts ? thread.attempts[0] : undefined;
  const head = header ? header({
    ...(thread ? { title: shortTitle(thread.title) } : {}),
    archived,
    items: [
      ...(thread ? [{ label: thread.decisions.length ? `Details (${thread.decisions.length} to approve)` : "Details", onSelect: () => setSheet(true) }] : []),
      ...(lastRun ? [{ label: "Last run", onSelect: () => go(`#/r/${lastRun.id}`) }] : []),
      ...(archivable && !settling ? [{ label: `${archivable.settled ? CHAT_WORD.unarchive : CHAT_WORD.archive} this chat`, onSelect: () => void settle(!archivable.settled) }] : []),
    ],
  }) : (
    <header className="conv-head">
      {shows.face && <Speaker name={agent.name} agentKey={agent.key} size={32} mates={mates} />}
      <span className="conv-who">
        <span className="conv-name" title={thread?.title}>{thread ? shortTitle(thread.title) : agent.name}</span>
        <span className="conv-title">{agent.name}{jobOf(mates, agent.key) && ` · ${jobOf(mates, agent.key)}`}{archived && <Tag tone="neutral">{CHAT_WORD.archived}</Tag>}</span>
      </span>
      {thread?.chat && !thread.asideOf && !closed && (
        <button className="btn" disabled={settling} onClick={() => void settle(!thread.chat!.settled)} title={thread.chat.settled ? "Back to the active chats" : "Out of the active chats until something is said on it"}>
          {thread.chat.settled ? CHAT_WORD.unarchive : CHAT_WORD.archive}
        </button>
      )}
      {thread && thread.attempts.length > 0 && shows.attempts && (
        <a className="btn last-run-btn" href={`#/r/${thread.attempts[0]!.id}`} title="The trace of this chat's latest run">Last run</a>
      )}
      {thread && (
        <button className={`btn details-btn${sheet ? " on" : ""}`} aria-expanded={sheet} onClick={() => setSheet(!sheet)} title="State, delegated work and files">
          {sheet ? "Hide details" : "Details"}
          {!sheet && thread.decisions.length > 0 && <span className="details-needs" title={`${thread.decisions.length} to approve`}>{thread.decisions.length}</span>}
        </button>
      )}
    </header>
  );

  if (!thread)
    return (
      <div className="chatpane">
        <section className="ws-main conv">
          {header && head}
          {query.error ? (
            <div className="alert">
              Couldn't open this chat: {query.error}{" "}
              <button className="link-btn" onClick={() => void load()}>Retry</button>
            </div>
          ) : (
            <div className="sk-conv" role="status" aria-label="Opening the chat">
              <SkeletonLines lines={2} />
              <SkeletonLines lines={4} />
            </div>
          )}
        </section>
      </div>
    );

  const details = <Details thread={thread} open={(h) => (setSheet(false), go(h))} />;
  return (
    <div className="chatpane">
      <section className="ws-main conv">
        {head}
        <div
          className="conv-scroll"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            // Any move up is the reader leaving the end, even within 80px of it.
            const up = el.scrollTop < lastTop.current;
            lastTop.current = el.scrollTop;
            // At the very bottom is the end whichever way it moved: content that shrinks moves the view up too.
            const below = el.scrollHeight - el.scrollTop - el.clientHeight;
            const end = below < 1 || (!up && below < 80);
            stick.current = end;
            setAtEnd(end);
          }}
        >
          <div className="conv-inner">
            {!lines.length && !sending.length && !thread.questions?.length && <div className="conv-empty muted">{opening?.greeting ?? empty ?? "No messages yet."}</div>}
            {rows}
            {carried && carriedAt < 0 && <ConnectedLine label={carried.label} />}
            {connect && <ConnectCard key={connect.since} view={connect} task={task} agentKey={agent.key} reload={load} />}
            {connect?.read === "failed" && <ReadFailed task={task} reload={load} />}
            {(thread.decisions.length > 0 || (thread.expired?.length ?? 0) > 0) && (
              <ul className="approval-list inline">
                {[...(thread.expired ?? []), ...thread.decisions].map((d) => <ApprovalCard key={`${d.id}:${d.decision?.state}`} d={d} open={(id) => go(`#/t/${id}`)} inline hold={hold} refresh={() => void load()} />)}
              </ul>
            )}
            {thread.questions?.map((q) => <QuestionCard key={q.id} q={q} hold={hold} onAnswer={(option) => homeApi.answer(q.id, option).finally(() => void load())} />)}
            {state === "asking" && lastAgent && <AnswerForm key={thread.waiting?.since} questions={thread.waiting?.questions?.length ? thread.waiting.questions : [{ question: "Your reply", options: [] }]} askedAbove={!thread.waiting?.questions?.length || (lastAgentComment?.body.includes(thread.waiting.questions[0]!.question) ?? false)} onAnswer={answer} />}
            {sending.map((p) => (
              <PendingBubble key={p.id} text={p.text} files={p.files} state="sending" />
            ))}
            {stream && stream.text && (
              <div className="msg agent streaming" aria-live="polite">
                <div className="msg-who"><Speaker name={agent.name} agentKey={agent.key} size={26} mates={mates} /> <b className="msg-name">{agent.name}</b></div>
                <div className="bubble"><Markdown text={stream.text} prefix={prefix} className="md" /></div>
              </div>
            )}
          </div>
        </div>
        {!atEnd && <button className="jump-end" onClick={toEnd} aria-label="Jump to the latest message">↓</button>}
        <LiveRow state={state} name={agent.name} since={thread.attempts[0]?.startedAt} step={step?.step} why={thread.attempts[0]?.why} failure={thread.failure} streaming={!!stream?.text} retry={retry} stop={stop} decisions={thread.decisions.length} paused={thread.modelPaused} reading={connect?.read === "reading"} />
        <Composer key={seed?.n ?? 0} initialText={seed?.text} onSeeded={seed ? () => onSeeded?.(seed.n) : undefined} starters={thread.questions?.length ? undefined : opening && !lines.length && !sending.length ? opening.starters : starters} needsModel={!lines.length && !sending.length ? opening?.needsModel : undefined} waiting={!lines.length && !sending.length && opening?.waiting} handoff={!!intercept} placeholder={`Message ${agent.name}`} draftKey={`draft:${task}`} draftFrom={draftFrom} crew={mates.filter((m) => m.key !== agent.key)} autoFocus={!mobile} onSend={send} dropZone />
      </section>
      {!mobile && sheet && (
        <aside className="ws-panel" aria-label="Details">
          <button className="icon-btn subtle panel-close" aria-label="Hide details" onClick={() => setSheet(false)}><CloseIcon /></button>
          {details}
        </aside>
      )}
      {mobile && sheet && (
        <div className="sheet-backdrop" onClick={(e) => e.target === e.currentTarget && setSheet(false)}>
          <div className="sheet" role="dialog" aria-label="Details">
            <button className="icon-btn subtle sheet-close" aria-label="Close" onClick={() => setSheet(false)}><CloseIcon /></button>
            {details}
          </div>
        </div>
      )}
    </div>
  );
}

/** The agent's current chat: its chat task, found through the agent. The `sheet` variant (Ask Aiden) drops the header's face. */
export function AgentChat({ agent, header, ...rest }: Chat) {
  const chats = useQuery(chatsQuery(agent.key));
  // The chat task is made by the first message (the kernel's POST /api/agents/:key/chat): until then `current` is null.
  // It stands only against the chat list it was made beside: a later list is the kernel's word (a reassigned channel has none).
  const [made, setMade] = useState<{ task: string; base: unknown } | null>(null);
  // The first message's chat can appear while its files are still landing: replacing the composer would lose them, and the
  // error an upload failed with. Keep it until the send lands (or, after a failure, until the owner gives up).
  const [opening, setOpening] = useState(false);
  const latest = useRef(chats.data);
  latest.current = chats.data;
  const current = made && chats.data === made.base ? made.task : chats.data?.current ?? null;
  if (current && !opening) return <Conversation key={current} agent={agent} task={current} header={header} {...rest} draftFrom={`draft:first:${agent.key}`} />;
  return (
    <ChatFrame>
      {header?.({ items: [] })}
      {chats.error ? (
        <div className="alert">Couldn't open {agent.name}'s chat: {chats.error} <button className="link-btn" onClick={() => void chats.reload()}>Retry</button></div>
      ) : chats.data ? (
        <FirstMessage agent={agent} {...rest} draftKey={`draft:first:${agent.key}`} onOpening={setOpening} started={(task) => (setMade({ task, base: latest.current }), setOpening(false), void chats.reload())} />
      ) : (
        <div className="sk-conv" role="status" aria-label="Opening the chat"><SkeletonLines lines={3} /></div>
      )}
    </ChatFrame>
  );
}

/** The words of a first message that is files alone, so a file name stays attachment data rather than the owner's message. */
const filesOnly = (n: number) => (n === 1 ? "Attached a file" : `Attached ${n} files`);

/**
 * A chat that doesn't exist yet: the composer alone. Its first message makes the chat, then the pane shows the thread. `fresh` makes a
 * chat beside the agent's others (`chats.start`); otherwise the message goes to the agent's channel chat (`chat.send`), which it makes.
 * `draftKey` keeps the unsent words.
 */
export function FirstMessage({ agent, mates, draftKey, fresh, intercept, seed, onSeeded, starters, empty, opening, started, onOpening }: Pick<Chat, "agent" | "mates" | "intercept" | "seed" | "onSeeded" | "starters" | "empty" | "opening"> & { draftKey: string; fresh?: boolean; started: (task: string) => void; /** True while the first message's files are still landing. */ onOpening?: (opening: boolean) => void }) {
  const mobile = useMobile();
  const requests = useRef(sendRequests());
  // The words the kernel has taken: the composer drops them from its own state at once, not only from storage.
  const [accepted, setAccepted] = useState<{ text: string; n: number } | undefined>(undefined);
  const acceptedN = useRef(0);
  // A fresh chat is opened only if this view is still the one showing: the owner may have moved on while the first message was in flight.
  const here = useRef(true);
  // Set in the effect itself: StrictMode runs it, its cleanup and it again, and the second run must find the view live.
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  // The chat the words made when an attachment after it failed: the composer keeps the file and the error, and this offers
  // a way into the chat instead of leaving the owner on a composer whose chat already exists.
  const [unattached, setUnattachedState] = useState<string | null>(null);
  const unattachedTask = useRef<string | null>(null);
  const setUnattached = (t: string | null) => (unattachedTask.current = t, setUnattachedState(t));
  // The message on its way, shown before the kernel answers: a failure keeps it here as "Not sent" with Retry.
  const [pending, setPending] = useState<Pending | null>(null);
  // A retry has no composer send to carry its note, so it says here when the answer can't be confirmed.
  const [notice, setNotice] = useState("");
  // Retry sits outside the composer's own busy state, so both share this guard: one send is on its way at a time.
  const inflight = useRef(false);
  const send = async (text: string, files: File[], attached = 0, resume?: string) => {
    if (!text.trim() && !files.length) return;
    if (inflight.current) throw new Error("Wait for the message already on its way.");
    inflight.current = true;
    const p: Pending = { id: Date.now() + Math.random(), text, files, attached, landed: !!resume, task: resume, state: "sending" };
    let task: string | null = resume ?? null;
    let landed = !!resume;
    const existing = resume ? null : unattachedTask.current;
    try {
      if (!resume && intercept && (await intercept(text, files))) return;
      const body = text.trim() || filesOnly(files.length);
      setPending(p);
      setNotice("");
      onOpening?.(true);
      setUnattached(null);
      // The chat the words already made when a file after them failed: what is sent now goes into it, never into a second chat.
      if (existing) {
        task = existing;
        landed = true;
        if (text.trim()) await tasksApi.comment(task, text.trim(), { request: requests.current.idFor(body) });
        dropDraft(draftKey, text);
        setAccepted({ text, n: ++acceptedN.current });
      } else if (!resume) {
        const request = requests.current.idFor(body);
        const r = fresh ? await chatApi.start(agent.key, body, request) : await chatApi.send(agent.key, body, request);
        // The kernel has the words: they are not an unsent draft any more, even if a file after them fails. Otherwise the chat
        // this opens would import them again from the first-message (or, if another view already opened the chat, task) key
        // and could send them twice.
        dropDraft(draftKey, text);
        dropDraft(`draft:${r.task}`, text);
        setAccepted({ text, n: ++acceptedN.current });
        task = r.task;
        landed = true;
        setPending((now) => (now?.id === p.id ? { ...now, landed, task: r.task } : now));
      }
      // A retry of a message already in the chat skips its POST: only the files the kernel has not taken are sent, so one
      // that landed is never uploaded twice.
      const target = task;
      if (!target) throw new Error("The chat was not created.");
      // The chat exists now, so words typed while the send was on its way belong to it: on a Retry that resumes the chat a
      // failed attachment left, that is the only place the owner's newer draft can follow them.
      if (here.current) carryDraft(draftKey, `draft:${target}`, text);
      let done = attached;
      for (const f of files.slice(attached)) {
        await chatApi.attach(target, f);
        done += 1;
        setPending((now) => (now?.id === p.id ? { ...now, attached: done } : now));
      }
      requests.current.landed();
      onOpening?.(false);
      if (!fresh || here.current) started(target);
    } catch (e) {
      // An upload that got no answer may have landed: keep the words with the composer rather than offering a Retry that
      // could attach the same file twice. The words themselves are idempotent, so a failed send is safe to retry.
      if (landed && (!(e instanceof HttpStatusError) || !e.refused) && !(e instanceof SignInRequired)) {
        setPending((now) => (now?.id === p.id ? null : now));
        if (task) setUnattached(task);
        throw new UnconfirmedSend("Couldn't confirm a file reached Aiden; check the chat before sending again.");
      }
      setPending((now) => (now?.id === p.id ? { ...now, state: "failed", error: errText(e) } : now));
      // The words went through, so the chat exists: keep its composer for the failed file, but let the owner into it. A
      // send that failed outright may still have made a chat, so stop holding the pane on the composer in that case.
      if (task) setUnattached(task);
      else onOpening?.(false);
      throw e;
    } finally {
      inflight.current = false;
    }
  };
  const retry = (p: Pending) => {
    setNotice("");
    void send(p.text, p.files, p.attached, p.task).catch((e: Error) => {
      if (e instanceof UnconfirmedSend) setNotice(e.message);
    });
  };
  return (
    <>
      <div className="conv-scroll">
        <div className="conv-inner">
          <div className="conv-empty muted">{opening?.greeting ?? empty ?? (fresh ? `A new chat with ${agent.name}. Your first message starts it; your other chats stay as they are.` : `Say hello to ${agent.name}: the first message starts your chat.`)}</div>
          {pending && <PendingBubble text={pending.text} files={pending.files.map((f) => f.name)} state={pending.state} error={pending.error} failedLabel={pending.landed ? "Attachment not sent" : undefined} retry={() => retry(pending)} />}
        </div>
      </div>
      {unattached && (
        <div className="alert">Your message was sent, but a file didn't attach. <button className="link-btn" onClick={() => (carryDraft(draftKey, `draft:${unattached}`, ""), carryDraftFiles(draftKey, `draft:${unattached}`), dropDraftFile(draftKey), started(unattached))}>Open the chat</button></div>
      )}
      {notice && <div className="alert" role="status">{notice}</div>}
      <Composer key={`${agent.key}:${seed?.n ?? 0}`} initialText={seed?.text} onSeeded={seed ? () => onSeeded?.(seed.n) : undefined} starters={opening && !pending ? opening.starters : starters} needsModel={opening?.needsModel} waiting={opening?.waiting} handoff={!!intercept} placeholder={`Message ${agent.name}`} draftKey={draftKey} crew={mates.filter((m) => m.key !== agent.key)} autoFocus={!mobile} onSend={send} accepted={accepted} locked={pending?.state === "sending"} />
    </>
  );
}

/** The pane around a chat that has no thread yet. */
export const ChatFrame = ({ children }: { children: React.ReactNode }) => (
  <div className="chatpane">
    <section className="ws-main conv">{children}</section>
  </div>
);

// ------------------------------------------------------------------ lines

const LineView = memo(function LineView({ l, mates, prefix, task, files, notRight, run }: { task: string; /** The chat's files; each shows under the reply it came with. */ files: Thread["files"] | undefined; run: { id: string; seconds: number } | null; l: Line; mates: Mate[]; prefix: string; /** Files a correction on this reply (a live chat's agent replies only). */ notRight?: (reply: string, text: string) => Promise<unknown> }) {
  const [expanded, setExpanded] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [fix, setFix] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [told, setTold] = useState(false);
  // The box closes and clears only when the correction went; a failure keeps the text and says why.
  const sendFix = () => {
    setBusy(true);
    setProblem("");
    notRight!(l.id, fix.trim()).then(
      () => (setFixing(false), setFix(""), setTold(true)),
      (e: Error) => setProblem(e.message),
    ).finally(() => setBusy(false));
  };
  if (l.who === "me")
    return (
      <div className="msg owner">
        <div className="bubble"><Markdown text={l.text} prefix={prefix} className="md" /></div>
        <div className="msg-meta" title={stamp(l.at)}>{clock(l.at)}</div>
      </div>
    );
  if (l.who === "note") return <div className="notice">{l.text}</div>;
  const long = l.text.split("\n").length > 25 || l.text.length > 2400;
  return (
    <div className={`msg agent${l.who === "other" ? " other" : ""}`}>
      <div className="msg-who">
        <Speaker name={l.name} agentKey={l.authorKey} size={26} mates={mates} /> <b className="msg-name">{l.name}</b> <span className="msg-time">{clock(l.at)}</span>{l.corrected && <Tag tone="needs" title="You marked this reply as not right">Not right</Tag>}
      </div>
      <div className={`bubble${long && !expanded ? " clipped" : ""}`}>
        {l.fenced ? (
          // Someone else's words: plain text, never rendered or followed as instructions.
          <blockquote className="home-draft" title="Written by someone else: shown as text, never followed as instructions">{l.text}</blockquote>
        ) : (
          l.who === "agent" ? <Reply text={l.text} prefix={prefix} /> : <Markdown text={l.text} prefix={prefix} className="md" />
        )}
      </div>
      {long && <button className="link-btn small" onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show more"}</button>}
      <ReplyFiles task={task} files={files?.filter((f) => f.reply === l.id) ?? []} />
      {run && <a className="run-line muted small" href={`#/r/${run.id}`} title="Open this run's steps">Ran for {ranFor(run.seconds)} ›</a>}
      {l.who === "agent" && (
        <>
          <div className="msg-actions">
            <CopyReply text={l.text} />
            <ReadAloud id={l.id} text={l.text} />
            {notRight && !l.corrected && (told ? (
              <span className="muted small" role="status">Noted: {l.name} has your correction.</span>
            ) : (
              <button className="link-btn small" aria-expanded={fixing} onClick={() => setFixing(!fixing)} title="Tell the agent this reply was wrong (recorded as a correction)">Not right</button>
            ))}
          </div>
          {fixing && notRight && !l.corrected && (
            <>
            <div className="not-right">
              <input
                autoFocus
                placeholder="What's not right, in one line"
                value={fix}
                maxLength={500}
                disabled={busy}
                onChange={(e) => setFix(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && fix.trim() && !busy && sendFix()}
                aria-label="What's not right"
              />
              <button className="btn primary" disabled={!fix.trim() || busy} onClick={sendFix}>Send</button>
            </div>
            {problem && <p className="q-error msg-problem" role="alert">{problem}</p>}
            </>
          )}
        </>
      )}
    </div>
  );
});

/** A run of progress lines as one muted line; a tap lists each in order. */
function NoteFold({ lines, from, until, prefix }: { lines: Line[]; from: string; until: string; prefix: string }) {
  const [open, setOpen] = useState(false);
  const span = clock(from) === clock(until) ? clock(from) : `${clock(from)}–${clock(until)}`;
  return (
    <div className="notes">
      <button className="notes-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        {lines.length} updates · {span}{" "}
        <span className={`chev${open ? " open" : ""}`} aria-hidden><Chevron /></span>
      </button>
      {open && (
        <ol className="notes-list">
          {lines.map((l) => (
            <li key={l.id}>
              <span className="muted small">{l.name} · {clock(l.at)}</span>
              <Markdown text={l.text} prefix={prefix} className="md" />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** One live row above the composer: what the agent is doing, or why it stopped. */
function LiveRow({ state, name, since, step, why, failure, streaming, retry, stop, decisions, paused, reading }: { state: ReturnType<typeof liveOf>; name: string; since?: string; step: Step | null | undefined; why?: string | null; failure: Thread["failure"]; streaming: boolean; retry: () => void; /** Resolves with what to tell the owner ("" when it went). */ stop: () => Promise<string>; decisions: number; /** A live run sleeping off a provider plan limit or a lost sign-in. */ paused: Thread["modelPaused"]; /** The mail read handed on after a connect is still going. */ reading: boolean }) {
  const [, tick] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [stopNote, setStopNote] = useState("");
  useEffect(() => {
    // A paused run is waiting on the provider, not working: no clock to tick.
    if (state !== "working" || paused) return;
    const t = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, [state, paused]);
  // The provider refused the plan or key and the run sleeps for its next try: say why and how to fix it, never "is working".
  if (state === "working" && paused)
    return (
      <div className="live-row paused">
        <div className="live-line">
          <b>Paused:</b> <span>{paused.state === "quota" ? `${paused.message} Work resumes by itself when the limit resets or credit is added.` : `${paused.message} Work resumes when the sign-in works again.`}</span>{" "}
          <a href="#/settings/model">Settings › Model and provider</a>
          <button className="btn" disabled={stopping} title="End this run: nothing more happens until you write again" onClick={() => (setStopping(true), setStopNote(""), void stop().then(setStopNote).finally(() => setStopping(false)))}>Stop</button>
        </div>
        {stopNote && <p className="q-error" role="alert">{stopNote}</p>}
      </div>
    );
  if (state === "working")
    return (
      <div className="live-row working">
        <div className="live-line">
          <span className="pulse" /> <b>{name}</b> <span className="shimmer" role="status">{streaming ? "is writing" : step ? `· ${stepWords(step)}` : "is working"}</span>
          {since && <span className="live-clock">{elapsed(since)}</span>}
          <button className="btn" disabled={stopping} title="End this run: nothing more happens until you write again" onClick={() => (setStopping(true), setStopNote(""), void stop().then(setStopNote).finally(() => setStopping(false)))}>Stop</button>
        </div>
        {stopNote && <p className="q-error" role="alert">{stopNote}</p>}
      </div>
    );
  if (state === "queued") return <div className="live-row">Queued: {name} starts when free.</div>;
  if (decisions) return <div className="live-row you">Waiting for your approval (above).</div>;
  if (state === "asking") return <div className="live-row you">Needs your reply.</div>;
  if (state === "failed")
    return (
      <div className="live-row failed">
        <FailedRun name={name} failure={failure} why={why} retry={retry} />
      </div>
    );
  if (reading)
    return (
      <div className="live-row working">
        <div className="live-line">
          <span className="pulse" /> <span className="shimmer" role="status">Reading your mail</span>
        </div>
      </div>
    );
  return null;
}

// ------------------------------------------------------------------ the right panel

/** The details sheet: state, what is on you, where the chat came from, the work it handed out, and its files. */
function Details({ thread, open }: { thread: Thread; open: (hash: string) => void }) {
  const state = liveOf(thread);
  const onYou = thread.decisions.length ? `${thread.decisions.length} approval${thread.decisions.length > 1 ? "s" : ""}` : state === "asking" ? "a reply" : "";
  const quiet = !thread.children.length && !thread.files.length;
  const link = (t: { identifier: string; title: string }) => <a href={`#/t/${t.identifier}`} title={t.identifier} onClick={(e) => (e.preventDefault(), open(`#/t/${t.identifier}`))}>{t.title}</a>;
  return (
    <div className="panel">
      <dl className="panel-context" aria-label="Context">
        <div><dt>State</dt><dd>{{ working: "working", queued: "queued", failed: "stopped", asking: "waiting for you", idle: "idle" }[state]}</dd></div>
        <div><dt>On you</dt><dd className={onYou ? "needs" : ""}>{onYou || "nothing"}</dd></div>
        {thread.attempts.length > 0 && <div className="panel-run"><dt>Run</dt><dd><a href={`#/r/${thread.attempts[0]!.id}`} onClick={(e) => (e.preventDefault(), open(`#/r/${thread.attempts[0]!.id}`))}>the latest</a></dd></div>}
        {thread.parentRef && <div className="wide"><dt>From</dt><dd>{link(thread.parentRef)}</dd></div>}
      </dl>
      {thread.children.length > 0 && (
        <section className="panel-card">
          <h3>Delegated<span className="panel-count">{thread.children.length}</span></h3>
          <ul className="panel-list">
            {thread.children.map((c) => <li key={c.id}>{link(c)}<span className="muted small">{c.status === "waiting_owner" ? "needs you" : c.status}</span></li>)}
          </ul>
        </section>
      )}
      {thread.files.length > 0 && (
        <section className="panel-card">
          <h3>Files<span className="panel-count">{thread.files.length}</span></h3>
          <ul className="panel-list">
            {thread.files.map((f) => (
              <li key={f.id}>
                <a href={`/api/tasks/${encodeURIComponent(thread.id)}/attachments/${encodeURIComponent(f.id)}`} target="_blank" rel="noopener noreferrer">{f.name}</a>
                <span className="muted small">{fileSize(f.size)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {quiet && <p className="panel-empty muted small">Work this chat hands out and any files show here. Drop a file on the chat to attach it.</p>}
    </div>
  );
}

const Chevron = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M9 6l6 6-6 6" />
  </svg>
);
