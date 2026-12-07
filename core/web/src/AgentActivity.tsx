// The agent page's Activity tab: what happened around this agent, newest first, each with the task it was about. Event kinds are
// shown as plain words; agent text is never rendered as markdown.
import type { AgentPage } from "./kernel-agents";
import { EmptyState, Section } from "./ui";
import { clockOpts, stampOpts } from "./util";

/** "task.assigned" → "Task assigned". */
const words = (kind: string) => kind.replace(/[._-]+/g, " ").replace(/^./, (c) => c.toUpperCase());

const dayOf = (iso: string) => {
  const d = new Date(iso), today = new Date();
  const days = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 864e5);
  return days === 0 ? "Today" : days === 1 ? "Yesterday" : d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
};

export function AgentActivity({ page }: { page: AgentPage }) {
  const info = "The latest events about this agent and its tasks.";
  if (!page.activity.length) return <Section title="Activity" info={info}><EmptyState>Nothing yet. Each time it wakes up, what happened shows up here.</EmptyState></Section>;
  const days: [string, AgentPage["activity"]][] = [];
  for (const e of page.activity) {
    const d = dayOf(e.at);
    if (days.at(-1)?.[0] === d) days.at(-1)![1].push(e);
    else days.push([d, [e]]);
  }
  return (
    <Section title="Activity" count={page.activity.length} info={info}>
      <div className="tl">
        {days.map(([day, list]) => (
          <section key={day} className="tl-day" aria-label={day}>
            <h3 className="tl-day-head">{day}</h3>
            <ol className="tl-list">
              {list.map((e, i) => (
                <li key={`${e.at}${i}`} className="tl-item">
                  <span className="tl-node" aria-hidden />
                  <div className="tl-card">
                    <div className="tl-head">
                      <time className="tl-time" title={new Date(e.at).toLocaleString(undefined, stampOpts())}>{new Date(e.at).toLocaleTimeString(undefined, clockOpts())}</time>
                      <span className="tl-trigger">{words(e.kind)}</span>
                      {e.task && <a className="tl-task" href={`#/t/${e.task.id}`} title={e.task.title}>{e.task.title}</a>}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        ))}
      </div>
    </Section>
  );
}
