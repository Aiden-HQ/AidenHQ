// A teammate's page (#/agents/<key>[/c/<chat>]): who it is and what it is doing, its one continuous chat (the thread of its chat task)
// beside a side column: what it does, its model, recent work and the agents behind it. Earlier chats are closed tasks, opened
// read-only at #/agents/<key>/c/<chat>. Rename, Pause and the model are on the agent's own page.
import { useCallback, useEffect, useState } from "react";
import { useLive } from "./events";
import { AgentChat, EarlierChat, useMates } from "./ChatPane";
import { SignInRequired } from "./kernel";
import { agentsApi, takesChat, teammateOf, type AgentPage, type RosterAgent } from "./kernel-agents";
import { QUERIES, chatsQuery, useQuery } from "./queries";
import { SkeletonLines } from "./Skeleton";
import { TeammateReach } from "./TeammateReach";
import { AgentMenu, statusLine } from "./Team";
import { SavedReceipt, useLiveSave } from "./live-save";
import { Card, Disclosure, EmptyState, Face, Facts, Page, SectionCard, StatusDot, Tag, faceProps, faceStateOf, type TagTone } from "./ui";
import { ago } from "./util";
import "./team.css";

const TASK_TONE: Record<string, [string, TagTone]> = { open: ["Open", "accent"], waiting_owner: ["Needs you", "needs"], done: ["Done", "ok"], cancelled: ["Stopped", "neutral"] };
/** A short model name for the card: the id without its vendor and "latest". */
const modelShort = (id: string) => (id ? id.split("/").at(-1)!.replace(/^~/, "").replace(/-latest$/, "") : "");

type Toast = (text: string, action?: { label: string; run: () => void }) => void;

export function TeammateView({ agentKey, chat, text, go, onSignIn, toast, mobile }: { agentKey: string; chat?: string; text?: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const rosterQ = useQuery(QUERIES.roster, onSignIn);
  useLive(["fleet"], rosterQ.reload);
  const roster = rosterQ.data?.roster;
  const a = roster?.find((r) => r.key === agentKey);
  // An agent that isn't a teammate has no chat: its own page is under All agents.
  useEffect(() => {
    if (a && !takesChat(a)) location.replace(`#/agents/all/${agentKey}`);
  }, [a, agentKey]);
  if (!roster) return <Page label="Teammate">{rosterQ.error ? <EmptyState>Couldn't load your team: {rosterQ.error}</EmptyState> : <SkeletonLines lines={6} />}</Page>;
  if (!a) return <Page label="Teammate"><EmptyState action={<a className="btn" href="#/agents">Your team</a>}>No teammate called {agentKey}.</EmptyState></Page>;
  if (!takesChat(a)) return null;
  return <Mate key={a.key} a={a} roster={roster} chat={chat} text={text} go={go} onSignIn={onSignIn} toast={toast} mobile={mobile} />;
}

function Mate({ a, roster, chat, text, go, onSignIn, toast, mobile }: { a: RosterAgent; roster: RosterAgent[]; chat?: string; text?: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const home = useQuery(QUERIES.home, onSignIn).data;
  const rosterQ = useQuery(QUERIES.roster, onSignIn);
  const live = useLiveSave(rosterQ.reload, onSignIn);
  const needs = home?.needs.rows.filter((n) => n.agent?.key === a.key).length ?? 0;
  const [page, setPage] = useState<AgentPage | null>(null);
  const [pageError, setPageError] = useState("");
  const load = useCallback(() => agentsApi.page(a.key).then((p) => (setPage(p), setPageError("")), (e) => (e instanceof SignInRequired ? onSignIn() : setPageError(e instanceof Error ? e.message : String(e)))), [a.key, onSignIn]);
  useLive(["fleet", "tasks"], load);
  const state = faceStateOf(a, needs > 0);
  const tone = a.state === "paused" ? "idle" : state === "needs" ? "needs" : state === "working" ? "working" : a.state === "failing" ? "failed" : "idle";
  const staff = roster.filter((r) => r.reportsTo === a.id);
  const card = teammateOf(a);
  return (
    <Page className="mate" label={a.name}>
      <a className="mate-back" href="#/agents">← Your team</a>
      <Card className="mate-card">
        <div className="mate-head">
          <Face seed={a.key} {...faceProps(card?.face)} state={state} size={96} label={a.name} />
          <span className="mate-who">
            <span className="mate-name"><h1>{a.name}</h1>{card && <span className="mate-job">· {card.job}</span>}</span>
            <StatusDot tone={tone}>{statusLine(a, needs)}</StatusDot>
          </span>
          <span className="mate-actions">
            <AgentMenu agent={a} roster={roster} live={live} />
            <a className="btn" href={`#/agents/all/${a.key}`}>Agent page</a>
          </span>
        </div>
        <SavedReceipt live={live} />
      </Card>
      <div className="mate-grid">
        <ChatCard key={text ?? ""} a={a} chat={chat} text={text} go={go} onSignIn={onSignIn} toast={toast} mobile={mobile} />
        <aside className="mate-side" aria-label={`About ${a.name}`}>
          {card?.sample && (
            <SectionCard title={`What ${a.name} does`}>
              <p className="mate-p">{card.sample}</p>
            </SectionCard>
          )}
          <SectionCard title="Model" action={<a href={`#/agents/all/${a.key}/settings`}>Change</a>}>
            <Facts items={[["Configured model", a.model ? <code title={a.model}>{modelShort(a.model)}</code> : "the default"]]} />
          </SectionCard>
          <TeammateReach name={a.name} />
          <RecentWork page={page} error={pageError} name={a.name} />
          <Earlier a={a} current={chat} />
          {staff.length > 0 && (
            <Card>
              <Disclosure summary={`Team behind ${a.name} (${staff.length})`}>
                <div className="mate-staff">{staff.map((s) => <a key={s.key} href={`#/agents/all/${s.key}`}>{s.name}</a>)}</div>
              </Disclosure>
            </Card>
          )}
        </aside>
      </div>
    </Page>
  );
}

/** The chat: the agent's one continuous chat, or an earlier one read only (`#/agents/<key>/c/<chat>`). */
function ChatCard({ a, chat, text, go, onSignIn, toast, mobile }: { a: RosterAgent; chat?: string; text?: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const agent = { key: a.key, name: a.name };
  const mates = useMates(onSignIn);
  const props = { agent, mobile, mates, go, onSignIn, toast };
  // A `?text=` prefill fills the box once: consumed when it lands, so the composer the first send mounts doesn't add it again.
  const [prefill, setPrefill] = useState(text ?? "");
  const seeded = () => (setPrefill(""), history.replaceState(null, "", location.hash.split("?")[0]));
  return (
    <SectionCard title="Chat" meta={chat ? "An earlier chat, read only." : undefined} action={chat ? <a href={`#/agents/t/${a.key}`}>Back to the chat</a> : undefined} flush>
      <div className="mate-chat">{chat ? <EarlierChat key={chat} task={chat} {...props} /> : <AgentChat {...props} seed={text ? { text: prefill, n: 1 } : undefined} onSeeded={seeded} />}</div>
    </SectionCard>
  );
}

function RecentWork({ page, error, name }: { page: AgentPage | null; error: string; name: string }) {
  const rows = (page?.tasks ?? []).slice(0, 5);
  return (
    <SectionCard title="Recent work" action={<a href={`#/agents/all/${page?.profile.key ?? ""}/activity`}>All work →</a>}>
      {!page && error ? (
        <p className="muted">Couldn't load {name}'s work: {error}</p>
      ) : !page ? (
        <SkeletonLines lines={3} />
      ) : rows.length ? (
        <ul className="mate-work">
          {rows.map((r) => {
            const [word, tone] = TASK_TONE[r.status] ?? [r.status, "neutral" as const];
            return (
              <li key={r.task.id}>
                <Tag tone={tone}>{word}</Tag>
                <a href={`#/t/${r.task.id}`} title={r.task.title}>{r.task.title}</a>
                <time>{ago(r.updatedAt)}</time>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mate-p">Nothing yet. Work {name} does shows here.</p>
      )}
    </SectionCard>
  );
}

/** Earlier chats: closed tasks, each opened read-only. */
function Earlier({ a, current }: { a: RosterAgent; current?: string }) {
  const earlier = useQuery(chatsQuery(a.key)).data?.earlier ?? [];
  if (!earlier.length) return null;
  return (
    <SectionCard title="Earlier chats">
      <ul className="mate-work">
        {earlier.map((c) => (
          <li key={c.task.id}>
            <a href={`#/agents/t/${a.key}/c/${c.task.id}`} aria-current={c.task.id === current ? "page" : undefined} title={c.task.title}>{c.task.title}</a>
            <time>{ago(c.updatedAt)}</time>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}
