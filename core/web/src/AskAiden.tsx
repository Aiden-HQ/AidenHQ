// Ask Aiden (⌘J, the top bar): a side panel on the right with Aiden's one continuous chat and its composer. Non-modal: no
// backdrop, no focus trap, the page stays usable and it stays open across pages. "@Max …" hands the message to Max's chat
// and the panel shows it. Its chats are a list (active, settled folded away) with New chat; a chat opens in the panel. Open
// state lives in memory only.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AgentChat, Conversation, ChatFrame, FirstMessage, matesOf, useMates } from "./ChatPane";
import { jobOf } from "./Composer";
import { ChatList } from "./ChatList";
import { chatApi, sendRequests } from "./kernel-chat";
import { QUERIES, chatsQuery } from "./queries";
import { load, useQuery } from "./cache";
import { askKey } from "./Shell";
import { toast } from "./toast";
import { Button, Face, Kbd, SidePanel, faceProps } from "./ui";

const FRONT = "chief-of-staff";
// The empty chat's example asks: a schedule in plain words and the library, then the two everyday ones.
const STARTERS = ["Every weekday at 9, list my overdue tasks", "What can you do?", "What needs me today?", "Hire a teammate…"];

/** The panel's state, outside React: any button, key or page opens it. `agent`: whose chat it shows; `chat`: one of its other chats, or "new" (none: its channel chat); `textAt`: counts requests to put words in the composer, so the same words asked for twice seed twice. */
const store: { open: boolean; agent: string; chat: string | null; text: string; textAt: number; n: number; /** Counts the owner's moves between chats: a send that finishes later repoints the panel only if none happened. */ nav: number; listeners: Set<() => void> } = { open: false, agent: FRONT, chat: null, text: "", textAt: 0, n: 0, nav: 0, listeners: new Set() };
const view = (agent: string, chat: string | null) => ((store.agent = agent), (store.chat = chat), store.nav++);
const emit = () => (store.n++, store.listeners.forEach((l) => l()));
const subscribe = (l: () => void) => (store.listeners.add(l), () => void store.listeners.delete(l));

/** Opens Ask Aiden (with `text` in the composer, on Aiden's chat, or on its chat `chat`); `toggle` closes it when open. */
export function openAsk(opts: { text?: string; chat?: string; toggle?: boolean } = {}): void {
  if (opts.toggle && store.open) store.open = false;
  else {
    store.open = true;
    if (opts.text) (store.text = opts.text), (store.textAt++), view(FRONT, null);
    // One of Aiden's own chats (a task id), shown in the panel.
    if (opts.chat) view(FRONT, opts.chat);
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
  Object.assign(store, { open: false, agent: FRONT, chat: null, text: "" });
}
export const useAskOpen = () => useSyncExternalStore(subscribe, () => store.open);

/** Mounted once by App; reads nothing until first opened, so a closed panel costs nothing. */
export function AskAiden() {
  const open = useAskOpen();
  const [used, setUsed] = useState(open);
  useEffect(() => void (open && setUsed(true)), [open]);
  return used ? <AskPanel /> : null;
}

function AskPanel() {
  useSyncExternalStore(subscribe, () => store.n);
  const open = store.open;
  const [history, setHistory] = useState(false);
  const handoffs = useRef(sendRequests());
  // A chat opened from elsewhere (a Home step) shows its conversation, not the list the panel was last on.
  useEffect(() => {
    const h = (e: Event) => {
      const d: { chat?: string; text?: string } | null = e instanceof CustomEvent ? e.detail : null;
      if (d?.chat || d?.text) setHistory(false);
    };
    window.addEventListener("aidenhq:ask", h);
    return () => window.removeEventListener("aidenhq:ask", h);
  }, []);
  const mates = useMates();
  const rosterQuery = useQuery(QUERIES.roster);
  const roster = rosterQuery.data?.roster ?? [];
  const matched = roster.find((r) => r.key === store.agent);
  const agent = matched ?? { key: store.agent, name: store.agent === FRONT ? "Aiden" : store.agent };
  const chats = useQuery(chatsQuery(agent.key));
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
    if (!m) return false;
    const at = store.nav;
    // A typed "@name" resolves against the fresh loaded roster; a stale or missing one is read first (a failed read refuses the send, keeping the words).
    const team = (rosterQuery.stale ? undefined : rosterQuery.data) ?? (await load(QUERIES.roster));
    const to = matesOf(team.roster).find((x) => x.name.replace(/\s+/g, "").toLowerCase() === m[1]!.toLowerCase());
    if (!to) return false;
    // A handoff carries words only: refuse before anything is uploaded to Aiden's chat.
    if (files.length) throw new Error(`Files can't go with an @${to.name.replace(/\s+/g, "")} handoff. Open ${to.name}'s chat to send them.`);
    if (m[2]!.trim()) await chatApi.send(to.key, m[2]!.trim(), handoffs.current.idFor(m[2]!.trim()));
    handoffs.current.landed();
    // The owner may have opened another chat while it was sending: that choice stands.
    if (store.nav !== at) toast(`Sent to ${to.name}`);
    else {
      view(to.key, null);
      setHistory(false);
      emit();
    }
    return true;
  };

  const job = agent.key === FRONT ? "Chief of staff · knows your whole team" : jobOf(mates, agent.key) ?? "Teammate";
  const historyBtn = (
    <Button variant="quiet" aria-label={history ? "Back to the chat" : "Chats"} aria-pressed={history} title={history ? "Back to the chat" : "Chats"} onClick={() => setHistory(!history)}>
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden><path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </Button>
  );
  /** Shows one of the agent's chats in the panel (`null`: its channel chat; "new": a chat to start). */
  const show = (chat: string | null) => (view(agent.key, chat), setHistory(false), emit());
  // A prefilled message (openAsk({ text })) seeds the composer once; it then lives in the saved draft, so edits survive a remount.
  // It is Aiden's composer that takes it, once: after that the draft is the truth (a remount, or Max's composer, gets none).
  // `textAt` is the request, not the words: asking for the same suggestion again (Try again after a send) seeds again.
  const seed = useRef({ text: "", at: 0, n: 0, used: false });
  if (store.text && store.textAt !== seed.current.at) seed.current = { text: store.text, at: store.textAt, n: seed.current.n + 1, used: false };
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
        face={<Face seed={agent.key} {...faceProps(matched?.teammate?.face)} size={32} label={agent.name} />}
        headerActions={
          <>
            {agent.key !== FRONT && <Button size="sm" variant="quiet" onClick={() => (view(FRONT, null), setHistory(false), emit())}>Back to Aiden</Button>}
            {store.chat && !history && <Button size="sm" variant="quiet" onClick={() => show(null)}>Main chat</Button>}
            {historyBtn}
          </>
        }
      >
        {history ? (
          <div className="ask-history">
            <div className="ask-history-head">
              <b>Chats with {agent.name}</b>
              <Button size="sm" onClick={() => show("new")}>New chat</Button>
            </div>
            {chats.data ? <ChatList archive agent={agent.key} chats={chats.data} href={(task) => `#/agents/t/${agent.key}/c/${task}`} onPick={(task) => show(task)} selected={store.chat ?? chats.data.current ?? undefined} /> : chats.error ? <p className="ask-empty">Couldn't load the chats: {chats.error}</p> : <p className="ask-empty">Loading…</p>}
          </div>
        ) : store.chat === "new" ? (
          <ChatFrame><FirstMessage key={`new:${agent.key}`} agent={agent} mates={mates} intercept={intercept} draftKey={`draft:new:${agent.key}`} fresh started={(task) => show(task)} /></ChatFrame>
        ) : store.chat ? (
          <Conversation key={store.chat} task={store.chat} agent={agent} mates={mates} variant="sheet" intercept={intercept} draftFrom={chats.data?.current === store.chat ? `draft:first:${agent.key}` : undefined} />
        ) : (
          <AgentChat key={agent.key} agent={agent} mates={mates} variant="sheet" intercept={intercept} seed={{ text: seeded.text, n: seeded.n }} onSeeded={onSeeded} starters={agent.key === FRONT ? STARTERS : undefined} empty={agent.key === FRONT ? <>Ask about anything your team is doing, or hand Aiden something to take off your plate. Start with @ to talk to a teammate. <Kbd>{askKey}</Kbd> opens and closes this.</> : undefined} />
        )}
      </SidePanel>
    </div>
  );
}
