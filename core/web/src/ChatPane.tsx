// The chat pane: a conversation with one agent. A chat is a task whose comments are the thread; an agent has many, and its
// channel chat is `chat_task`. A message is a comment from the owner and the reply streams in as it is written, then the
// journaled reply replaces it. A chat is settled out of the active list and comes back when anything is said on it. Shown on a
// teammate's page (Teammate.tsx), in Ask Aiden (AskAiden.tsx) and as a task's side chat (Drawer.tsx).
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnswerForm } from "./AnswerForm";
import { ApprovalCard } from "./ApprovalCard";
import { CloseIcon } from "./components";
import { agentReplies, addDelta, foldNotes, lineOf, liveOf, prefixOf, ranFor, shortTitle, type Line, type Stream } from "./conversation";
import { useEvents } from "./events";
import { isTeammate } from "./kernel-agents";
import { StaleAnswer } from "./kernel-tasks";
import { chatApi, sendRequests, streamPath, type Thread } from "./kernel-chat";
import { HttpStatusError, SignInRequired } from "./kernel";
import { Markdown } from "./markdown";
import { QUERIES, chatsQuery, threadQuery, useQuery } from "./queries";
import { SkeletonLines } from "./Skeleton";
import { Face, Tag } from "./ui";
import { MAX_FILE, clockTime as clock, elapsed, fileSize, stamp } from "./util";

type Toast = (text: string) => void;

function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (d.toDateString() === new Date().toDateString()) return "Today";
  if (d.toDateString() === new Date(Date.now() - 86_400_000).toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

/** Whom "@" offers: the teammates (hidden staff never). */
export function useMates(onSignIn: () => void): Mate[] {
  const roster = useQuery(QUERIES.chatAgents, onSignIn).data?.roster ?? [];
  return useMemo(() => roster.filter(isTeammate).map((a) => ({ key: a.key, name: a.name, job: a.teammate!.job })), [roster]);
}

/** The agent's face: its own key seeds it, so a rename never changes it. */
const Speaker = ({ name, size, mates }: { name: string; size: number; mates: Mate[] }) => <Face seed={mates.find((m) => m.name === name)?.key ?? name} size={size} label={name} />;

// ------------------------------------------------------------------ the conversation

type Chat = { agent: { key: string; name: string }; mobile: boolean; mates: Mate[]; go: (h: string) => void; onSignIn: () => void; toast: Toast; /** Ask Aiden: the header drops the agent's face. */ compact?: boolean; /** A message the caller takes instead (Ask Aiden: "@Max …" goes to Max's chat); true when it did. */ intercept?: (text: string, files: File[]) => Promise<boolean>; /** Words to put in the composer once (a bumped `n` seeds again), and example asks for the empty chat. */ seed?: { text: string; n: number }; /** Called with the seed's `n` once a composer started from it. */ onSeeded?: (n: number) => void; starters?: string[]; /** The empty chat's words. */ empty?: React.ReactNode; /** A draft key whose words seed this chat's composer when its own key is empty (a channel chat keeps its first-message draft). */ draftFrom?: string };

/** A send whose outcome the page can't know (a network failure may still have landed): the words stay a draft and the note says to check. */
export class UnconfirmedSend extends Error {}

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

/** One chat's thread, with its composer, live reply text and the Settle / Bring back button. */
export function Conversation({ agent: asked, task, mobile, mates, go, onSignIn, toast, compact, intercept, seed, onSeeded, starters, empty, draftFrom }: Chat & { task: string }) {
  const query = useQuery(threadQuery(task), onSignIn);
  const thread = query.data ?? null;
  // Whom the chat is with: what the kernel says once the thread is read, else who the caller opened it for.
  const agent = thread?.chat?.agent ?? asked;
  const load = query.reload;
  // Cards shown from an earlier load can't be decided until the fresh copy lands.
  const hold = query.stale;
  // Changes arrive at once (events.ts): a message from either side, the run starting or ending, a card filed or decided.
  useEvents(["chat", "tasks"], load, task);
  useEvents(["approvals"], load);
  const [sheet, setSheet] = useState(false);
  const [sending, setSending] = useState<{ id: number; text: string; files: string[] }[]>([]);
  const replies = thread ? agentReplies(thread) : 0;

  // The reply as the agent writes it: text streams from the kernel while an attempt runs, then the journaled comment
  // is the final rendering. The stream is dropped once that comment is in the thread (or the kernel says it is done).
  const [stream, setStream] = useState<Stream>(null);
  const startedAt = useRef(0);
  const repliesNow = useRef(replies);
  repliesNow.current = replies;
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource(streamPath(task));
    es.addEventListener("delta", (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data) as { attempt: string; delta: string };
        setStream((s) => {
          if (!s) startedAt.current = repliesNow.current;
          return addDelta(s, d);
        });
      // ignore: a frame that isn't JSON carries no text
      } catch {}
    });
    // An attempt's end clears only its own preview: a follow-up's attempt may already be streaming.
    es.addEventListener("done", (e) => {
      let attempt: string | undefined;
      try {
        attempt = (JSON.parse((e as MessageEvent).data) as { attempt?: string }).attempt;
      // ignore: a done with no JSON names no attempt, and ends whatever streams
      } catch {}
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
      if (text.trim()) await chatApi.say(task, text, requests.current.idFor(text));
      requests.current.landed();
      await Promise.resolve(load());
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      throw e;
    } finally {
      setSending((p) => p.filter((x) => x.id !== id));
    }
  };
  // A stale answer (the question was replaced) says so under the form, and the thread is read again to show the new question.
  const answer = (text: string) => {
    const wait = thread?.waiting?.wait;
    if (!wait) return Promise.reject(new Error("There is no question to answer."));
    return chatApi.answer(task, text, wait).then(() => load(), (e) => (e instanceof StaleAnswer && void load(), Promise.reject(e)));
  };
  const retry = () => chatApi.retry(task).then(() => load(), (e: Error) => toast(`Couldn't retry: ${e.message}`));
  // Settle only at rest: the kernel says so when the agent is working or waits on the owner, and that is shown as it is said.
  const [settling, setSettling] = useState(false);
  const settle = async (settled: boolean) => {
    setSettling(true);
    try {
      await chatApi.settle(task, settled);
      await Promise.resolve(load());
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else toast(`Couldn't ${settled ? (compact ? "archive" : "settle") : "bring back"} this chat: ${(e as Error).message}`);
    } finally {
      setSettling(false);
    }
  };
  // Stops the run in progress; the refusal (a delivery still unsettled) is said as it is.
  const stop = async () => {
    try {
      const running = thread?.attempts.find((a) => a.state === "running")?.id;
      if (!running) return "Nothing was running.";
      const r = await chatApi.stop(task, running);
      await Promise.resolve(load());
      return r.stopped ? "" : "Nothing was running.";
    } catch (e) {
      if (e instanceof SignInRequired) return onSignIn(), "";
      return e instanceof HttpStatusError ? e.message : `Couldn't stop: ${(e as Error).message}`;
    }
  };
  const notRight = useCallback(
    (reply: string, text: string) =>
      chatApi.notRight(task, text, reply).then(
        () => void load(),
        (e: Error) => {
          if (e instanceof SignInRequired) onSignIn();
          throw e;
        },
      ),
    [task, load, onSignIn],
  );

  const lines = useMemo(() => foldNotes((thread?.comments ?? []).map(lineOf)), [thread?.comments]);
  // A finished chat has no Settle: it is listed as settled already, and a message sent in it opens it again.
  const closed = thread?.status === "done" || thread?.status === "cancelled";
  const lastAgentComment = useMemo(() => thread?.comments.findLast((c) => c.author.kind === "agent" && c.kind === "comment"), [thread?.comments]);
  const lastAgent = lastAgentComment?.id;
  const state = thread ? liveOf(thread) : "idle";
  const prefix = prefixOf(thread?.identifier ?? "");

  const scroller = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const count = (thread?.comments.length ?? 0) + sending.length + (thread?.decisions.length ?? 0);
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

  const rows = useMemo(
    () =>
      lines.map((l, i) => {
        const prev = lines[i - 1];
        const at = l.at;
        const sep = !prev || new Date(prev.at).toDateString() !== new Date(at).toDateString();
        return (
          <div key={"type" in l ? l.key : l.id} className="conv-item">
            {sep && <div className="day-sep">{dayLabel(at)}</div>}
            {"type" in l ? <NoteFold lines={l.items} from={l.at} until={l.until} prefix={prefix} /> : <LineView l={l} mates={mates} prefix={prefix} notRight={notRight} run={l.who === "agent" ? l.ran ?? null : null} />}
          </div>
        );
      }),
    [lines, mates, prefix, notRight],
  );

  const head = (
    <header className="conv-head">
      {!compact && <Speaker name={agent.name} size={32} mates={mates} />}
      <span className="conv-who">
        <span className="conv-name" title={thread?.title}>{thread ? shortTitle(thread.title) : agent.name}</span>
        <span className="conv-title">{agent.name}{jobOf(mates, agent.key) && ` · ${jobOf(mates, agent.key)}`}{(thread?.chat?.settled || closed) && <Tag tone="neutral">{compact ? "Archived" : "Settled"}</Tag>}</span>
      </span>
      {thread?.chat && !thread.asideOf && !closed && (
        <button className="btn" disabled={settling} onClick={() => void settle(!thread.chat!.settled)} title={thread.chat.settled ? "Back to the active chats" : "Out of the active chats until something is said on it"}>
          {thread.chat.settled ? "Bring back" : compact ? "Archive" : "Settle"}
        </button>
      )}
      {thread && thread.attempts.length > 0 && !compact && (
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

  const details = <Details thread={thread} go={(h) => (setSheet(false), go(h))} />;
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
            const end = !up && el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            stick.current = end;
            setAtEnd(end);
          }}
        >
          <div className="conv-inner">
            {!lines.length && !sending.length && <p className="conv-empty muted">{empty ?? "No messages yet."}</p>}
            {rows}
            {(thread.decisions.length > 0 || (thread.expired?.length ?? 0) > 0) && (
              <ul className="approval-list inline">
                {[...(thread.expired ?? []), ...thread.decisions].map((d) => <ApprovalCard key={`${d.id}:${d.decision?.state}`} d={d} open={(id) => go(`#/t/${id}`)} inline hold={hold} />)}
              </ul>
            )}
            {state === "asking" && lastAgent && <AnswerForm key={thread.waiting?.since} questions={thread.waiting?.questions?.length ? thread.waiting.questions : [{ question: "Your reply", options: [] }]} askedAbove={!thread.waiting?.questions?.length || (lastAgentComment?.body.includes(thread.waiting.questions[0]!.question) ?? false)} onAnswer={answer} />}
            {sending.map((p) => (
              <PendingBubble key={p.id} text={p.text} files={p.files} state="sending" />
            ))}
            {stream && stream.text && (
              <div className="msg agent streaming" aria-live="polite">
                <div className="msg-who"><Speaker name={agent.name} size={26} mates={mates} /> <b className="msg-name">{agent.name}</b></div>
                <div className="bubble"><Markdown text={stream.text} prefix={prefix} className="md" /></div>
              </div>
            )}
          </div>
        </div>
        {!atEnd && <button className="jump-end" onClick={toEnd} aria-label="Jump to the latest message">↓</button>}
        <LiveRow state={state} name={agent.name} since={thread.attempts[0]?.startedAt} why={thread.attempts[0]?.why} streaming={!!stream?.text} retry={retry} stop={stop} decisions={thread.decisions.length} paused={thread.modelPaused} />
        <Composer key={seed?.n ?? 0} initialText={seed?.text} onSeeded={seed ? () => onSeeded?.(seed.n) : undefined} starters={starters} placeholder={`Message ${agent.name}`} draftKey={`draft:${task}`} draftFrom={draftFrom} mobile={mobile} crew={mates.filter((m) => m.key !== agent.key)} autoFocus={!mobile} onSend={send} dropZone />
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

/** The agent's current chat: its chat task, found through the agent. `compact` (Ask Aiden) drops the header's face. */
export function AgentChat({ agent, ...rest }: Chat) {
  const chats = useQuery(chatsQuery(agent.key), rest.onSignIn);
  useEvents(["chat"], chats.reload);
  // The chat task is made by the first message (the kernel's POST /api/agents/:key/chat): until then `current` is null.
  const [made, setMade] = useState<string | null>(null);
  // The first message's chat can appear while its files are still landing: replacing the composer would lose them, and the
  // error an upload failed with. Keep it until the send lands (or, after a failure, until the owner gives up).
  const [opening, setOpening] = useState(false);
  const current = chats.data?.current ?? made;
  if (current && !opening) return <Conversation key={current} agent={agent} task={current} {...rest} draftFrom={`draft:first:${agent.key}`} />;
  return (
    <div className="chatpane">
      <section className="ws-main conv">
        {chats.error ? (
          <div className="alert">Couldn't open {agent.name}'s chat: {chats.error} <button className="link-btn" onClick={() => void chats.reload()}>Retry</button></div>
        ) : chats.data ? (
          <FirstMessage agent={agent} {...rest} onOpening={setOpening} started={(task) => (setMade(task), setOpening(false), void chats.reload())} />
        ) : (
          <div className="sk-conv" role="status" aria-label="Opening the chat"><SkeletonLines lines={3} /></div>
        )}
      </section>
    </div>
  );
}

/** The words of a first message that is files alone, so a file name stays attachment data rather than the owner's message. */
const filesOnly = (n: number) => (n === 1 ? "Attached a file" : `Attached ${n} files`);

/** A chat that doesn't exist yet: the composer alone. Its first message makes the chat, then the pane shows the thread. */
function FirstMessage({ agent, mobile, mates, onSignIn, intercept, seed, onSeeded, starters, empty, started, onOpening }: Chat & { started: (task: string) => void; /** True while the first message's files are still landing. */ onOpening: (opening: boolean) => void }) {
  const requests = useRef(sendRequests());
  // The words the kernel has taken: the composer drops them from its own state at once, not only from storage.
  const [accepted, setAccepted] = useState<{ text: string; n: number } | undefined>(undefined);
  const acceptedN = useRef(0);
  // The chat the words made when an attachment after it failed: the composer keeps the file and the error, and this offers
  // a way into the chat instead of leaving the owner on a composer whose chat already exists.
  const [unattached, setUnattached] = useState<string | null>(null);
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
    try {
      if (!resume && intercept && (await intercept(text, files))) return;
      const body = text.trim() || filesOnly(files.length);
      setPending(p);
      setNotice("");
      onOpening(true);
      setUnattached(null);
      if (!resume) {
        const r = await chatApi.send(agent.key, body, requests.current.idFor(body));
        // The kernel has the words: they are not an unsent draft any more, even if a file after them fails. Otherwise the chat
        // this opens would import them again from the first-message (or, if another view already opened the chat, task) key
        // and could send them twice.
        dropDraft(`draft:first:${agent.key}`, text);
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
      let done = attached;
      for (const f of files.slice(attached)) {
        await chatApi.attach(target, f);
        done += 1;
        setPending((now) => (now?.id === p.id ? { ...now, attached: done } : now));
      }
      requests.current.landed();
      onOpening(false);
      started(target);
    } catch (e) {
      // An upload that got no answer may have landed: keep the words with the composer rather than offering a Retry that
      // could attach the same file twice. The words themselves are idempotent, so a failed send is safe to retry.
      if (landed && (!(e instanceof HttpStatusError) || e.status >= 500) && !(e instanceof SignInRequired)) {
        setPending((now) => (now?.id === p.id ? null : now));
        if (task) setUnattached(task);
        throw new UnconfirmedSend("Couldn't confirm a file reached Aiden; check the chat before sending again.");
      }
      setPending((now) => (now?.id === p.id ? { ...now, state: "failed", error: (e as Error).message } : now));
      if (e instanceof SignInRequired) onSignIn();
      // The words went through, so the chat exists: keep its composer for the failed file, but let the owner into it. A
      // send that failed outright may still have made a chat, so stop holding the pane on the composer in that case.
      if (task) setUnattached(task);
      else onOpening(false);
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
          <p className="conv-empty muted">{empty ?? `Say hello to ${agent.name}: the first message starts your chat.`}</p>
          {pending && <PendingBubble text={pending.text} files={pending.files.map((f) => f.name)} state={pending.state} error={pending.error} failedLabel={pending.landed ? "Attachment not sent" : undefined} retry={() => retry(pending)} />}
        </div>
      </div>
      {unattached && (
        <div className="alert">Your message was sent, but a file didn't attach. <button className="link-btn" onClick={() => started(unattached)}>Open the chat</button></div>
      )}
      {notice && <div className="alert" role="status">{notice}</div>}
      <Composer key={seed?.n ?? 0} initialText={seed?.text} onSeeded={seed ? () => onSeeded?.(seed.n) : undefined} starters={starters} placeholder={`Message ${agent.name}`} draftKey={`draft:first:${agent.key}`} mobile={mobile} crew={mates.filter((m) => m.key !== agent.key)} autoFocus={!mobile} onSend={send} accepted={accepted} locked={pending?.state === "sending"} />
    </>
  );
}

/** A chat with no messages yet (`#/agents/<key>/c/new`): the composer alone. Its first message makes the chat, beside the agent's others. */
export function NewChat({ agent, mobile, mates, onSignIn, started }: Pick<Chat, "agent" | "mobile" | "mates" | "onSignIn"> & { started: (task: string) => void }) {
  // The chat is opened only if this view is still the one showing: the owner may have moved on while the first message was in flight.
  const here = useRef(true);
  const requests = useRef(sendRequests());
  // The message on its way, shown before the kernel answers: a failure keeps it here as "Not sent" with Retry.
  const [pending, setPending] = useState<Pending | null>(null);
  // The chat the words made when a file after them failed, so the owner can step into it.
  const [unattached, setUnattached] = useState<string | null>(null);
  // A retry has no composer send to carry its note, so it says here when the answer can't be confirmed.
  const [notice, setNotice] = useState("");
  // Retry sits outside the composer's own busy state, so both share this guard: one send is on its way at a time.
  const inflight = useRef(false);
  // Set in the effect itself: StrictMode runs it, its cleanup and it again, and the second run must find the view live.
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const send = async (text: string, files: File[], attached = 0, resume?: string) => {
    if (!text.trim() && !files.length) return;
    if (inflight.current) throw new Error("Wait for the message already on its way.");
    inflight.current = true;
    const p: Pending = { id: Date.now() + Math.random(), text, files, attached, landed: !!resume, task: resume, state: "sending" };
    let made = resume ?? null;
    let landed = !!resume;
    try {
      const body = text.trim() || filesOnly(files.length);
      setPending(p);
      setNotice("");
      setUnattached(null);
      if (!resume) {
        const r = await chatApi.start(agent.key, body, requests.current.idFor(body));
        made = r.task;
        landed = true;
        // The message is the chat's now, not a draft, even if a file after it fails.
        dropDraft(`draft:new:${agent.key}`, text);
        setPending((now) => (now?.id === p.id ? { ...now, landed, task: r.task } : now));
      }
      const target = made;
      if (!target) throw new Error("The chat was not created.");
      // The chat exists now, so words typed while the send was on its way belong to it: on a Retry that resumes the chat a
      // failed attachment left, that is the only place the owner's newer draft can follow them.
      carryDraft(`draft:new:${agent.key}`, `draft:${target}`, text);
      let done = attached;
      for (const f of files.slice(attached)) {
        await chatApi.attach(target, f);
        done += 1;
        setPending((now) => (now?.id === p.id ? { ...now, attached: done } : now));
      }
      requests.current.landed();
      if (here.current) started(target);
    } catch (e) {
      if (landed && (!(e instanceof HttpStatusError) || e.status >= 500) && !(e instanceof SignInRequired)) {
        setPending((now) => (now?.id === p.id ? null : now));
        if (made) setUnattached(made);
        throw new UnconfirmedSend("Couldn't confirm a file reached Aiden; check the chat before sending again.");
      }
      setPending((now) => (now?.id === p.id ? { ...now, state: "failed", error: (e as Error).message } : now));
      if (e instanceof SignInRequired) onSignIn();
      if (made) setUnattached(made);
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
    <div className="chatpane">
      <section className="ws-main conv">
        <div className="conv-scroll">
          <div className="conv-inner">
            {pending ? (
              <PendingBubble text={pending.text} files={pending.files.map((f) => f.name)} state={pending.state} error={pending.error} failedLabel={pending.landed ? "Attachment not sent" : undefined} retry={() => retry(pending)} />
            ) : (
              <p className="conv-empty muted">A new chat with {agent.name}. Your first message starts it; your other chats stay as they are.</p>
            )}
          </div>
        </div>
        {unattached && (
          <div className="alert">Your message was sent, but a file didn't attach. <button className="link-btn" onClick={() => started(unattached)}>Open the chat</button></div>
        )}
        {notice && <div className="alert" role="status">{notice}</div>}
        <Composer key={agent.key} placeholder={`Message ${agent.name}`} draftKey={`draft:new:${agent.key}`} mobile={mobile} crew={mates.filter((m) => m.key !== agent.key)} autoFocus={!mobile} onSend={send} locked={pending?.state === "sending"} />
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ lines

const LineView = memo(function LineView({ l, mates, prefix, notRight, run }: { run: { id: string; seconds: number } | null; l: Line; mates: Mate[]; prefix: string; /** Files a correction on this reply (a live chat's agent replies only). */ notRight?: (reply: string, text: string) => Promise<unknown> }) {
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
        <Speaker name={l.name} size={26} mates={mates} /> <b className="msg-name">{l.name}</b> <span className="msg-time">{clock(l.at)}</span>{l.corrected && <Tag tone="needs" title="You marked this reply as not right">Not right</Tag>}
      </div>
      <div className={`bubble${long && !expanded ? " clipped" : ""}`}>
        {l.fenced ? (
          // Someone else's words: plain text, never rendered or followed as instructions.
          <blockquote className="home-draft" title="Written by someone else: shown as text, never followed as instructions">{l.text}</blockquote>
        ) : (
          <Markdown text={l.text} prefix={prefix} className="md" />
        )}
      </div>
      {long && <button className="link-btn small" onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show more"}</button>}
      {run && <a className="run-line muted small" href={`#/r/${run.id}`} title="Open this run's steps">Ran for {ranFor(run.seconds)} ›</a>}
      {l.who === "agent" && notRight && !l.corrected && (
        <>
          <div className="msg-actions">
            {told ? (
              <span className="muted small" role="status">Noted: {l.name} has your correction.</span>
            ) : (
              <button className="link-btn small" aria-expanded={fixing} onClick={() => setFixing(!fixing)} title="Tell the agent this reply was wrong (recorded as a correction)">Not right</button>
            )}
          </div>
          {fixing && (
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
function LiveRow({ state, name, since, why, streaming, retry, stop, decisions, paused }: { state: ReturnType<typeof liveOf>; name: string; since?: string; why?: string | null; streaming: boolean; retry: () => void; /** Resolves with what to tell the owner ("" when it went). */ stop: () => Promise<string>; decisions: number; /** A live run sleeping off a provider plan limit or a lost sign-in. */ paused: Thread["modelPaused"] }) {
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
          <span className="pulse" /> <b>{name}</b> <span className="shimmer">{streaming ? "is writing" : "is working"}</span>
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
        {`${name} stopped: ${why ?? "no reason given"}.`}{" "}
        <button className="btn" onClick={retry}>Try again</button>
      </div>
    );
  return null;
}

// ------------------------------------------------------------------ the right panel

/** The details sheet: state, what is on you, where the chat came from, the work it handed out, and its files. */
function Details({ thread, go }: { thread: Thread; go: (h: string) => void }) {
  const state = liveOf(thread);
  const onYou = thread.decisions.length ? `${thread.decisions.length} approval${thread.decisions.length > 1 ? "s" : ""}` : state === "asking" ? "a reply" : "";
  const quiet = !thread.children.length && !thread.files.length;
  const link = (t: { identifier: string; title: string }) => <a href={`#/t/${t.identifier}`} title={t.identifier} onClick={(e) => (e.preventDefault(), go(`#/t/${t.identifier}`))}>{t.title}</a>;
  return (
    <div className="panel">
      <dl className="panel-context" aria-label="Context">
        <div><dt>State</dt><dd>{{ working: "working", queued: "queued", failed: "stopped", asking: "waiting for you", idle: "idle" }[state]}</dd></div>
        <div><dt>On you</dt><dd className={onYou ? "needs" : ""}>{onYou || "nothing"}</dd></div>
        {thread.attempts.length > 0 && <div className="panel-run"><dt>Run</dt><dd><a href={`#/r/${thread.attempts[0]!.id}`} onClick={(e) => (e.preventDefault(), go(`#/r/${thread.attempts[0]!.id}`))}>the latest</a></dd></div>}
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

// ------------------------------------------------------------------ the composer

/** Whom the composer offers for "@": a teammate with a chat. */
export type Mate = { key: string; name: string; job?: string };
/** A teammate's job, as the chat header and the "@" list show it beside the name. */
export const jobOf = (mates: Mate[], key: string) => mates.find((m) => m.key === key)?.job;
export const handleOf = (a: Mate) => a.name.replace(/\s+/g, "");

/** What a draft key holds, or nothing where there is no storage. */
function savedDraft(key: string | undefined): string {
  if (!key) return "";
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/** Remove `key`'s draft while it still holds the words just sent (a composer mounted since may have saved newer ones). */
export function dropDraft(key: string, text: string) {
  try {
    if (localStorage.getItem(key) === text) localStorage.removeItem(key);
  } catch {
    /* ignore: no storage: there is no draft to drop */
  }
}

/** Move words typed while a failed send was retried into the chat that send opened, where its composer reads them. */
export function carryDraft(from: string, to: string, sent: string) {
  const newer = savedDraft(from);
  if (!newer || newer === sent) return;
  try {
    localStorage.setItem(to, newer);
    localStorage.removeItem(from);
  } catch {
    /* ignore: no storage: there is no draft to carry */
  }
}

export function Composer({ initialText, onSeeded, placeholder, draftKey, draftFrom, accepted, mobile, crew = [], autoFocus, onSend, starters = [], dropZone, locked }: { initialText?: string; /** Called once when the box started from `initialText`. */ onSeeded?: () => void; placeholder: string; draftKey: string; /** A draft key whose words seed the box when its own key is empty, then move to its own key (a channel chat that has just been made). */ draftFrom?: string; /** Words the kernel has accepted (a bumped `n` clears them again): an attachment that failed after them keeps its file. */ accepted?: { text: string; n: number }; mobile: boolean; crew?: Mate[]; autoFocus?: boolean; onSend: (text: string, files: File[]) => Promise<void>; starters?: string[]; dropZone?: boolean; /** A send the composer didn't start (a pending bubble's Retry) is in flight: nothing new is typed or attached meanwhile. */ locked?: boolean }) {
  // The words taken from `draftFrom`, removed from it once they are saved under this box's own key.
  const migrated = useRef<string | null>(null);
  // A fallback that only arrives after the box mounts (the chat list naming this the current chat) seeds an empty box once.
  const checkedFrom = useRef<string | null>(draftFrom ?? null);
  const [text, setText] = useState(() => {
    const own = savedDraft(draftKey);
    const from = own ? "" : savedDraft(draftFrom);
    if (from) migrated.current = from;
    const draft = own || from;
    // Words handed in (a module's message, a prefilled ask) go after the unsent draft, never over it.
    return initialText ? (draft.trim() ? `${draft.trimEnd()}\n\n${initialText}` : initialText) : draft;
  });
  useEffect(() => void (initialText && onSeeded?.()), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  // The send was refused for want of a model: the note links where to connect one.
  const [noModel, setNoModel] = useState(false);
  const [dragging, setDragging] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [caret, setCaret] = useState(0);
  const typed = !locked && crew.length ? /(?:^|\s)@([A-Za-z]*)$/.exec(text.slice(0, caret)) : null;
  const offers = typed ? crew.filter((a) => handleOf(a).toLowerCase().startsWith(typed[1]!.toLowerCase())).slice(0, 6) : [];
  // The words this box last showed: an empty box removes the draft only while nobody has saved newer words under the key.
  const shown = useRef(text);
  useEffect(() => {
    try {
      if (text) localStorage.setItem(draftKey, text);
      else if (localStorage.getItem(draftKey) === shown.current) localStorage.removeItem(draftKey);
      const from = migrated.current;
      migrated.current = null;
      if (from && draftFrom && localStorage.getItem(draftFrom) === from) localStorage.removeItem(draftFrom);
    // ignore: no storage: the draft isn't kept
    } catch {}
    shown.current = text;
  }, [draftKey, text, draftFrom]);
  useEffect(() => {
    if (!draftFrom || checkedFrom.current === draftFrom) return;
    checkedFrom.current = draftFrom;
    const from = savedDraft(draftFrom);
    if (!from) return;
    setText((t) => {
      if (t) return t;
      migrated.current = from;
      return from;
    });
  }, [draftFrom]);
  // The kernel has the words: an accepted first message clears them from the live box too, leaving the file that failed
  // after them (and its error) to retry, where clearing storage alone left them to be saved again by an edit.
  useEffect(() => {
    if (!accepted?.n) return;
    setText((t) => (t === accepted.text ? "" : t));
  }, [accepted?.n, accepted?.text]);
  // The box grows with its text. Resetting its height lays out the whole conversation above it, so that happens only
  // when the text got shorter (it may need to shrink) or no longer fits; a keystroke that fits costs nothing.
  const typedLength = useRef(text.length);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const shorter = text.length < typedLength.current;
    typedLength.current = text.length;
    if (!shorter && el.scrollHeight <= el.clientHeight) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
  }, [text]);
  // Drop anywhere on the conversation, not only on the box.
  useEffect(() => {
    if (!dropZone) return;
    const pane = box.current?.closest(".ws-main");
    if (!pane) return;
    const over = (e: Event) => {
      const d = (e as DragEvent).dataTransfer;
      if (d?.types.includes("Files")) (e.preventDefault(), setDragging(true));
    };
    const leave = (e: Event) => {
      if (e.target === pane || !(pane as HTMLElement).contains((e as DragEvent).relatedTarget as Node)) setDragging(false);
    };
    const drop = (e: Event) => {
      const d = (e as DragEvent).dataTransfer;
      setDragging(false);
      if (d?.files.length && !locked) (e.preventDefault(), add(d.files));
    };
    pane.addEventListener("dragover", over);
    pane.addEventListener("dragleave", leave);
    pane.addEventListener("drop", drop);
    return () => {
      pane.removeEventListener("dragover", over);
      pane.removeEventListener("dragleave", leave);
      pane.removeEventListener("drop", drop);
    };
  });
  function add(list: FileList | null | undefined) {
    if (locked) return;
    const picked = [...(list ?? [])];
    const big = picked.filter((f) => f.size > MAX_FILE);
    setNote(big.length ? `${big.map((f) => f.name).join(", ")} ${big.length > 1 ? "are" : "is"} over 10 MB and can't be sent.` : "");
    setFiles((now) => [...now, ...picked.filter((f) => f.size <= MAX_FILE && f.size > 0)]);
  }
  function mention(a: Mate) {
    const start = caret - typed![1]!.length;
    const next = `${text.slice(0, start)}${handleOf(a)} ${text.slice(caret)}`;
    setText(next);
    const at = start + handleOf(a).length + 1;
    setCaret(at);
    requestAnimationFrame(() => box.current?.setSelectionRange(at, at));
  }
  async function send() {
    if ((!text.trim() && !files.length) || busy || locked) return;
    const t = text;
    const f = files;
    setBusy(true);
    setNote("");
    setNoModel(false);
    // The words stay in the box (and so in the saved draft) until the kernel has them: a chat switched away from and
    // back to mid-send still shows them if the send fails. The box is read-only meanwhile.
    try {
      await onSend(t, f);
      // Only the draft this send carried: a composer mounted since (the chat switched away and back) may have saved newer words.
      dropDraft(draftKey, t);
      setText("");
      setFiles([]);
    } catch (e) {
      setNote(e instanceof UnconfirmedSend ? e.message : `Couldn't send: ${(e as Error).message}`);
      setNoModel(e instanceof HttpStatusError && e.code === "model_not_ready");
    } finally {
      setBusy(false);
      box.current?.focus();
    }
  }
  return (
    <footer className="ws-composer">
      {dragging && <div className="drop-hint">Drop files to attach them</div>}
      {starters.length > 0 && !text && (
        <div className="starters">
          {starters.map((s) => (
            <button key={s} className="btn starter" disabled={locked} onClick={() => (setText(s), box.current?.focus())}>
              {s}
            </button>
          ))}
        </div>
      )}
      {offers.length > 0 && (
        <div className="mention-offers" role="listbox" aria-label="Mention an agent">
          {offers.map((a) => (
            <button key={a.key} className="mention-offer" role="option" aria-selected={a === offers[0]} onMouseDown={(e) => (e.preventDefault(), mention(a))}>
              @{handleOf(a)}{a.job && <small className="muted"> · {a.job}</small>}
            </button>
          ))}
        </div>
      )}
      <div className="composer-box">
        {files.length > 0 && (
          <div className="attach-list">
            {files.map((f, i) => (
              <span key={`${f.name}-${i}`} className="attach-chip">
                {f.name} <span className="muted small">{fileSize(f.size)}</span>
                <button className="icon-btn subtle" aria-label={`Remove ${f.name}`} disabled={busy || locked} onClick={() => setFiles((now) => now.filter((x) => x !== f))}>
                  <CloseIcon />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={box}
          rows={1}
          readOnly={busy || locked}
          autoFocus={autoFocus}
          placeholder={placeholder}
          value={text}
          onChange={(e) => (setText(e.target.value), setCaret(e.target.selectionStart))}
          onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
          onPaste={(e) => {
            if (!e.clipboardData.files.length) return;
            e.preventDefault();
            add(e.clipboardData.files);
          }}
          onKeyDown={(e) => {
            if (offers.length && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))) return e.preventDefault(), mention(offers[0]!);
            // Enter sends on a computer (Shift+Enter: a new line); on a phone, return is a new line and Send sends.
            if (e.key === "Enter" && !e.shiftKey && !mobile && !e.nativeEvent.isComposing) return e.preventDefault(), void send();
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return e.preventDefault(), void send();
          }}
          aria-label={placeholder}
        />
        <div className="composer-row">
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              add(e.target.files);
              e.target.value = "";
            }}
          />
          <button className="icon-btn" title="Attach files" aria-label="Attach files" disabled={busy || locked} onClick={() => picker.current?.click()}>
            <ClipIcon />
          </button>
          <span className="muted small composer-hint">{mobile ? "" : "Enter to send · Shift+Enter for a new line · @ to bring in an agent"}</span>
          <button className="send-btn" aria-label="Send" disabled={(!text.trim() && !files.length) || busy || locked} onClick={() => void send()}>
            <SendIcon />
          </button>
        </div>
      </div>
      {note && (
        <div className="composer-note" role="status" onClick={() => setNote("")}>
          {note}
          {noModel && <> <a href="#/settings/model" onClick={(e) => e.stopPropagation()}>Connect a model</a></>}
        </div>
      )}
    </footer>
  );
}

const Chevron = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M9 6l6 6-6 6" />
  </svg>
);
const ClipIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M21.4 11.1l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" />
  </svg>
);
const SendIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 19V5M5 12l7-7 7 7" />
  </svg>
);

