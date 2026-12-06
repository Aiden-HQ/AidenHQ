// The chat pane: a conversation with one agent. Each agent has one continuous chat, a task (`chat_task`) whose comments are
// the thread; a message is a comment from the owner and the reply streams in as it is written, then the journaled reply
// replaces it. Earlier chats open read-only. Shown on a teammate's page (Teammate.tsx) and in Ask Aiden (AskAiden.tsx).
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnswerForm } from "./AnswerForm";
import { ApprovalCard } from "./ApprovalCard";
import { CloseIcon } from "./components";
import { agentReplies, addDelta, foldNotes, lineOf, liveOf, prefixOf, shortTitle, type Line, type Stream } from "./conversation";
import { useEvents } from "./events";
import { chatApi, streamPath, type Thread } from "./kernel-chat";
import { SignInRequired } from "./kernel";
import { Markdown } from "./markdown";
import { QUERIES, chatsQuery, threadQuery, useQuery } from "./queries";
import { SkeletonLines } from "./Skeleton";
import { Face } from "./ui";
import { MAX_FILE, clockOpts, elapsed, fileSize, stampOpts } from "./util";

type Toast = (text: string) => void;
const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { ...clockOpts() });

function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (d.toDateString() === new Date().toDateString()) return "Today";
  if (d.toDateString() === new Date(Date.now() - 86_400_000).toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

/** Whom "@" offers: the agents with a chat. */
export function useMates(onSignIn: () => void): Mate[] {
  const roster = useQuery(QUERIES.chatAgents, onSignIn).data?.roster ?? [];
  return useMemo(() => roster.filter((a) => a.hasChat).map((a) => ({ key: a.key, name: a.name })), [roster]);
}

/** The agent's face: its own key seeds it, so a rename never changes it. */
const Speaker = ({ name, size, mates }: { name: string; size: number; mates: Mate[] }) => <Face seed={mates.find((m) => m.name === name)?.key ?? name} size={size} label={name} />;

// ------------------------------------------------------------------ the conversation

type Chat = { agent: { key: string; name: string }; mobile: boolean; mates: Mate[]; go: (h: string) => void; onSignIn: () => void; toast: Toast; /** Ask Aiden: the header drops the agent's face. */ compact?: boolean; /** A message the caller takes instead (Ask Aiden: "@Max …" goes to Max's chat); true when it did. */ intercept?: (text: string) => Promise<boolean>; /** Words to put in the composer once (a bumped `n` seeds again), and example asks for the empty chat. */ seed?: { text: string; n: number }; starters?: string[]; /** The empty chat's words. */ empty?: React.ReactNode };

/**
 * One chat task's thread. `live`: it takes messages (the agent's current chat); an earlier chat is read-only, with no
 * composer and no live text. `bare`: no header.
 */
export function Conversation({ agent, task, live, mobile, mates, go, onSignIn, toast, compact, intercept, seed, starters, empty }: Chat & { task: string; live: boolean }) {
  const query = useQuery(threadQuery(task), onSignIn);
  const thread = query.data ?? null;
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
    if (!live || typeof EventSource === "undefined") return;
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
    es.addEventListener("done", () => void Promise.resolve(load()).finally(() => setStream(null)));
    return () => es.close();
  }, [live, task, load]);
  useEffect(() => void (stream && replies > startedAt.current && setStream(null)), [replies, stream]);

  const send = async (text: string, files: File[]) => {
    if (intercept && !files.length && (await intercept(text))) return;
    const id = Date.now() + Math.random();
    setSending((p) => [...p, { id, text, files: files.map((f) => f.name) }]);
    (stick.current = true), setAtEnd(true);
    try {
      for (const f of files) await chatApi.attach(task, f);
      if (text.trim()) await chatApi.send(agent.key, text);
      await Promise.resolve(load());
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      throw e;
    } finally {
      setSending((p) => p.filter((x) => x.id !== id));
    }
  };
  const answer = (text: string) => chatApi.comment(task, text).then(() => load());
  const retry = () => chatApi.retry(task).then(() => load(), (e: Error) => toast(`Couldn't retry: ${e.message}`));

  const lines = useMemo(() => foldNotes((thread?.comments ?? []).map(lineOf)), [thread?.comments]);
  const lastAgent = useMemo(() => thread?.comments.findLast((c) => c.author.kind === "agent" && c.kind === "comment")?.id, [thread?.comments]);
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
            {"type" in l ? <NoteFold lines={l.items} from={l.at} until={l.until} prefix={prefix} /> : <LineView l={l} mates={mates} prefix={prefix} />}
          </div>
        );
      }),
    [lines, mates, prefix],
  );

  const head = (
    <header className="conv-head">
      {!compact && <Speaker name={agent.name} size={32} mates={mates} />}
      <span className="conv-who">
        <span className="conv-name" title={thread?.title}>{thread ? shortTitle(thread.title) : agent.name}</span>
        <span className="conv-title">{live ? agent.name : `${agent.name} · an earlier chat`}</span>
      </span>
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
            {thread.decisions.length > 0 && (
              <ul className="approval-list inline">
                {thread.decisions.map((d) => <ApprovalCard key={d.id} d={d} open={(id) => go(`#/t/${id}`)} inline hold={hold} />)}
              </ul>
            )}
            {live && state === "asking" && lastAgent && <AnswerForm key={thread.waiting?.since} questions={[{ question: "Your reply", options: [] }]} askedAbove onAnswer={answer} />}
            {sending.map((p) => (
              <div key={p.id} className="msg owner pending sending">
                <div className="bubble">{p.text || p.files.join(", ")}</div>
                <div className="msg-meta">{p.files.length ? "Uploading…" : "Sending…"}</div>
              </div>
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
        {live ? (
          <>
            <LiveRow state={state} name={agent.name} since={thread.attempts[0]?.startedAt} why={thread.attempts[0]?.why} streaming={!!stream?.text} retry={retry} decisions={thread.decisions.length} />
            <Composer key={seed?.n ?? 0} initialText={seed?.text} starters={starters} placeholder={`Message ${agent.name}`} draftKey={`draft:${task}`} mobile={mobile} crew={mates.filter((m) => m.key !== agent.key)} autoFocus={!mobile} onSend={send} dropZone />
          </>
        ) : (
          <div className="live-row muted">An earlier chat, read only. <a href={`#/agents/${agent.key}`}>Back to the current chat</a></div>
        )}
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
  const current = chats.data?.current;
  if (current) return <Conversation key={current} agent={agent} task={current} live {...rest} />;
  return (
    <div className="chatpane">
      <section className="ws-main conv">
        {chats.error ? (
          <div className="alert">Couldn't open {agent.name}'s chat: {chats.error} <button className="link-btn" onClick={() => void chats.reload()}>Retry</button></div>
        ) : chats.data ? (
          <p className="conv-empty muted">{agent.name} has no chat yet.</p>
        ) : (
          <div className="sk-conv" role="status" aria-label="Opening the chat"><SkeletonLines lines={3} /></div>
        )}
      </section>
    </div>
  );
}

/** A closed chat, read only (`#/agents/<key>/c/<chat>`). */
export const EarlierChat = (p: Omit<Chat, "intercept" | "seed" | "starters" | "compact" | "empty"> & { task: string }) => <Conversation key={p.task} live={false} {...p} />;

// ------------------------------------------------------------------ lines

const LineView = memo(function LineView({ l, mates, prefix }: { l: Line; mates: Mate[]; prefix: string }) {
  const [expanded, setExpanded] = useState(false);
  if (l.who === "me")
    return (
      <div className="msg owner">
        <div className="bubble"><Markdown text={l.text} prefix={prefix} className="md" /></div>
        <div className="msg-meta" title={new Date(l.at).toLocaleString(undefined, stampOpts())}>{clock(l.at)}</div>
      </div>
    );
  if (l.who === "note") return <div className="notice">{l.text}</div>;
  const long = l.text.split("\n").length > 25 || l.text.length > 2400;
  return (
    <div className={`msg agent${l.who === "other" ? " other" : ""}`}>
      <div className="msg-who">
        <Speaker name={l.name} size={26} mates={mates} /> <b className="msg-name">{l.name}</b> <span className="msg-time">{clock(l.at)}</span>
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
      {/* TODO(board-api G): "Not right" (file a correction on this reply) goes here once the API has its route. */}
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
function LiveRow({ state, name, since, why, streaming, retry, decisions }: { state: ReturnType<typeof liveOf>; name: string; since?: string; why?: string | null; streaming: boolean; retry: () => void; decisions: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (state !== "working") return;
    const t = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, [state]);
  if (state === "working")
    return (
      <div className="live-row working">
        <div className="live-line">
          <span className="pulse" /> <b>{name}</b> <span className="shimmer">{streaming ? "is writing" : "is working"}</span>
          {since && <span className="live-clock">{elapsed(since)}</span>}
          {/* TODO(board-api G): Stop goes here once the API has a route that stops a running attempt. */}
        </div>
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
export type Mate = { key: string; name: string };
export const handleOf = (a: Mate) => a.name.replace(/\s+/g, "");

export function Composer({ initialText, placeholder, draftKey, mobile, crew = [], autoFocus, onSend, starters = [], dropZone }: { initialText?: string; placeholder: string; draftKey: string; mobile: boolean; crew?: Mate[]; autoFocus?: boolean; onSend: (text: string, files: File[]) => Promise<void>; starters?: string[]; dropZone?: boolean }) {
  const [text, setText] = useState(() => {
    if (initialText) return initialText;
    try {
      return localStorage.getItem(draftKey) ?? "";
    } catch {
      return "";
    }
  });
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [dragging, setDragging] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [caret, setCaret] = useState(0);
  const typed = crew.length ? /(?:^|\s)@([A-Za-z]*)$/.exec(text.slice(0, caret)) : null;
  const offers = typed ? crew.filter((a) => handleOf(a).toLowerCase().startsWith(typed[1]!.toLowerCase())).slice(0, 6) : [];
  useEffect(() => {
    try {
      if (text) localStorage.setItem(draftKey, text);
      else localStorage.removeItem(draftKey);
    // ignore: no storage: the draft isn't kept
    } catch {}
  }, [draftKey, text]);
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
      if (d?.files.length) (e.preventDefault(), add(d.files));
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
    if ((!text.trim() && !files.length) || busy) return;
    const t = text;
    const f = files;
    setBusy(true);
    setText("");
    setFiles([]);
    try {
      await onSend(t, f);
    } catch (e) {
      // Nothing is lost: the words and files come back to the box.
      setText(t);
      setFiles(f);
      setNote(`Couldn't send: ${(e as Error).message}`);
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
            <button key={s} className="btn starter" onClick={() => (setText(s), box.current?.focus())}>
              {s}
            </button>
          ))}
        </div>
      )}
      {offers.length > 0 && (
        <div className="mention-offers" role="listbox" aria-label="Mention an agent">
          {offers.map((a) => (
            <button key={a.key} className="mention-offer" role="option" aria-selected={a === offers[0]} onMouseDown={(e) => (e.preventDefault(), mention(a))}>
              @{handleOf(a)}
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
                <button className="icon-btn subtle" aria-label={`Remove ${f.name}`} disabled={busy} onClick={() => setFiles((now) => now.filter((x) => x !== f))}>
                  <CloseIcon />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={box}
          rows={1}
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
          <button className="icon-btn" title="Attach files" aria-label="Attach files" disabled={busy} onClick={() => picker.current?.click()}>
            <ClipIcon />
          </button>
          <span className="muted small composer-hint">{mobile ? "" : "Enter to send · Shift+Enter for a new line · @ to bring in an agent"}</span>
          <button className="send-btn" aria-label="Send" disabled={(!text.trim() && !files.length) || busy} onClick={() => void send()}>
            <SendIcon />
          </button>
        </div>
      </div>
      {note && (
        <div className="composer-note" role="status" onClick={() => setNote("")}>
          {note}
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

