// Home's chat box: the composer under the greeting. A send grows it once to a fixed height with the conversation scrolling
// inside; its chat is the one Ask Aiden is on (AskAiden.tsx). On a phone it stays a composer and a send opens the chat's page.
import { useEffect, useRef, useState } from "react";
import { FRONT, OpenChat, showChat, useAsk, useHomeBox } from "./AskAiden";
import type { ChatHead } from "./ChatPane";
import { ChatList } from "./ChatList";
import { useQuery } from "./cache";
import { QUERIES } from "./queries";
import { go } from "./route";
import { Button, Dialog } from "./ui";
import { useMobile } from "./util";
import "./home-chat.css";

const showPage = (agent: string, chat: string | null) => (showChat(agent, chat), go(`#/agents/t/${agent}${chat ? `/c/${chat}` : ""}`));

/** `front`: Home is the page in front. */
export function HomeChat({ front }: { front: boolean }) {
  const mobile = useMobile();
  const ask = useAsk();
  useHomeBox(front && !mobile);
  const agent = mobile ? FRONT : ask.agent;
  const chat = mobile ? null : ask.chat;
  // "New chat" keeps the box at its size.
  const [held, setHeld] = useState(false);
  const [pending, setPending] = useState(false);
  const [list, setList] = useState(false);
  const open = !mobile && (!!chat || pending || held || agent !== FRONT);
  const name = useQuery(QUERIES.roster).data?.roster.find((r) => r.key === agent)?.name ?? agent;

  // A box found open again is drawn at its size; only one opened here grows.
  const found = useRef(open);
  useEffect(() => void (open || (found.current = false)), [open]);
  // The composer takes focus for what the owner did here, never because Home was opened.
  const root = useRef<HTMLElement>(null);
  const [was] = useState({ nav: ask.nav, focus: ask.focus });
  useEffect(() => {
    if (ask.focus === was.focus) return;
    // Asked for: a box scrolled out of view comes into it, or the press would seem to do nothing.
    const t = requestAnimationFrame(() => root.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus());
    return () => cancelAnimationFrame(t);
  }, [ask.focus]);

  const close = () => (setHeld(false), setPending(false), showChat(FRONT, null));
  const head: ChatHead = ({ title }) => (
    <header className="home-chat-head">
      <h2>{agent !== FRONT && `${name} · `}{title ?? (chat ? "Chat" : "New chat")}</h2>
      {chat && (
        <>
          <Button size="sm" variant="quiet" onClick={() => (setHeld(true), showChat(agent, null))}>New chat</Button>
          <a className="btn quiet sm" href={`#/agents/t/${agent}/c/${chat}`} aria-label="Open full page" title="Open full page">
            <Glyph d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" />
          </a>
        </>
      )}
      <Button size="sm" variant="quiet" aria-label="Close" title="Close" onClick={close}>
        <Glyph d="M6 6l12 12M18 6 6 18" />
      </Button>
    </header>
  );
  return (
    <section ref={root} className={`home-chat${open ? ` open${found.current ? "" : " grow"}` : ""}${pending ? " pending" : ""}`} aria-label="Ask Aiden">
      {/* A phone's sheet writes the same draft: the box reads it again once the sheet closes. */}
      <OpenChat key={mobile && ask.open ? "behind" : "front"} agent={agent} chat={chat} show={mobile ? showPage : showChat} header={open ? head : undefined} autoFocus={!mobile && ask.nav !== was.nav} onPending={setPending} below={open && <ChatList agent={agent} title="Recent chats" first={3} onPick={(task) => showChat(agent, task)} />} />
      {!open && <button type="button" className="link-btn home-chat-recent" onClick={() => setList(true)}>Recent chats</button>}
      <Dialog open={list} onClose={() => setList(false)} title="Recent chats">
        <div onClick={(e) => e.target instanceof Element && e.target.closest("a") && setList(false)}>
          <ChatList agent={FRONT} onPick={mobile ? undefined : (task) => showChat(FRONT, task)} />
        </div>
      </Dialog>
    </section>
  );
}

const Glyph = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden><path d={d} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
);
