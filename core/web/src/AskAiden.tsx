// Ask Aiden (⌘J, the top bar): a side panel on the right with Aiden's one continuous chat and its composer. Non-modal: no
// backdrop, no focus trap, the page stays usable and it stays open across pages. "@Max …" hands the message to Max's chat
// and the panel shows it. Earlier chats are a plain list, each opened read-only. Open state lives in memory only.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AgentChat, useMates } from "./ChatPane";
import { chatApi, sendRequests } from "./kernel-chat";
import { SignInRequired } from "./kernel";
import { QUERIES, chatsQuery, useQuery } from "./queries";
import { askKey } from "./Shell";
import { Button, Face, Kbd, SidePanel } from "./ui";
import { ago } from "./util";

const FRONT = "chief-of-staff";
// The empty chat's example asks: a schedule in plain words and the library, then the two everyday ones.
const STARTERS = ["Every weekday at 9, list my overdue tasks", "What can you do?", "What needs me today?", "Hire a teammate…"];

/** The panel's state, outside React: any button, key or page opens it. `agent`: whose chat it shows. */
const store = { open: false, agent: FRONT, text: "", n: 0, listeners: new Set<() => void>() };
const emit = () => (store.n++, store.listeners.forEach((l) => l()));
const subscribe = (l: () => void) => (store.listeners.add(l), () => void store.listeners.delete(l));

/** Opens Ask Aiden (with `text` in the composer, on Aiden's chat); `toggle` closes it when open. */
export function openAsk(opts: { text?: string; toggle?: boolean } = {}): void {
  if (opts.toggle && store.open) store.open = false;
  else {
    store.open = true;
    if (opts.text) (store.text = opts.text), (store.agent = FRONT);
  }
  emit();
  window.dispatchEvent(new CustomEvent("aidenhq:ask", { detail: opts }));
}
export const toggleAsk = () => openAsk({ toggle: true });
/** Closes it, keeping its chat (a link followed from the phone's full-screen sheet). */
export function closeAsk(): void {
  if (!store.open) return;
  store.open = false;
  emit();
}
/** For tests: back to a closed panel on Aiden's chat. */
export function resetAskForTest() {
  Object.assign(store, { open: false, agent: FRONT, text: "" });
}
export const useAskOpen = () => useSyncExternalStore(subscribe, () => store.open);

type Props = { mobile: boolean; go: (h: string) => void; onSignIn: () => void; toast: (t: string) => void };

/** Mounted once by App; reads nothing until first opened, so a closed panel costs nothing. */
export function AskAiden(props: Props) {
  const open = useAskOpen();
  const [used, setUsed] = useState(open);
  useEffect(() => void (open && setUsed(true)), [open]);
  return used ? <AskPanel {...props} /> : null;
}

function AskPanel({ mobile, go, onSignIn, toast }: Props) {
  useSyncExternalStore(subscribe, () => store.n);
  const open = store.open;
  const [history, setHistory] = useState(false);
  const handoffs = useRef(sendRequests());
  const mates = useMates(onSignIn);
  const roster = useQuery(QUERIES.chatAgents, onSignIn).data?.roster ?? [];
  const agent = roster.find((r) => r.key === store.agent) ?? { key: store.agent, name: store.agent === FRONT ? "Aiden" : store.agent };
  const earlier = useQuery(chatsQuery(agent.key), onSignIn).data?.earlier ?? [];
  const close = useCallback(() => {
    store.open = false;
    emit();
    // Back to the button that opens it when focus was left nowhere (⌘J from the page).
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLElement>('[aria-controls="ask-aiden"]')?.focus();
    });
  }, []);
  // On open, focus goes to the composer (the opener gets it back on close: SidePanel).
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const t = requestAnimationFrame(() => root.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(t);
  }, [open, agent.key, history]);

  /** "@Max …": the rest of the message goes to Max's chat, and the panel shows that chat. */
  const intercept = async (text: string, files: File[]) => {
    const m = /^@([^\s,:;.!?]+)[,:;.!?]?\s*([\s\S]*)$/.exec(text.trim());
    const to = m && mates.find((x) => x.name.replace(/\s+/g, "").toLowerCase() === m[1]!.toLowerCase());
    if (!m || !to) return false;
    // A handoff carries words only: refuse before anything is uploaded to Aiden's chat.
    if (files.length) throw new Error(`Files can't go with an @${to.name.replace(/\s+/g, "")} handoff. Open ${to.name}'s chat to send them.`);
    try {
      if (m[2]!.trim()) await chatApi.send(to.key, m[2]!.trim(), handoffs.current.idFor(m[2]!.trim()));
      handoffs.current.landed();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      throw e;
    }
    store.agent = to.key;
    setHistory(false);
    emit();
    return true;
  };

  const job = agent.key === FRONT ? "Chief of staff · knows your whole team" : "Teammate";
  const historyBtn = (
    <Button variant="quiet" aria-label={history ? "Back to the chat" : "Earlier chats"} aria-pressed={history} title={history ? "Back to the chat" : "Earlier chats"} onClick={() => setHistory(!history)}>
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden><path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </Button>
  );
  // A prefilled message (openAsk({ text })) seeds the composer once; it then lives in the saved draft, so edits survive a remount.
  // It is Aiden's composer that takes it, once: after that the draft is the truth (a remount, or Max's composer, gets none).
  const seed = useRef({ text: "", n: 0, last: "", used: false });
  if (store.text && store.text !== seed.current.last) seed.current = { text: store.text, n: seed.current.n + 1, last: store.text, used: false };
  if (!store.text) seed.current.last = "";
  // Used once a composer started from it: not while the chat is still loading, when no composer exists to take it.
  const onSeeded = useCallback((n: number) => void (seed.current.n === n && !seed.current.used && ((seed.current.used = true), emit())), []);
  const seeded = agent.key === FRONT && !seed.current.used ? seed.current : { text: "", n: seed.current.n };
  return (
    <div id="ask-aiden" ref={root} className="ask-aiden">
      <SidePanel
        open={open}
        onClose={close}
        title={agent.key === FRONT ? "Ask Aiden" : `Chat with ${agent.name}`}
        sub={job}
        face={<Face seed={agent.key} size={32} label={agent.name} />}
        headerActions={
          <>
            {agent.key !== FRONT && <Button size="sm" variant="quiet" onClick={() => ((store.agent = FRONT), setHistory(false), emit())}>Back to Aiden</Button>}
            {historyBtn}
          </>
        }
      >
        {history ? (
          <div className="ask-history">
            {earlier.length ? (
              <ul className="ask-list">
                {earlier.map((c) => (
                  <li key={c.task.id}>
                    <a className="ask-row lift" href={`#/agents/t/${agent.key}/c/${c.task.id}`} onClick={() => (setHistory(false), mobile && close())}>
                      <b>{c.task.title}</b>
                      <time>{ago(c.updatedAt)}</time>
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="ask-empty">No earlier chats with {agent.name}.</p>
            )}
          </div>
        ) : (
          <AgentChat key={agent.key} agent={agent} mobile={mobile} mates={mates} go={go} onSignIn={onSignIn} toast={toast} compact intercept={intercept} seed={{ text: seeded.text, n: seeded.n }} onSeeded={onSeeded} starters={agent.key === FRONT ? STARTERS : undefined} empty={agent.key === FRONT ? <>Ask about anything your team is doing, or hand Aiden something to take off your plate. Start with @ to talk to a teammate. <Kbd>{askKey}</Kbd> opens and closes this.</> : undefined} />
        )}
      </SidePanel>
    </div>
  );
}
