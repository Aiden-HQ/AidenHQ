// The agent page's Chat tab (#/agents/t/<key>[/c/<chat>|/c/new]): the agent's channel chat beside a side column: its chats (active
// and settled, with New chat), the ways to reach it and the agents behind it. The tab opens on the channel chat; any other chat is
// at /c/<chat>, and /c/new starts one.
import { useState } from "react";
import { AgentChat as ChannelChat, Conversation, ChatFrame, FirstMessage, useMates, type ChatHead } from "./ChatPane";
import { ChatList } from "./ChatList";
import type { RosterAgent } from "./kernel-agents";
import { QUERIES, chatsQuery } from "./queries";
import { useQuery } from "./cache";
import { SkeletonLines } from "./Skeleton";
import { useAidenOpening } from "./aiden-opening";
import { TeammateReach } from "./TeammateReach";
import { Card, Disclosure, SectionCard } from "./ui";
import { go } from "./route";
import "./team.css";

export function AgentChatTab({ a, chat, text }: { a: RosterAgent; chat?: string; text?: string }) {
  return (
    <div className="mate-grid">
      <ChatCard key={text ?? ""} a={a} chat={chat} text={text} />
      <aside className="mate-side" aria-label={`Chats and reach of ${a.name}`}>
        <ChatSide a={a} current={chat} />
      </aside>
    </div>
  );
}

/** Beside the chat (on a phone, behind "All chats"): its chats, the ways to reach it and the agents behind it. */
export function ChatSide({ a, current }: { a: RosterAgent; current?: string }) {
  const roster = useQuery(QUERIES.roster).data?.roster ?? [];
  const staff = roster.filter((r) => r.reportsTo === a.id);
  return (
    <>
      <ChatsCard a={a} current={current} />
      <TeammateReach agent={a.key} name={a.name} />
      {staff.length > 0 && (
        <Card>
          <Disclosure summary={`Team behind ${a.name} (${staff.length})`}>
            <div className="mate-staff">{staff.map((s) => <a key={s.key} href={`#/agents/all/${s.key}`}>{s.name}</a>)}</div>
          </Disclosure>
        </Card>
      )}
    </>
  );
}

/** The chat: the agent's channel chat, another of its chats (`/c/<chat>`), or a new one (`/c/new`). `header` is the phone's. */
export function ChatCard({ a, chat, text, header }: { a: RosterAgent; chat?: string; text?: string; header?: ChatHead }) {
  const agent = { key: a.key, name: a.name };
  const mates = useMates();
  const chats = useQuery(chatsQuery(a.key));
  const opening = useAidenOpening(a.key, chat);
  const props = { agent, mates, opening };
  // A `?text=` prefill fills the box once: consumed when it lands, so the composer the first send mounts doesn't add it again.
  const [prefill, setPrefill] = useState(text ?? "");
  const seeded = () => (setPrefill(""), history.replaceState(null, "", location.hash.split("?")[0]));
  const body = (
    <div className="mate-chat">
      {chat === "new" ? (
        <ChatFrame>{header?.({ title: "New chat", items: [] })}<FirstMessage key="new" {...props} draftKey={`draft:new:${agent.key}`} fresh started={(task) => go(`#/agents/t/${a.key}/c/${task}`)} /></ChatFrame>
      ) : chat ? (
        <Conversation key={chat} task={chat} header={header} {...props} draftFrom={chats.data?.current === chat ? `draft:first:${a.key}` : undefined} />
      ) : (
        <ChannelChat {...props} header={header} seed={text ? { text: prefill, n: 1 } : undefined} onSeeded={seeded} />
      )}
    </div>
  );
  // The main chat is what the Chat tab is: no title of its own; another chat says how to get back (the phone's header has Back).
  return chat && !header ? <SectionCard title="Chat" action={<a href={`#/agents/t/${a.key}`}>Back to the main chat</a>} flush>{body}</SectionCard> : <section className="ui-sc"><div className="ui-sc-flush">{body}</div></section>;
}

/** The agent's chats, active and settled, and the New chat button. */
function ChatsCard({ a, current }: { a: RosterAgent; current?: string }) {
  const chats = useQuery(chatsQuery(a.key));
  return (
    <SectionCard title="Chats" action={<a className="btn" href={`#/agents/t/${a.key}/c/new`}>New chat</a>}>
      {chats.data ? <ChatList agent={a.key} chats={chats.data} href={(task) => `#/agents/t/${a.key}/c/${task}`} selected={current ?? chats.data.current ?? undefined} /> : chats.error ? <p className="muted">Couldn't load the chats: {chats.error}</p> : <SkeletonLines lines={3} />}
    </SectionCard>
  );
}
