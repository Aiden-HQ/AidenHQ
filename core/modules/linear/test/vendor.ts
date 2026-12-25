// A synthetic Linear workspace, hand-built from the documented tool shapes.
// `answer` is what the connection's read tools return (a JSON object); the scenario's steps change the workspace between passes.
export const T0 = new Date("2026-12-06T12:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

export const ME = { id: "u-me", name: "Sam Lee", email: "sam@example.com", displayName: "sam" };
type Obj = Record<string, unknown>;
const issue = (id: string, o: { assignee?: string; creator?: string; updated: string; created?: string; title?: string }) => ({
  id: id.toUpperCase(), uuid: id, title: o.title ?? `T ${id}`, status: "Todo", assignee: o.assignee === ME.id ? ME.name : "Pat Doe", assigneeId: o.assignee ?? "u2",
  createdById: o.creator ?? "u2", team: "ENG", createdAt: o.created ?? at(-20 * DAY), updatedAt: o.updated, url: `https://linear.app/i/${id}`,
});

export function linearVendor(pageSize = 2, o: { tools?: "snake" | "pascal" | "entity"; nestedPage?: boolean; me?: "GetUser" | "GetCurrentUser"; refs?: boolean } = {}) {
  const pascal = o.tools === "pascal";
  const entity = o.tools === "entity";
  const names: Record<string, string> = pascal
    ? { get_user: o.me ?? "GetUser", list_users: "ListUsers", list_teams: "ListTeams", list_cycles: "ListCycles", list_projects: "ListProjects", list_issues: "ListIssues", list_comments: "ListComments" }
    : { get_user: "get_user", list_users: "list_users", list_teams: "list_teams", list_cycles: "list_cycles", list_projects: "list_projects", list_issues: "list_issues", list_comments: "list_comments" };
  let issues: Obj[] = [
    issue("eng-1", { assignee: ME.id, updated: at(-DAY) }),
    issue("eng-9", { updated: at(-10 * DAY) }),
    issue("eng-8", { updated: at(-60 * DAY) }),
  ];
  let comments: Obj[] = [];
  const users = [ME, { id: "u2", name: "Pat Doe", email: "pat@example.com", displayName: "pat" }];
  const team = { id: "t1", key: "ENG", name: "Engineering", type: "Team" };
  const project = { id: "p1", type: "Project", name: "Launch", state: "started", lead: { name: "Pat Doe" }, targetDate: "2026-12-31", url: "https://linear.app/p/p1", updatedAt: at(-2 * DAY) };
  const cycle = { id: "cy1", type: "Cycle", number: 3, name: "Cycle 3", startsAt: at(-7 * DAY), endsAt: at(7 * DAY), team: { id: "t1", key: "ENG" } };
  const issueEntity = (i: Obj): Obj => ({
    id: i.uuid, uuid: i.uuid, identifier: i.id, type: "Issue", entityName: "Issue", title: i.title, description: i.description ?? null,
    status: i.status, priority: i.priority ?? null, assignee: i.assignee, assigneeId: i.assigneeId, createdBy: i.createdById, createdById: i.createdById,
    team: { id: "t1", key: i.team, name: "Engineering" }, project: i.project ?? null, labels: i.labels ?? [], createdAt: i.createdAt, updatedAt: i.updatedAt, url: i.url,
  });
  const commentEntity = (c: Obj): Obj => ({
    id: c.id, type: "Comment", entityName: "Comment", body: c.body, createdAt: c.createdAt, url: c.url ?? null,
    user: { id: c.userId, name: null, displayName: null }, ...(c.issueId === undefined ? {} : { issueId: c.issueId }),
  });
  const paged = (key: string, list: Obj[], cursor: unknown) => {
    const from = Number(cursor ?? 0);
    const got = list.slice(from, from + pageSize);
    if (o.nestedPage) {
      const more = from + got.length < list.length;
      return { page: { [key]: got, hasMore: more, pageInfo: { hasNextPage: more, ...(more ? { endCursor: String(from + got.length) } : {}) } } };
    }
    return from + got.length < list.length ? { [key]: got, hasNextPage: true, endCursor: String(from + got.length) } : { [key]: got };
  };
  return {
    answer(tool: string, args: Obj): unknown {
      if (entity) {
        if (tool === "RetrieveEntities") {
          const wanted = Array.isArray(args.entities) ? args.entities : [];
          const out: Obj[] = [];
          for (const raw of wanted) {
            const r = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.fromEntries(Object.entries(raw)) : {};
            const type = String(r.type ?? "");
            const id = String(r.id ?? "");
            if (type === "Issue") {
              const found = issues.find((i) => i.uuid === id || i.id === id || i.identifier === id);
              if (!found) continue;
              const got = issueEntity(found);
              const select = typeof args.selectByType === "object" && args.selectByType !== null ? Object.fromEntries(Object.entries(args.selectByType)) : {};
              const issueSelect = typeof select.Issue === "object" && select.Issue !== null ? Object.fromEntries(Object.entries(select.Issue)) : {};
              if (Object.hasOwn(issueSelect, "comments")) got.comments = { nodes: comments.map(commentEntity) };
              out.push(got);
            } else if (type === "User") {
              const found = id === "me" ? ME : users.find((u) => u.id === id);
              if (found) out.push({ ...found, type: "User", entityName: "User" });
            } else if (type === "Team" && (id === "t1" || id === "ENG")) out.push(team);
            else if (type === "Cycle" && id === "cy1") out.push(cycle);
            else if (type === "Project" && id === "p1") out.push(project);
            else if (type === "Comment") {
              const found = comments.find((c) => c.id === id);
              if (found) out.push(commentEntity(found));
            }
          }
          return { entities: out };
        }
        if (tool === "SearchEntities") {
          const type = String(args.type ?? "");
          const full =
            type === "User" ? users.map((u) => ({ ...u, type: "User", entityName: "User" }))
            : type === "Team" ? [team]
            : type === "Cycle" ? [cycle]
            : type === "Project" ? [project]
            : type === "Issue" ? issues.map(issueEntity)
            : type === "Comment" ? comments.map(commentEntity)
            : [];
          const list = o.refs ? full.map((x) => ({ id: x.id, type })) : full;
          const from = Number(typeof args.cursor === "string" ? args.cursor : 0);
          const got = list.slice(from, from + pageSize);
          return from + got.length < list.length ? { entities: got, hasNextPage: true, endCursor: String(from + got.length) } : { entities: got };
        }
        throw new Error(`tool ${tool} is gone upstream, and must say again that it only reads`);
      }
      const name = Object.entries(names).find(([, n]) => n === tool)?.[0];
      if (!name) throw new Error(`tool ${tool} is gone upstream, and must say again that it only reads`);
      switch (name) {
        case "get_user":
          return ME;
        case "list_users":
          return paged("users", users, args.cursor);
        case "list_teams":
          return { teams: [{ id: "t1", key: "ENG" }] };
        case "list_cycles":
          return { cycles: [{ id: "cy1", number: 3, name: "Cycle 3", startsAt: at(-7 * DAY), endsAt: at(7 * DAY) }] };
        case "list_projects":
          return { projects: [{ id: "p1", name: "Launch", state: "started", lead: { name: "Pat Doe" }, targetDate: "2026-12-31", url: "https://linear.app/p/p1", updatedAt: at(-2 * DAY) }] };
        case "list_issues": {
          const window = typeof args.updatedAt === "string" ? Date.parse(args.updatedAt) : 0;
          const mine = args.assignee === "me";
          return paged("issues", issues.filter((i) => Date.parse(String(i.updatedAt)) >= window && (!mine || i.assigneeId === ME.id)), args.cursor);
        }
        case "list_comments":
          return paged("comments", comments, args.cursor);
        default:
          throw new Error(`unexpected ${tool}`);
      }
    },
    // After the first pass: eng-1 is edited, eng-2 is newly assigned to the owner, eng-3 is old and first seen now; one new comment and one old one.
    changed() {
      issues = [
        issue("eng-1", { assignee: ME.id, updated: at(30 * MIN) }),
        issue("eng-2", { assignee: ME.id, updated: at(31 * MIN), created: at(10 * MIN) }),
        issue("eng-3", { assignee: ME.id, updated: at(32 * MIN) }),
        ...issues.filter((i) => ["eng-9", "eng-8"].includes(String(i.uuid))),
      ];
      comments = [
        { id: "c1", body: "ping @sam", userId: "u2", createdAt: at(20 * MIN) },
        { id: "c0", body: "old", userId: "u2", createdAt: at(-70 * DAY) },
      ];
    },
  };
}
