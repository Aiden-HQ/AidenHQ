// An agent's chats as two lists, shown on a teammate's page and in Ask Aiden: the active ones (the channel chat first, then the
// rest newest first) and, folded away, the settled and finished ones. Each row opens that chat; older ones load on request.
import { useEffect, useRef, useState } from "react";
import { chatApi, type ChatRow, type Chats } from "./kernel-chat";
import { channelName } from "./channel-names";
import { Disclosure } from "./ui";
import { ago } from "./util";

type Props = { agent: string; chats: Chats; href: (task: string) => string; onPick?: (task: string) => void; selected?: string; /** Ask Aiden calls the settled chats "Archived". */ archive?: boolean };

export function ChatList({ agent, chats, href, onPick, selected, archive }: Props) {
  // Pages read after the first: dropped when the first is read again (an event), so a settled chat never shows twice.
  const [more, setMore] = useState<{ rows: ChatRow[]; more: boolean } | null>(null);
  const [problem, setProblem] = useState("");
  useEffect(() => setMore(null), [chats]);
  // A page read for an older first page is discarded: the order it was cut from has changed.
  const first = useRef(chats);
  first.current = chats;
  const later = more?.rows ?? [];
  const rows = [...(chats.currentRow ? [chats.currentRow] : []), ...chats.earlier, ...later];
  const active = rows.filter((c) => c.open && !c.settled);
  const settled = rows.filter((c) => !c.open || c.settled);
  const older = more ? more.more : chats.more;
  const loadOlder = () => {
    const from = chats;
    return chatApi.chats(agent, chats.earlier.length + later.length).then(
      (p) => first.current === from && (setProblem(""), setMore({ rows: [...later, ...p.earlier], more: p.more })),
      (e: Error) => first.current === from && setProblem(e.message),
    );
  };
  const list = (items: ChatRow[]) => (
    <ul className="ask-list">
      {items.map((c) => (
        <li key={c.task.id}>
          <a className="ask-row lift" href={href(c.task.id)} aria-current={c.task.id === selected ? "page" : undefined} title={c.task.title} onClick={onPick ? (e) => (e.preventDefault(), onPick(c.task.id)) : undefined}>
            <b>{c.task.title}</b>
            <time>{ago(c.updatedAt)}</time>
          </a>
          {c.link && <a className="link-btn" href={c.link} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Open in {c.source ? channelName(c.source) : "its source"}</a>}
        </li>
      ))}
    </ul>
  );
  return (
    <>
      {active.length ? list(active) : <p className="ask-empty">No active chats.</p>}
      {settled.length > 0 && <Disclosure summary={`${archive ? "Archived" : "Settled"} (${settled.length}${older ? "+" : ""})`}>{list(settled)}</Disclosure>}
      {older && <button type="button" className="link-btn" onClick={() => void loadOlder()}>Show older chats</button>}
      {problem && <p className="q-error" role="alert">Couldn't load older chats: {problem}</p>}
    </>
  );
}
