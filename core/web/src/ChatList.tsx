// An agent's chats as two lists, shown on a teammate's page and in Ask Aiden: the active ones (the channel chat first, then the
// rest newest first) and, folded away, the settled and finished ones. Each row opens that chat.
import type { Chats } from "./kernel-chat";
import { Disclosure } from "./ui";
import { ago } from "./util";

type Props = { chats: Chats; href: (task: string) => string; onPick?: (task: string) => void; selected?: string };

export function ChatList({ chats, href, onPick, selected }: Props) {
  const rows = [...(chats.currentRow ? [chats.currentRow] : []), ...chats.earlier];
  const active = rows.filter((c) => c.open && !c.settled);
  const settled = rows.filter((c) => !c.open || c.settled);
  const list = (items: typeof rows) => (
    <ul className="ask-list">
      {items.map((c) => (
        <li key={c.task.id}>
          <a className="ask-row lift" href={href(c.task.id)} aria-current={c.task.id === selected ? "page" : undefined} title={c.task.title} onClick={onPick ? (e) => (e.preventDefault(), onPick(c.task.id)) : undefined}>
            <b>{c.task.title}</b>
            <time>{ago(c.updatedAt)}</time>
          </a>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      {active.length ? list(active) : <p className="ask-empty">No active chats.</p>}
      {settled.length > 0 && <Disclosure summary={`Settled (${settled.length})`}>{list(settled)}</Disclosure>}
    </>
  );
}
