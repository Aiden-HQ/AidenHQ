import { z } from "zod";
import { AgentId, isMap, type TaskId, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { agentTextProblem } from "../text/index.ts";

// Agent teams (the `teams` setting): a team is one address, its template agent (`<module>.<agent>`), over named members,
// each a real agent copied from the template (modhost `syncTeams`). Work given to the address goes to one member, picked
// here when the task is created or assigned. With no team naming it, the template is an ordinary agent.

/** Score weights (teams.<t>.routing.weights): repo match, continuity and load. */
type Weights = { repo: number; continuity: number; load: number };
const DEFAULT_WEIGHTS: Weights = { repo: 3, continuity: 1, load: 1 };
/** Continuity: a member that worked on the task's parent, or finished a task naming one of its repos, within this window. */
const CONTINUITY_DAYS = 7;
const KEY = /^[a-z][a-z0-9-]{0,39}$/;

// The `teams` setting's one schema: the setting's check reports its issues as `<path>: <message>`, and the router reads what
// it parsed. A null field reads as one left out, as legacy read it.
/** `s` with one message for whatever is wrong at its node. */
const rule = <T extends z.ZodType>(s: T, error: string) => z.custom<z.output<T>>((v) => s.safeParse(v).success, { error });
const agentText = (f: "title" | "description") => z.custom<string>((v) => agentTextProblem(f, v) === null, { error: (i) => agentTextProblem(f, i.input) ?? undefined }).nullish();
const map = (fields: string, known = "") => ({
  error: (i: z.core.$ZodRawIssue) => (i.code === "unrecognized_keys" ? `unknown field ${i.keys.join(", ")}${known}` : i.code === "invalid_type" ? `a map of ${fields}` : undefined),
});
const MEMBER = {
  name: rule(z.string().regex(/^\p{L}[\p{L} .'-]{0,29}$/u), "a short name (letters, spaces, . ' -; at most 30)"),
  repos: rule(z.array(z.string().regex(/^([\w.-]+|\*)\/([\w.-]+|\*)$/)).max(20), "a list of at most 20 owner/name patterns (either part may be *)").nullish(),
  model: rule(z.string().refine((m) => m.replace(/^openrouter\//, "").trim()), "a model id").nullish(),
  reasoning_effort: rule(z.string().regex(/^[a-z]{1,20}$/), "an effort level").nullish(),
  max_parallel: rule(z.int().min(1).max(10), "1 to 10").nullish(),
  handbook: rule(z.string().max(300).refine((h) => h.trim() && !/[\r\n]/.test(h)), "one line, at most 300 characters").nullish(),
  title: agentText("title"),
  description: agentText("description"),
};
const Member = z.strictObject(MEMBER, map(Object.keys(MEMBER).join(", ")));
// A team's defaults name no one; a null name reads as left out, as any null field does.
const Defaults = z.preprocess((v) => (isMap(v) && v.name === null ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "name")) : v), Member.omit({ name: true }));
const weight = (min: number) => z.number().min(min).max(10).optional();
const TEAM = {
  template: rule(z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/), "<module>.<agent>"),
  members: z.record(z.string(), Member, { error: "at least one member" }).refine((m) => Object.keys(m).length, "at least one member"),
  defaults: Defaults.nullish(),
  routing: rule(z.strictObject({ weights: z.strictObject({ repo: weight(0), continuity: weight(0), load: weight(1) }) }), "{ weights: { repo, continuity, load } } (each 0 to 10; load at least 1)").nullish(),
};
const Team = z.strictObject(TEAM, map(Object.keys(TEAM).join(", "), ` (known: ${Object.keys(TEAM).join(", ")})`));
type Team = z.infer<typeof Team>;
/** A member as its template copy reads it: the team's defaults under its own fields. */
export type TeamMember = Partial<z.infer<typeof Member>>;

/** Every problem of a whole `teams` value: each team's (a member's key with its member's), then member keys used twice. */
export function teamsProblems(v: unknown): string[] {
  if (!isMap(v)) return ["teams: a map of team names"];
  const out = Object.entries(v).flatMap(([name, t]) => {
    const at = `teams.${name}`;
    if (!KEY.test(name)) return [`${at}: a team's name is lowercase letters, digits and -`];
    const keys = isMap(t) && isMap(t.members) ? Object.keys(t.members).filter((k) => !KEY.test(k)) : [];
    const parsed = Team.safeParse(t);
    return [
      ...keys.map((k) => `${at}.members.${k}: a member's key is lowercase letters, digits and - (it is permanent)`),
      ...(parsed.error?.issues.map((i) => `${[at, ...i.path].join(".")}: ${i.message}`) ?? []),
    ];
  });
  if (out.length) return out;
  const seen = new Set<string>();
  for (const [name, t] of Object.entries(v))
    for (const k of Object.keys(Team.parse(t).members)) {
      if (seen.has(k)) out.push(`teams.${name}.members.${k}: another team already has a member ${k}`);
      seen.add(k);
    }
  return out;
}

/** The install's teams, as saved (the setting's check refused anything malformed). */
export async function readTeams(tx: Tx, ws: WorkspaceId): Promise<Record<string, Team>> {
  const { rows } = await tx.query("select value from core.settings where workspace_id = $1 and key = 'teams'", [ws]);
  const parsed = z.record(z.string(), Team).safeParse(rows[0]?.value ?? {});
  return parsed.success ? parsed.data : {};
}

const repoMatches = (pattern: string, repo: string) => {
  const [po, pn] = pattern.toLowerCase().split("/");
  const [ro, rn] = repo.split("/");
  return (po === "*" || po === ro) && (pn === "*" || pn === rn);
};

type Candidate = { id: AgentId; key: string; repos: string[]; maxParallel: number; open: number; continuity: boolean };
export type Scored = { key: string; id: AgentId; score: number; repo: number; continuity: number; load: number };
type Excluded = { key: string; why: string };

/**
 * The member a team task goes to. Score = w.repo × repo match (0 or 1) + w.continuity × continuity (0 or 1) −
 * w.load × open tasks / max_parallel. Ties go to the least load, then the member key.
 */
function pickMember(repos: string[], candidates: Candidate[], w: Weights): Scored[] {
  const scored = candidates.map((c) => {
    const repo = repos.some((r) => c.repos.some((p) => repoMatches(p, r))) ? 1 : 0;
    const continuity = c.continuity ? 1 : 0;
    const load = c.open / Math.max(1, c.maxParallel);
    return { key: c.key, id: c.id, score: w.repo * repo + w.continuity * continuity - w.load * load, repo, continuity, load };
  });
  return scored.sort((a, b) => b.score - a.score || a.load - b.load || a.key.localeCompare(b.key));
}

const n = (x: number) => String(Math.round(x * 100) / 100);
/** The record on a routed task (legacy's fixed format): who it went to, or that no member could take it; `from`: the busy member a never-started task left. */
function decisionText(team: string, repos: string[], w: Weights, scored: Scored[], excluded: Excluded[], from?: string, chosen?: Scored): string {
  const pick = chosen ?? scored[0];
  return [
    !pick ? `**Blocked:** no member of team ${team} can take this task.` : from ? `**Re-routed to ${pick.key}** (team ${team}): it never started and ${from} is busy.` : `**Routed to ${pick.key}** (team ${team}).`,
    "",
    `- repos: ${repos.join(", ") || "none named"}`,
    `- weights: repo ${n(w.repo)}, continuity ${n(w.continuity)}, load ${n(w.load)}`,
    ...scored.map((s) => `- candidate ${s.key}: score ${n(s.score)} = repo ${s.repo} × ${n(w.repo)} + continuity ${s.continuity} × ${n(w.continuity)} − load ${n(s.load)} × ${n(w.load)}`),
    ...excluded.map((e) => `- excluded ${e.key}: ${e.why}`),
    `- pick: ${pick?.key ?? "none"}`,
  ].join("\n");
}

// Repos a project lists, named in the task's text as owner/name.
async function namedRepos(tx: Tx, ws: WorkspaceId, text: string): Promise<string[]> {
  // owner/name as a bare slug or in a code host's link (https://github.com/owner/name/...).
  const slugs = [...text.matchAll(/(?<![\w./-])([\w.-]+\/[\w.-]+)(?![\w/-])/g)].map((m) => m[1] ?? "");
  const links = [...text.matchAll(/https?:\/\/[\w.-]+\/([\w.-]+\/[\w.-]+)/g)].map((m) => m[1] ?? "");
  const said = new Set([...slugs, ...links].map((r) => r.toLowerCase().replace(/\.(git)?$/, "")));
  if (!said.size) return [];
  const { rows } = await tx.query("select distinct lower(r) as r from core.projects p, unnest(p.repos) r where p.workspace_id = $1", [ws]);
  return rows.map((r) => String(r.r)).filter((r) => said.has(r)).sort();
}

export type Ranked = { team: string; repos: string[]; weights: Weights; scored: Scored[]; excluded: Excluded[] };

/**
 * The team `agent` is the address of, with its members scored for a task (`t.task`: the task being placed, counted as nobody's
 * load), or undefined when `agent` is no team's address. A member that is disabled cannot take work (legacy: paused). Takes
 * the task-number lock first, the order createTask takes it in, so routing work for two teams never deadlocks.
 */
export async function rank(tx: Tx, ws: WorkspaceId, agent: AgentId, t: { title: string; body: string; parent: TaskId | null; task?: TaskId }): Promise<Ranked | undefined> {
  const teams = await readTeams(tx, ws);
  if (!Object.keys(teams).length) return undefined;
  const a = z.object({ key: z.string(), module: z.string().nullable() }).optional().parse((await tx.query("select key, module from core.agents where workspace_id = $1 and id = $2 and template is null", [ws, agent])).rows[0]);
  const found = a && Object.entries(teams).find(([, x]) => x.template === `${a.module}.${a.key}`);
  if (!a || !found) return undefined;
  const [name, team] = found;
  await tx.query("select pg_advisory_xact_lock(hashtext('core.tasks.number:' || $1))", [ws]);
  await tx.query("select pg_advisory_xact_lock(hashtext('core.team:' || $1 || ':' || $2))", [ws, name]);
  const repos = await namedRepos(tx, ws, `${t.title}\n${t.body}`);
  const { rows } = await tx.query(
    `select m.id, m.key, m.max_parallel, m.enabled,
       (select count(*)::int from core.tasks x where x.workspace_id = m.workspace_id and x.assignee_agent_id = m.id and x.status in ('open', 'waiting_owner') and x.id is distinct from $5) as open,
       ($4::uuid is not null and exists (select 1 from core.tasks x where x.workspace_id = m.workspace_id and x.assignee_agent_id = m.id and (x.id = $4 or x.parent_id = $4)
          and x.id is distinct from $5 and x.updated_at > now() - make_interval(days => $7)))
       or (cardinality($6::text[]) > 0 and exists (select 1 from core.tasks x where x.workspace_id = m.workspace_id and x.assignee_agent_id = m.id and x.status = 'done'
          and x.updated_at > now() - make_interval(days => $7) and lower(x.title || ' ' || x.body) like any (select '%' || r || '%' from unnest($6::text[]) r))) as continuity
     from core.agents m where m.workspace_id = $1 and m.template = $2 and m.module = $3 order by m.key`,
    [ws, a.key, a.module, t.parent, t.task ?? null, repos, CONTINUITY_DAYS],
  );
  const members = rows.filter((r) => Object.hasOwn(team.members, String(r.key))).map((r) => ({ enabled: r.enabled === true, c: z.object({ id: AgentId, key: z.string(), max_parallel: z.coerce.number(), open: z.coerce.number(), continuity: z.boolean() }).parse(r) }));
  const candidates = members.filter((m) => m.enabled).map(({ c }) => ({ id: c.id, key: c.key, repos: [...(team.members[c.key]?.repos ?? team.defaults?.repos ?? [])], maxParallel: c.max_parallel, open: c.open, continuity: c.continuity }));
  const set = team.routing?.weights;
  const weights: Weights = { repo: set?.repo ?? DEFAULT_WEIGHTS.repo, continuity: set?.continuity ?? DEFAULT_WEIGHTS.continuity, load: set?.load ?? DEFAULT_WEIGHTS.load };
  return { team: name, repos, weights, scored: pickMember(repos, candidates, weights), excluded: members.filter((m) => !m.enabled).map((m) => ({ key: m.c.key, why: "disabled" })) };
}

/** The record a ranking makes (`from`: the busy member a never-started task leaves). */
export const recordOf = (r: Ranked, from?: string, pick?: Scored) => decisionText(r.team, r.repos, r.weights, r.scored, r.excluded, from, pick);

/**
 * Where work given to `agent` goes: a member of the team `agent` is the address of, else `agent` itself. Called where a
 * task is created or assigned to an agent; serialized per team, so two tasks routed at once each see the other's load.
 * `decision` is the record for the task (a notice); none when `agent` is no team's address. `blocked`: no member can take
 * it, so it stays on the address, parked and told to whoever asked (legacy never ran the team record).
 */
export async function routeTo(tx: Tx, ws: WorkspaceId, agent: AgentId, t: { title: string; body: string; parent: TaskId | null; task?: TaskId }): Promise<{ agent: AgentId; decision?: string; blocked?: true; placed?: true }> {
  const ranked = await rank(tx, ws, agent, t);
  if (!ranked) return { agent };
  const pick = ranked.scored[0];
  return pick ? { agent: pick.id, decision: recordOf(ranked), placed: true } : { agent, decision: recordOf(ranked), blocked: true };
}
