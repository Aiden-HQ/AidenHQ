// Home's team. While setup is open: the whole roster, names and jobs, so day one shows who there is (those not added yet open
// their card on Add). After it: a tile each, with their name, job and what they are doing. Each opens that teammate.
import { NEEDS_YOU, WORK_STATE } from "../../sdk/src/state-names";
import type { TeammateRow } from "./kernel-agents";
import type { Home } from "./kernel-home";
import { useQuery } from "./cache";
import { QUERIES, teammatesQuery } from "./queries";
import { Face, faceProps, type FaceState } from "./ui";
import { StatusDot, type StatusTone } from "./ui/StatusDot";
import { Tile } from "./ui/Tile";

type Mate = Home["team"][number];

/** `asking`: the agents with a row in Needs you. A parked run alone (a provider limit, another task) asks nothing of the owner. */
const faceState = (s: Mate["state"], asks: boolean): FaceState => (asks || s === "failing" ? "needs" : s === "working" || s === "queued" ? "working" : "idle");
const STATE: Record<Mate["state"], { tone: StatusTone; word: string } | null> = {
  working: { tone: "working", word: WORK_STATE.working },
  queued: { tone: "idle", word: WORK_STATE.queued },
  waiting: { tone: "idle", word: WORK_STATE.waiting },
  failing: { tone: "failed", word: WORK_STATE.failed },
  paused: { tone: "idle", word: WORK_STATE.paused },
  idle: null,
};

/** A teammate's face as Team draws it: with its own kit, wherever a row names it only by key. */
export function MateFace({ agent, size, state = "idle" }: { agent: { key: string; name: string }; size: number; state?: FaceState }) {
  const mate = useQuery(QUERIES.roster).data?.roster.find((a) => a.key === agent.key)?.teammate;
  return <Face seed={agent.key} {...faceProps(mate?.face)} state={state} size={size} label={agent.name} />;
}

const SeeTeam = () => <a className="home-team-all" href="#/agents">See your team</a>;

export function TeamTiles({ team, asking, noModel, pending }: { team: Mate[]; asking: ReadonlySet<string>; noModel?: boolean; /** Painted from the last visit: no claim about what anyone is doing. */ pending?: boolean }) {
  const mates = useQuery(teammatesQuery).data;
  const rows = mates?.rows ?? [];
  // Who is not set up comes with the teammates read: until then nobody's work is spoken of.
  const unknown = pending || (!noModel && !mates);
  const unset: ReadonlySet<string> = new Set(noModel ? team.map((t) => t.agent.key) : rows.filter((r) => r.onTeam && r.connections.length > 0).map((r) => r.key));
  // Ready is not said: a tile speaks only when there is something to know.
  const status = (t: Mate) => {
    if (asking.has(t.agent.key)) return <StatusDot tone="needs">{NEEDS_YOU}</StatusDot>;
    if (unknown) return null;
    if (unset.has(t.agent.key)) return <StatusDot tone="idle">{WORK_STATE.notSetUp}</StatusDot>;
    const say = STATE[t.state];
    return say && <StatusDot tone={say.tone}>{say.word}</StatusDot>;
  };
  if (!team.length) return null;
  return (
    <section className="home-team enter" aria-label="Your team">
      <header className="home-team-head">
        <h2 className="home-h2">Your team</h2>
        <SeeTeam />
      </header>
      <div className="home-team-grid">
        {team.map((t) => (
          <Tile key={t.agent.key} href={`#/agents/t/${t.agent.key}`} name={t.agent.key} title={t.agent.name} status={status(t)} face={<Face seed={t.agent.key} {...faceProps(t.face)} state={faceState(unknown ? "idle" : t.state, asking.has(t.agent.key))} size={40} label={t.agent.name} />}>
            {t.job}
          </Tile>
        ))}
      </div>
    </section>
  );
}

export function Roster({ team, asking }: { team: Mate[]; asking: ReadonlySet<string> }) {
  const rows = useQuery(teammatesQuery).data?.rows ?? [];
  const here = new Set(team.map((t) => t.agent.key));
  const mates = [
    ...team.map((t) => ({ key: t.agent.key, name: t.agent.name, job: t.job, face: t.face, state: faceState(t.state, asking.has(t.agent.key)), href: `#/agents/t/${t.agent.key}` })),
    ...rows.filter((r: TeammateRow) => !r.onTeam && !here.has(r.key)).map((r) => ({ key: r.key, name: r.name, job: r.job, face: r.face, state: "idle" as const, href: `#/agents/add?setup=${encodeURIComponent(r.ref)}` })),
  ];
  if (!mates.length) return null;
  return (
    <section className="home-team enter" aria-label="Your team">
      <header className="home-team-head">
        <h2 className="home-h2">Your team</h2>
        <p>Aiden leads. The others start as you connect your apps.</p>
        <SeeTeam />
      </header>
      <ul className="home-roster">
        {mates.map((m) => (
          <li key={m.key}>
            <a className="home-mate" href={m.href}>
              <Face seed={m.key} {...faceProps(m.face)} state={m.state} size={44} label={m.name} />
              <b>{m.name}</b>
              <span>{m.job}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
