// The agent page's Chat tab (#/agents/t/<key>[/c/<chat>]): a chat beside a side column: the agent's chats (with New chat), the
// ways to reach it and the agents behind it. The bare tab is a new chat; a chat is at /c/<chat>.
import { useState } from "react";
import { Conversation, ChatFrame, FirstMessage, useMates, type ChatHead } from "./ChatPane";
import { ChatList } from "./ChatList";
import type { RosterAgent } from "./kernel-agents";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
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

/** The chat: one of the agent's (`/c/<chat>`), or a new one. `header` is the phone's, whose side column is behind its menu. */
export function ChatCard({ a, chat, text, header }: { a: RosterAgent; chat?: string; text?: string; header?: ChatHead }) {
  const agent = { key: a.key, name: a.name };
  const mates = useMates();
  const opening = useAidenOpening(a.key, chat);
  const props = { agent, mates, opening };
  // A `?text=` prefill fills the box once: consumed when it lands, so a remounted composer doesn't add it again.
  const [prefill, setPrefill] = useState(text ?? "");
  const seeded = () => (setPrefill(""), history.replaceState(null, "", location.hash.split("?")[0]));
  return (
    <section className="ui-sc">
      <div className="ui-sc-flush">
        <div className="mate-chat">
          {chat ? (
            <Conversation key={chat} task={chat} header={header} {...props} />
          ) : (
            <ChatFrame>
              {header?.({ title: "New chat", items: [] })}
              <FirstMessage key={a.key} {...props} seed={text ? { text: prefill, n: 1 } : undefined} onSeeded={seeded} started={(task) => go(`#/agents/t/${a.key}/c/${task}`)} below={header && <ChatList agent={a.key} title="Recent chats" first={5} />} />
            </ChatFrame>
          )}
        </div>
      </div>
    </section>
  );
}

function ChatsCard({ a, current }: { a: RosterAgent; current?: string }) {
  return (
    <SectionCard title="Chats" action={<a className="btn" href={`#/agents/t/${a.key}`}>New chat</a>}>
      <ChatList agent={a.key} selected={current} />
    </SectionCard>
  );
}
