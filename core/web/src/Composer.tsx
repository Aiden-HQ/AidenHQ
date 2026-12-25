// The chat composer: the box, its draft (kept per key), "@" mentions, attachments, and the send. Chat panes, a side chat and the Studio use it.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CloseIcon } from "./components";
import { Dictation } from "./Dictation";
import { dropDraft, saveDraftFiles, savedDraft, savedDraftFiles } from "./drafts";
import { HttpStatusError } from "./kernel";
import { MAX_FILE, fileSize, useMobile, errText, nodeOf } from "./util";

/** A send whose outcome the page can't know (a network failure may still have landed): the words stay a draft and the note says to check. */
export class UnconfirmedSend extends Error {}

/** Whom the composer offers for "@": a teammate with a chat. */
export type Mate = { key: string; name: string; job?: string; face?: { src?: string; kit?: unknown } | null };
/** A teammate's job, as the chat header and the "@" list show it beside the name. */
export const jobOf = (mates: Mate[], key: string) => mates.find((m) => m.key === key)?.job;
const handleOf = (a: Mate) => a.name.replace(/\s+/g, "");

type ComposerProps = { initialText?: string; /** Called once when the box started from `initialText`. */ onSeeded?: () => void; placeholder: string; draftKey: string; /** A draft key whose words seed the box when its own key is empty, then move to its own key (a channel chat that has just been made). */ draftFrom?: string; /** Words the kernel has accepted (a bumped `n` clears them again): an attachment that failed after them keeps its file. */ accepted?: { text: string; n: number }; crew?: Mate[]; autoFocus?: boolean; onSend: (text: string, files: File[]) => Promise<void>; starters?: string[]; /** No model can answer yet: a chosen starter or a send goes here instead, and the words stay in the box. */ needsModel?: () => void; /** Whether a model can answer is not known yet: nothing is sent until it is. */ waiting?: boolean; /** The caller takes an "@name" message as a handoff (`onSend` intercepts it). */ handoff?: boolean; dropZone?: boolean; /** A send the composer didn't start (a pending bubble's Retry) is in flight: nothing new is typed or attached meanwhile. */ locked?: boolean };

export function Composer(props: ComposerProps) {
  // A draft key names one draft: changing it remounts the box, so its words and files belong to the key it shows.
  return <ComposerBox key={props.draftKey} {...props} />;
}

function ComposerBox({ initialText, onSeeded, placeholder, draftKey, draftFrom, accepted, crew = [], autoFocus, onSend, starters = [], needsModel, waiting, handoff, dropZone, locked }: ComposerProps) {
  const mobile = useMobile();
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
  // Once per mount: a new seed remounts this box (the parents key it by the seed's number).
  useEffect(() => void (initialText && onSeeded?.()), []);
  const [files, setFiles] = useState<File[]>(() => savedDraftFiles(draftKey));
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
    saveDraftFiles(draftKey, files);
  }, [draftKey, files]);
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
    const pane = box.current?.closest<HTMLElement>(".ws-main");
    if (!pane) return;
    const over = (e: DragEvent) => {
      const d = e.dataTransfer;
      if (d?.types.includes("Files")) (e.preventDefault(), setDragging(true));
    };
    const leave = (e: DragEvent) => {
      if (e.target === pane || !pane.contains(nodeOf(e.relatedTarget))) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      const d = e.dataTransfer;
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
  // Where "@name" is a handoff, a teammate's "@Max" alone only opens their chat, so it needs no model.
  const opensMate = handoff && !files.length && crew.some((a) => `@${handleOf(a)}`.toLowerCase() === text.trim().replace(/[,:;.!?]$/, "").toLowerCase());
  async function send() {
    if ((!text.trim() && !files.length) || busy || locked) return;
    if (waiting && !opensMate) return;
    if (needsModel && !opensMate) return needsModel();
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
      // Words dictated while it was sending stay: the sent words go from the front of them, when they are still there.
      setText((now) => (now.startsWith(t) ? now.slice(t.length).trim() : now));
      setFiles([]);
    } catch (e) {
      setNote(e instanceof UnconfirmedSend ? e.message : `Couldn't send: ${errText(e)}`);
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
            <button key={s} className="btn starter" disabled={locked} onClick={() => (setText(s), box.current?.focus(), needsModel?.())}>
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
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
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
          <Dictation disabled={busy || Boolean(locked)} onText={(words) => setText((now) => (now.trim() ? `${now}${/\s$/.test(now) ? "" : " "}${words}` : words))} />
          <span className="muted small composer-hint">{mobile ? "" : "Enter to send · Shift+Enter for a new line · @ to bring in an agent"}</span>
          <button className="send-btn" aria-label="Send" disabled={(!text.trim() && !files.length) || busy || locked || (waiting && !opensMate)} onClick={() => void send()}>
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

