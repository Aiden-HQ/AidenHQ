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

export function linearVendor(pageSize = 2, o: { tools?: "snake" | "pascal"; nestedPage?: boolean; me?: "GetUser" | "GetCurrentUser" } = {}) {
  const pascal = o.tools === "pascal";
  const names: Record<string, string> = pascal
    ? { get_user: o.me ?? "GetUser", list_users: "ListUsers", list_teams: "ListTeams", list_cycles: "ListCycles", list_projects: "ListProjects", list_issues: "ListIssues", list_comments: "ListComments" }
    : { get_user: "get_user", list_users: "list_users", list_teams: "list_teams", list_cycles: "list_cycles", list_projects: "list_projects", list_issues: "list_issues", list_comments: "list_comments" };
  let issues: Obj[] = [
    issue("eng-1", { assignee: ME.id, updated: at(-DAY) }),
    issue("eng-9", { updated: at(-10 * DAY) }),
    issue("eng-8", { updated: at(-60 * DAY) }),
  ];
  let comments: Obj[] = [];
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
      const name = Object.entries(names).find(([, n]) => n === tool)?.[0];
      if (!name) throw new Error(`tool ${tool} is gone upstream, and must say again that it only reads`);
      switch (name) {
        case "get_user":
          return ME;
        case "list_users":
          return paged("users", [ME, { id: "u2", name: "Pat Doe", email: "pat@example.com", displayName: "pat" }], args.cursor);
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
