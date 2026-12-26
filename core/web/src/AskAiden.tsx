// Ask Aiden (⌘J, the top bar) and the one open chat behind it: an agent and one of its chats, or a new one. The side panel
// shows it on every page but Home, whose box (HomeChat.tsx) shows the same one, so a chat is never on screen twice.
// Non-modal: no backdrop, no focus trap, the page stays usable. "@Max …" starts a chat with Max and shows it. The state
// lives in memory only: a reload is a new chat with Aiden.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChatFrame, Conversation, FirstMessage, matesOf, useMates, type ChatHead } from "./ChatPane";
import { jobOf } from "./Composer";
import { ChatList } from "./ChatList";
import { chatApi, sendRequests } from "./kernel-chat";
import { QUERIES } from "./queries";
import { useAidenOpening } from "./aiden-opening";
import { load, useQuery } from "./cache";
import { toast } from "./toast";
import { Button, Face, SidePanel, faceProps } from "./ui";

export const FRONT = "chief-of-staff";

/** Outside React: any button, key or page opens it. */
type Store = { open: boolean; agent: string; chat: string | null; seed: { text: string; n: number; used: boolean }; nav: number; home: boolean; focus: number; version: number; listeners: Set<() => void> };
const store: Store = {
  /** The side panel. */
  open: false,
  agent: FRONT,
  /** The chat's task id; null: a new one. */
  chat: null,
  /** Words asked to be put in Aiden's composer; `n` counts the requests, so the same words asked twice seed twice. */
  seed: { text: "", n: 0, used: true },
  /** Counts the moves between chats: a send that finishes later shows its chat only if none happened. */
  nav: 0,
  /** Home's box is in front: asking goes there, and `focus` counts those asks. */
  home: false,
  focus: 0,
  version: 0,
  listeners: new Set(),
};
const emit = () => (store.version++, store.listeners.forEach((l) => l()));
const subscribe = (l: () => void) => (store.listeners.add(l), () => void store.listeners.delete(l));
const view = (agent: string, chat: string | null) => ((store.agent = agent), (store.chat = chat), store.nav++);

/** The open chat, re-rendering on every change. */
export function useAsk() {
  useSyncExternalStore(subscribe, () => store.version);
  return store;
}
export const useAskOpen = () => useSyncExternalStore(subscribe, () => store.open);
/** Shows `chat` of `agent` (null: a new one) wherever the open chat is on screen. */
export const showChat = (agent: string, chat: string | null) => (view(agent, chat), emit());

/** Opens Ask Aiden (with `text` in a new chat's composer, or on Aiden's chat `chat`); on Home it goes to the box. `toggle` closes an open panel. */
export function openAsk(opts: { text?: string; chat?: string; toggle?: boolean } = {}): void {
  if (opts.toggle && store.open) store.open = false;
  else {
    if (opts.text) (store.seed = { text: opts.text, n: store.seed.n + 1, used: false }), view(FRONT, null);
    if (opts.chat) view(FRONT, opts.chat);
    if (store.home) store.focus++;
    else store.open = true;
  }
  emit();
}
export const toggleAsk = () => openAsk({ toggle: true });
/** Closes the panel, keeping its chat (a link followed from the phone's full-screen sheet). */
export function closeAsk(): void {
  if (!store.open) return;
  store.open = false;
  emit();
}
/** Home's box takes Ask Aiden while `front`; an open panel closes, its chat is the box's now. */
export function useHomeBox(front: boolean) {
  useEffect(() => {
    if (!front) return;
    store.home = true;
    closeAsk();
    return () => void (store.home = false);
  }, [front]);
}
/** For tests: back to a closed panel on a new chat with Aiden. */
export function resetAskForTest() {
  Object.assign(store, { open: false, agent: FRONT, chat: null, seed: { text: "", n: 0, used: true }, home: false });
}

/** `chat` of `agent`, or a new one, as the panel and Home's box show it. `show` takes the chat a send lands in. */
export function OpenChat({ agent: key, chat, show, header, autoFocus, onPending, below }: { agent: string; chat: string | null; show: (agent: string, chat: string | null) => void; header?: ChatHead; autoFocus?: boolean; onPending?: (pending: boolean) => void; below?: React.ReactNode }) {
  const { seed, nav } = useAsk();
  const mates = useMates();
  const rosterQuery = useQuery(QUERIES.roster);
  const name = rosterQuery.data?.roster.find((r) => r.key === key)?.name ?? (key === FRONT ? "Aiden" : key);
  const agent = { key, name };
  const opening = useAidenOpening(key, chat ?? undefined);
  const handoffs = useRef(sendRequests());
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  /** "@Max …": the rest of the message starts a chat with Max; "@Max" alone opens a new one. */
  const intercept = async (text: string, files: File[]) => {
    const m = /^@([^\s,:;.!?]+)[,:;.!?]?\s*([\s\S]*)$/.exec(text.trim());
    if (!m) return false;
    const at = store.nav;
    // A typed "@name" resolves against the fresh loaded roster; a stale or missing one is read first (a failed read refuses the send, keeping the words).
    const team = (rosterQuery.stale ? undefined : rosterQuery.data) ?? (await load(QUERIES.roster));
    const to = matesOf(team.roster).find((x) => x.name.replace(/\s+/g, "").toLowerCase() === m[1]!.toLowerCase());
    if (!to) return false;
    // A handoff carries words only: refuse before anything is uploaded to the chat it was typed in.
    if (files.length) throw new Error(`Files can't go with an @${to.name.replace(/\s+/g, "")} handoff. Open ${to.name}'s chat to send them.`);
    const words = m[2]!.trim();
    // The request id names the teammate too: the same words for another one are another chat.
    const made = words ? await chatApi.start(to.key, words, handoffs.current.idFor(`${to.key} ${words}`)) : null;
    handoffs.current.landed();
    // The owner may have moved on while it was sending: that choice stands.
    if (store.nav !== at || !here.current) toast(`Sent to ${to.name}`);
    else show(to.key, made?.task ?? null);
    return true;
  };
  const onSeeded = useCallback((n: number) => {
    if (store.seed.n !== n || store.seed.used) return;
    store.seed = { ...store.seed, used: true };
    emit();
  }, []);

  if (chat) return <Conversation key={chat} task={chat} agent={agent} mates={mates} variant="sheet" header={header} autoFocus={autoFocus} intercept={intercept} opening={opening} />;
  return (
    <ChatFrame>
      {header?.({ items: [] }) ?? null}
      <FirstMessage key={`${key}:${nav}`} agent={agent} mates={mates} autoFocus={autoFocus} intercept={intercept} opening={opening} seed={{ text: key === FRONT && !seed.used ? seed.text : "", n: seed.n }} onSeeded={onSeeded} started={(task) => show(key, task)} onPending={onPending} below={below} />
    </ChatFrame>
  );
}

/** Mounted once by App; reads nothing until first opened, so a closed panel costs nothing. */
export function AskAiden() {
  const open = useAskOpen();
  const [used, setUsed] = useState(open);
  useEffect(() => void (open && setUsed(true)), [open]);
  return used ? <AskPanel /> : null;
}

function AskPanel() {
  const { open, agent: key, chat, nav } = useAsk();
  const mates = useMates();
  const roster = useQuery(QUERIES.roster).data?.roster;
  const matched = roster?.find((r) => r.key === key);
  const name = matched?.name ?? (key === FRONT ? "Aiden" : key);
  const close = useCallback(() => {
    closeAsk();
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
  }, [open, nav]);
  const job = key === FRONT ? "Chief of staff · knows your whole team" : jobOf(mates, key) ?? "Agent";
  return (
    <div id="ask-aiden" ref={root} className="ask-aiden">
      <SidePanel
        open={open}
        onClose={close}
        title={key === FRONT ? "Ask Aiden" : `Chat with ${name}`}
        sub={job}
        face={<Face seed={key} {...faceProps(matched?.teammate?.face)} size={32} label={name} />}
        headerActions={
          <>
            {key !== FRONT && <Button size="sm" variant="quiet" onClick={() => showChat(FRONT, null)}>Back to Aiden</Button>}
            {chat && <Button size="sm" variant="quiet" title="A new chat, with your recent ones under it" onClick={() => showChat(key, null)}>New chat</Button>}
          </>
        }
      >
        <OpenChat agent={key} chat={chat} show={showChat} below={<ChatList agent={key} title="Recent chats" first={5} onPick={(task) => showChat(key, task)} />} />
      </SidePanel>
    </div>
  );
}
