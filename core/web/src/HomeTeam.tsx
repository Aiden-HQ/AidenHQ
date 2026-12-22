// Home's team. While setup is open: the whole roster, names and jobs, so day one shows who there is (those not added yet open
// their card on Add). After it: one line of faces and what they are doing. Every face opens that teammate.
import { NEEDS_YOU, WORK_STATE } from "../../sdk/src/state-names";
import type { TeammateRow } from "./kernel-agents";
import type { Home } from "./kernel-home";
import { useQuery } from "./cache";
import { QUERIES, teammatesQuery } from "./queries";
import { Face, faceProps, type FaceState } from "./ui";

type Mate = Home["team"][number];

/** `asking`: the agents with a row in Needs you. A parked run alone (a provider limit, another task) asks nothing of the owner. */
const faceState = (s: Mate["state"], asks: boolean): FaceState => (asks || s === "failing" ? "needs" : s === "working" || s === "queued" ? "working" : "idle");
const STATE_WORD: Record<Mate["state"], string> = { working: WORK_STATE.working, queued: WORK_STATE.queued, waiting: WORK_STATE.waiting, idle: WORK_STATE.ready, failing: WORK_STATE.failed, paused: WORK_STATE.paused };

const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** A teammate's face as Team draws it: with its own kit, wherever a row names it only by key. */
export function MateFace({ agent, size, state = "idle" }: { agent: { key: string; name: string }; size: number; state?: FaceState }) {
  const mate = useQuery(QUERIES.roster).data?.roster.find((a) => a.key === agent.key)?.teammate;
  return <Face seed={agent.key} {...faceProps(mate?.face)} state={state} size={size} label={agent.name} />;
}

/** "Rhea is working. Tess and Max need you." Never "ready" for one that can't work yet. */
function teamLine(team: Mate[], asking: ReadonlySet<string>, unset: ReadonlySet<string>): string {
  const of = (...states: Mate["state"][]) => team.filter((t) => states.includes(t.state) && !asking.has(t.agent.key) && !unset.has(t.agent.key)).map((t) => t.agent.name);
  const say = (names: string[], one: string, many: string) => (names.length ? `${listed(names)} ${names.length === 1 ? one : many}.` : "");
  const parts = [say(of("working", "queued"), "is working", "are working"), say(team.filter((t) => asking.has(t.agent.key)).map((t) => t.agent.name), "needs you", "need you"), say(of("waiting"), "is waiting", "are waiting"), say(of("failing"), "has failed work", "have failed work"), say(of("paused"), "is paused", "are paused")].filter(Boolean);
  const left = team.filter((t) => unset.has(t.agent.key) && !asking.has(t.agent.key)).length;
  if (left) return [...parts, `${of("idle").length} ready, ${left} to set up.`].join(" ");
  return parts.join(" ") || "Everyone is ready.";
}

const SeeTeam = () => <a className="home-team-all" href="#/agents">See your team</a>;

export function TeamLine({ team, asking, noModel, pending }: { team: Mate[]; asking: ReadonlySet<string>; noModel?: boolean; /** Painted from the last visit: faces only, no claim about who is ready. */ pending?: boolean }) {
  const mates = useQuery(teammatesQuery).data;
  const rows = mates?.rows ?? [];
  // Who is still to set up comes with the teammates read: until then nobody is called ready.
  const unknown = pending || (!noModel && !mates);
  const unset: ReadonlySet<string> = new Set(noModel ? team.map((t) => t.agent.key) : rows.filter((r) => r.onTeam && r.connections.length > 0).map((r) => r.key));
  const word = (t: Mate) => (asking.has(t.agent.key) ? NEEDS_YOU : unset.has(t.agent.key) ? WORK_STATE.notSetUp : unknown ? "" : STATE_WORD[t.state]);
  const named = (t: Mate) => `${t.agent.name}, ${t.job}${word(t) ? `: ${word(t)}` : ""}`;
  if (!team.length) return null;
  return (
    <section className="home-team line enter" aria-label="Your team">
      <h2 className="home-h2">Your team</h2>
      <ul className="home-faces">
        {team.map((t) => (
          <li key={t.agent.key}>
            <a className="home-face" href={`#/agents/t/${t.agent.key}`} title={named(t)} aria-label={named(t)}>
              <Face seed={t.agent.key} {...faceProps(t.face)} state={faceState(t.state, asking.has(t.agent.key))} size={36} label={t.agent.name} />
            </a>
          </li>
        ))}
      </ul>
      {!unknown && <p>{noModel ? "Nobody is ready until a model is connected." : teamLine(team, asking, unset)}</p>}
      <SeeTeam />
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
