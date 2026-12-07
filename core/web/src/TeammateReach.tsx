// A teammate page's "How to reach" card: every way people get to it, each with its state. Your own chats are always on; the
// ways a channel module declares (its own Slack app, an email address) wait on the Board API.
// TODO(board-api reach): the per-agent reach rows need the strict `pages` schema and a secret-keys read (#3039 cut the route);
// until then that row says "Coming with the next update".
import type { CSSProperties } from "react";
import { Icon, type IconName } from "./ui/icons";
import { SectionCard, StatusDot, type StatusTone } from "./ui";

interface Line { id: string; icon: IconName; tone: number; title: string; detail: string; state: { tone: StatusTone; word: string } }

export function TeammateReach({ name }: { name: string }) {
  const lines: Line[] = [
    { id: "chats", icon: "chat", tone: 0, title: "Your chats", detail: `Write “cc ${name}” in a chat.`, state: { tone: "ok", word: "Always on" } },
    { id: "channels", icon: "apps", tone: 7, title: "Its own app or address", detail: "Coming with the next update.", state: { tone: "idle", word: "Not yet" } },
  ];
  return (
    <SectionCard title={`How to reach ${name}`}>
      <ul className="reach">
        {lines.map((l) => (
          <li key={l.id} className="reach-row" style={{ "--tone-bg": `var(--tone-${l.tone}-bg)`, "--tone-fg": `var(--tone-${l.tone}-fg)` } as CSSProperties}>
            <span className="reach-ico" aria-hidden><Icon name={l.icon} size={16} /></span>
            <span className="reach-body">
              <span className="reach-top">
                <b>{l.title}</b>
                <StatusDot tone={l.state.tone}>{l.state.word}</StatusDot>
              </span>
              <span className={`reach-detail${l.state.tone === "idle" ? " off" : ""}`}>{l.detail}</span>
            </span>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}
