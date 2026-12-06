// A teammate's page (#/agents/<key>[/c/<chat>][?text=…]): who it is and what it does now, and Pause; its chat (its one
// chat, or an earlier one from the switcher) beside a generic side column: its model, how to reach it and its recent work.
import { useEffect, useState } from "react";
import { SignInRequired, api } from "./api";
import { load } from "./cache";
import { AgentChat, EarlierChat, useMates } from "./ChatPane";
import { useLive } from "./events";
import { QUERIES, agentTimelineQuery, chatsQuery, useQuery } from "./queries";
import { RenameButton, statusLine } from "./Team";
import { TeammateReach } from "./TeammateReach";
import { SkeletonLines } from "./Skeleton";
import type { RosterAgent } from "./kernel-agents";
import type { Assignee } from "./types";
import { Banner, Button, Card, EmptyState, Face, Facts, Menu, Page, SectionCard, StatusDot, Tag, faceStateOf, type TagTone } from "./ui";
import { modelShort } from "./settings-format";
import { ago } from "./util";
import "./team.css";

type Toast = (text: string, action?: { label: string; run: () => void }) => void;
const OUTCOME: Record<string, [string, TagTone]> = { running: ["Running", "accent"], done: ["Done", "ok"], failed: ["Failed", "failed"], stopped: ["Stopped", "neutral"] };


export function TeammateView({ agentKey, chat, text, crew, faces, prefix, go, onSignIn, toast, mobile }: { agentKey: string; chat?: string; text?: string; crew: Assignee[]; faces: Assignee[]; prefix: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const rosterQ = useQuery(QUERIES.roster, onSignIn);
  useLive(["fleet"], rosterQ.reload);
  const roster = rosterQ.data?.roster;
  const a = roster?.find((r) => r.key === agentKey);
  // An agent that isn't a teammate has its own page under All agents.
  useEffect(() => {
    if (a && !a.hasChat) location.replace(`#/agents/all/${agentKey}`);
  }, [a, agentKey]);
  if (!roster) return <Page label="Teammate">{rosterQ.error ? <EmptyState>Couldn't load your team: {rosterQ.error}</EmptyState> : <SkeletonLines lines={6} />}</Page>;
  if (!a)
    return (
      <Page label="Teammate">
        <EmptyState action={<a className="btn" href="#/team">Your team</a>}>No teammate called {agentKey}.</EmptyState>
      </Page>
    );
  if (!a.hasChat) return null;
  return <Mate key={a.key} a={a} roster={roster} chat={chat} text={text} crew={crew} faces={faces} prefix={prefix} go={go} onSignIn={onSignIn} toast={toast} mobile={mobile} />;
}

function Mate({ a, roster, chat, text, crew, faces, prefix, go, onSignIn, toast, mobile }: { a: RosterAgent; roster: RosterAgent[]; chat?: string; text?: string; crew: Assignee[]; faces: Assignee[]; prefix: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const key = a.key;
  const home = useQuery(QUERIES.home, onSignIn).data;
  const needs = home?.needs.rows.filter((n) => n.agent?.key === key).length ?? 0;
  const [note, setNote] = useState("");
  const paused = a.state === "paused";
  const pause = async () => {
    try {
      await api.pauseAgent(key, { paused: !paused });
      setNote("");
      // ignore: the roster refreshes on the next event or poll
      void load(QUERIES.roster.key, QUERIES.roster.fetch, QUERIES.roster.persist, true).catch(() => {});
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setNote(`Couldn't ${paused ? "resume" : "pause"} ${a.name}: ${(e as Error).message}`);
    }
  };
  const state = faceStateOf(a, needs > 0);
  const tone = paused ? "idle" : state === "needs" ? "needs" : state === "working" ? "working" : a.state === "failing" ? "failed" : "idle";
  return (
    <Page className="mate" label={a.name}>
      <a className="mate-back" href="#/team">← Your team</a>
      <Card className="mate-card">
        <div className="mate-head">
        <Face seed={key} state={state} size={96} label={a.name} />
        <span className="mate-who">
          <span className="mate-name"><h1>{a.name}</h1><RenameButton agent={a} roster={roster} /></span>
          <StatusDot tone={tone}>{statusLine(a, needs)}</StatusDot>
        </span>
        <span className="mate-actions">
          <Button onClick={() => void pause()}>{paused ? `Resume ${a.name}` : `Pause ${a.name}`}</Button>
        </span>
        </div>
        {note && <Banner tone="danger">{note}</Banner>}
      </Card>
      <div className="mate-grid">
        <ChatCard a={a} chat={chat} text={text} crew={crew} faces={faces} prefix={prefix} go={go} onSignIn={onSignIn} toast={toast} mobile={mobile} />
        <aside className="mate-side" aria-label={`About ${a.name}`}>
          <ModelCard a={a} />
          <TeammateReach agentKey={key} name={a.name} onSignIn={onSignIn} />
          <RecentWork a={a} onSignIn={onSignIn} />
        </aside>
      </div>
    </Page>
  );
}

/** Its configured model (the same value the Settings → Model editor reads), with the way to change it. */
export function ModelCard({ a }: { a: RosterAgent }) {
  return (
    <SectionCard title="Model" action={<a href={`#/team/agents/${a.key}/settings`}>Change</a>}>
      <Facts items={[["Configured model", a.model ? <code title={a.model}>{modelShort(a.model)}</code> : "the runner's default"]]} />
    </SectionCard>
  );
}

/** The chat: the agent's one continuous chat, or an earlier one read only (`#/agents/<key>/c/<chat>`). */
function ChatCard({ a, chat, text, go, onSignIn, toast, mobile }: { a: RosterAgent; chat?: string; text?: string; crew: Assignee[]; faces: Assignee[]; prefix: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const agent = { key: a.key, name: a.name };
  const mates = useMates(onSignIn);
  const earlier = useQuery(chatsQuery(agent.key), onSignIn).data?.earlier ?? [];
  const tools = earlier.length ? (
    <Menu label={`${a.name}'s earlier chats`} items={[{ label: "Current chat", onSelect: () => go(`#/agents/${agent.key}`) }, ...earlier.map((c) => ({ label: `${c.task.title} · ${ago(c.updatedAt)}`, onSelect: () => go(`#/agents/${agent.key}/c/${c.task.id}`) }))]} />
  ) : undefined;
  const props = { agent, mobile, mates, go, onSignIn, toast };
  return (
    <div className="mate-chat-wrap">
      <SectionCard title={`Chat with ${a.name}`} meta={mobile ? undefined : "Tell it what you want; it changes its own settings and shows you exactly what changed."} action={tools} flush>
        <div className="mate-chat">{chat ? <EarlierChat key={chat} task={chat} {...props} /> : <AgentChat {...props} seed={text ? { text, n: 1 } : undefined} />}</div>
      </SectionCard>
    </div>
  );
}

function RecentWork({ a, onSignIn }: { a: RosterAgent; onSignIn: () => void }) {
  const q = useQuery(agentTimelineQuery(a.key), onSignIn);
  const rows = (q.data ?? []).filter((e) => e.task.identifier).slice(0, 5);
  return (
    <SectionCard title="Recent work" action={<a href={`#/team/agents/${a.key}/activity`}>All work →</a>}>
      {q.data === undefined ? (
        <SkeletonLines lines={3} />
      ) : rows.length ? (
        <ul className="mate-work">
          {rows.map((e) => {
            const [word, tone] = OUTCOME[e.outcome] ?? [e.state, "neutral" as const];
            return (
              <li key={e.id}>
                <Tag tone={tone}>{word}</Tag>
                <a href={`#/t/${e.task.identifier}`} title={e.task.title ?? ""}>{e.task.title ?? e.task.identifier}</a>
                {e.startedAt && <time>{ago(e.startedAt)}</time>}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mate-p">Nothing yet. Work {a.name} does shows here.</p>
      )}
    </SectionCard>
  );
}
