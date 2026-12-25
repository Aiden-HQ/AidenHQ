// An agent's chats, the most recently used first, on the Chat tab, in Ask Aiden and in Home's "Recent chats". Each row opens
// that chat; older ones load on request.
import { useEffect, useRef, useState } from "react";
import { chatApi, chatTitle, type ChatRow } from "./kernel-chat";
import { channelName } from "./channel-names";
import { useQuery } from "./cache";
import { chatsQuery } from "./queries";
import { SkeletonLines } from "./Skeleton";
import { ago } from "./util";

type Props = { agent: string; onPick?: (task: string) => void; selected?: string; /** Rows shown before "Show older chats". */ first?: number; /** A heading over the list, which then draws nothing while there is nothing to list. */ title?: string };

export function ChatList({ agent, onPick, selected, first, title }: Props) {
  const chats = useQuery(chatsQuery(agent));
  // Pages read after the first: dropped when the first is read again (an event), so a chat never shows twice.
  const [more, setMore] = useState<{ rows: ChatRow[]; more: boolean } | null>(null);
  const [all, setAll] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => setMore(null), [chats.data]);
  // A page read for an older first page is discarded: the order it was cut from has changed.
  const latest = useRef(chats.data);
  latest.current = chats.data;
  const data = chats.data;
  if (!data) return chats.error ? <p className="ask-empty">Couldn't load the chats: {chats.error}</p> : title ? null : <SkeletonLines lines={3} />;
  const rows = [...data.rows, ...(more?.rows ?? [])];
  if (!rows.length) return title ? null : <p className="ask-empty">No chats yet.</p>;
  const shown = first && !all ? rows.slice(0, first) : rows;
  const held = rows.length > shown.length;
  const older = more ? more.more : data.more;
  const loadOlder = () =>
    chatApi.chats(agent, rows.length).then(
      (p) => latest.current === data && (setProblem(""), setMore({ rows: [...(more?.rows ?? []), ...p.rows], more: p.more })),
      (e: Error) => latest.current === data && setProblem(e.message),
    );
  return (
    <div className="chat-list">
      {title && <h3>{title}</h3>}
      <ul className="ask-list">
        {shown.map((c) => (
          <li key={c.task.id}>
            <a className="ask-row lift" href={`#/agents/t/${agent}/c/${c.task.id}`} aria-current={c.task.id === selected ? "page" : undefined} title={chatTitle(c)} onClick={onPick ? (e) => (e.preventDefault(), onPick(c.task.id)) : undefined}>
              <b>{chatTitle(c)}</b>
              <time>{ago(c.at)}</time>
            </a>
            {c.link && <a className="link-btn" href={c.link} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Open in {c.source ? channelName(c.source, c.link) : "its source"}</a>}
          </li>
        ))}
      </ul>
      {(held || older) && <button type="button" className="link-btn" onClick={() => (setAll(true), held ? undefined : void loadOlder())}>Show older chats</button>}
      {problem && <p className="q-error" role="alert">Couldn't load older chats: {problem}</p>}
    </div>
  );
}
