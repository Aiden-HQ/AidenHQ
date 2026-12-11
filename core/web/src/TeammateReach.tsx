// A teammate page's "How to reach" card: every way people get to it, each with its state. Your own chats are always on; the ways a
// channel module offers (its own Slack app, an email address) come from the kernel with the module's own word on each: connected,
// waiting for its tokens, or what is wrong with them.
import type { CSSProperties } from "react";
import { Icon, type IconName } from "./ui/icons";
import { SectionCard, StatusDot, type StatusTone } from "./ui";
import { reachQuery } from "./queries";
import { useQuery } from "./cache";

interface Line { id: string; icon: IconName; tone: number; title: string; detail: string; state: { tone: StatusTone; word: string }; fix?: string }

// `on` is working, `needs` is set up but waiting or broken, `off` is not set up.
const STATE: Record<"on" | "needs" | "off", { tone: StatusTone; word: string }> = {
  on: { tone: "ok", word: "On" },
  needs: { tone: "needs", word: "Needs you" },
  off: { tone: "idle", word: "Not set up" },
};

export function TeammateReach({ agent, name }: { agent: string; name: string }) {
  const reach = useQuery(reachQuery(agent));
  const lines: Line[] = [
    { id: "chats", icon: "chat", tone: 0, title: "Your chats", detail: `Write “cc ${name}” in a chat${reach.data?.address ? ", or cc its address in an email" : ""}.`, state: { tone: "ok", word: "Always on" } },
    ...(reach.data?.bot ? [{ id: "bot", icon: "agents" as IconName, tone: 6, title: "AidenHQ bot", detail: `Anyone can DM or @mention the Slack bot and name ${name}; it answers under ${name}'s name.`, state: { tone: "ok" as StatusTone, word: "On" } }] : []),
    ...(reach.data?.rows ?? []).map((r): Line => ({
      id: r.id,
      icon: r.kind === "app" ? "apps" : "chat",
      tone: 7,
      title: r.label,
      detail: r.detail,
      state: STATE[r.state],
      // Where to set it up or put it right.
      ...(r.state !== "on" ? { fix: `#/agents/modules/${r.manage.module}` } : {}),
    })),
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
              {l.fix && <a href={l.fix}>{l.state.tone === "needs" ? "Put it right" : "Set up"}</a>}
            </span>
          </li>
        ))}
        {reach.error && <li className="reach-row"><span className="reach-body"><span className="reach-detail off">Its other ways couldn't be read just now.</span></span></li>}
      </ul>
    </SectionCard>
  );
}
