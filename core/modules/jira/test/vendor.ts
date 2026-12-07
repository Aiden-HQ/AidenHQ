// A synthetic Jira and Confluence site, hand-built from the documented tool shapes and the legacy module's own test fixtures.
// `answer` is what the connection's read tools return; `changed` and `later` change the site between passes. Queries are relative
// to `now` (the caller's clock), as the JQL and CQL are.
export const T0 = new Date("2026-12-06T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
type Obj = Record<string, unknown>;
type Person = { accountId: string; displayName: string; emailAddress?: string };
type Issue = { key: string; fields: { updated: string; project: { key: string }; customFields: Record<string, unknown> } & Obj };
type Page = { id: string; version: { when: string } & Obj } & Obj;
const at = (ms: number) => new Date(T0.getTime() + ms).toISOString().replace("Z", "+0000");

const user = (id: string, name: string, email?: string): Person => ({ accountId: id, displayName: name, ...(email ? { emailAddress: email } : {}) });
const issue = (key: string, updated: number, o: { status?: string; assignee?: Person; sprint?: boolean; points?: number; desc?: string } = {}): Issue => ({
  key,
  fields: {
    summary: `Summary of ${key}`, status: { name: o.status ?? "In Progress", statusCategory: { name: o.status === "Done" ? "Done" : "In Progress" } }, project: { key: key.split("-")[0] ?? key }, updated: at(updated),
    created: at(updated - 5 * DAY), assignee: o.assignee ?? user("a1", "Ann", "ann@x"), reporter: user("a2", "Bo"), priority: { name: "High" }, issuetype: { name: "Story" }, labels: ["b", "a"],
    description: o.desc ? { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: o.desc }] }] } : null,
    customFields: {
      ...(o.sprint ? { Sprint: { id: "customfield_10020", value: [{ id: 7, boardId: 3, name: "Sprint 7", state: "active" }] } } : {}),
      ...(o.points !== undefined ? { "Story point estimate": { id: "customfield_10016", value: o.points } } : {}),
    },
  },
});

export function jiraVendor(now: () => Date, pageSize = 2) {
  let issues: Issue[] = [
    issue("PRJ-1", -DAY, { sprint: true, points: 3, desc: "Details" }),
    issue("PRJ-2", -10 * DAY),
    issue("PRJ-3", -20 * DAY),
    issue("QUIET-1", -200 * DAY),
    issue("QUIET-2", -400 * DAY),
  ];
  let pages: Page[] = [
    { id: "100", title: "Plan", space: { key: "ENG" }, version: { number: 3, when: at(-2 * DAY), by: user("a1", "Ann") }, history: { createdBy: user("a1", "Ann"), createdDate: at(-30 * DAY) }, excerpt: "<b>Plan</b> for Q1", _links: { webui: "/spaces/ENG/pages/100" } },
    { id: "101", title: "Old", space: { key: "ENG" }, version: { number: 1, when: at(-60 * DAY), by: user("a2", "Bo") }, history: { createdBy: user("a2", "Bo"), createdDate: at(-90 * DAY) }, _links: { webui: "/spaces/ENG/pages/101" } },
  ];
  const changelog: Record<string, Obj[]> = {
    "PRJ-1": [
      { created: at(-4 * DAY), author: user("a2", "Bo"), items: [{ field: "status", fieldId: "status", from: "1", fromString: "To Do", to: "3", toString: "In Progress" }, { field: "summary", fieldId: "summary", fromString: "a", toString: "b" }] },
      { created: at(-2 * DAY), author: user("a1", "Ann"), items: [{ field: "Sprint", fieldId: "customfield_10020", from: "6", fromString: "Sprint 6", to: "7", toString: "Sprint 7" }] },
    ],
  };
  const page = <T>(list: T[], token: unknown) => {
    const from = Number(token ?? 0);
    const got = list.slice(from, from + pageSize);
    return { got, last: from + got.length >= list.length, next: String(from + got.length) };
  };
  const minutesOf = (text: string, re: RegExp) => Number(re.exec(text)?.[1]);
  return {
    // Tools called without the site's cloudId (Atlassian's tools all take it).
    cloudless: new Array<string>(),
    answer(tool: string, args: Obj): unknown {
      const t = now().getTime();
      if (tool !== "getAccessibleAtlassianResources" && args.cloudId !== "cloud-1") this.cloudless.push(tool);
      switch (tool) {
        case "searchJiraIssuesUsingJql": {
          const jql = String(args.jql);
          let list: Issue[];
          if (args.view === "evidence") list = issues.filter((i) => (jql.includes("sprint is not EMPTY") ? i.fields.customFields.Sprint : jql.includes('"Story Points"') ? false : i.fields.customFields["Story point estimate"]));
          else if (jql.startsWith("key in")) list = issues.filter((i) => jql.includes(`"${i.key}"`));
          else {
            const minutes = minutesOf(jql, /updated >= -(\d+)m/);
            const days = minutesOf(jql, /updated >= -(\d+)d/) * 24 * 60;
            const since = t - (Number.isFinite(minutes) ? minutes : days) * MIN;
            const project = /project = "([A-Z]+)"/.exec(jql)?.[1];
            list = issues.filter((i) => Date.parse(String(i.fields.updated).replace("+0000", "Z")) >= since && (!project || i.fields.project.key === project));
          }
          const p = page(list, args.nextPageToken);
          return { issues: p.got, isLast: p.last, ...(p.last ? {} : { nextPageToken: p.next }) };
        }
        case "getAccessibleAtlassianResources":
          return [{ id: "other-cloud", url: "https://other.atlassian.net" }, { id: "cloud-1", url: "https://acme.atlassian.net", name: "Acme" }];
        case "getJiraUser":
          return { data: args.accountId === "a2" ? { accountId: "a2", emailAddress: "bo@x" } : { accountId: String(args.accountId) } };
        case "listJiraBoards":
          return { boards: [{ id: 3, name: "Team board", type: "scrum", location: { projectKey: "PRJ" } }, { id: 4, name: "Flow", type: "kanban" }], isLast: true };
        case "getJiraBoardConfig":
          return { filter: { id: "10", query: `project = ${args.boardId === 3 ? "PRJ" : "FLOW"}` }, projects: { projects: [{ key: args.boardId === 3 ? "PRJ" : "FLOW" }] } };
        case "listJiraBoardSprints":
          return { values: [{ id: 7, name: "Sprint 7", state: "active", startDate: at(-3 * DAY), endDate: at(4 * DAY), originBoardId: 3, goal: "Ship" }], isLast: true };
        case "listJiraIssueChangelogs": {
          const entries = changelog[String(args.issueIdOrKey)] ?? [];
          const from = Number(args.startAt ?? 0);
          const got = entries.slice(from, from + 1);
          return { values: got, isLast: from + got.length >= entries.length };
        }
        case "searchConfluence": {
          const since = t - minutesOf(String(args.cql), /now\("-(\d+)m"\)/) * MIN;
          const list = pages.filter((p) => Date.parse(String(p.version.when).replace("+0000", "Z")) >= since);
          const p = page(list, args.cursor);
          return { data: { results: p.got, ...(p.last ? {} : { nextCursor: p.next }) } };
        }
        default:
          throw new Error(`unexpected ${tool}`);
      }
    },
    // After the first pass: PRJ-1 moves to Done, PRJ-4 is new and Confluence page 100 is edited.
    changed() {
      issues = [issue("PRJ-1", 30 * MIN, { sprint: true, points: 3, status: "Done", desc: "Details" }), issue("PRJ-4", 40 * MIN, { assignee: user("a3", "Cy") }), ...issues.filter((i) => i.key !== "PRJ-1")];
      changelog["PRJ-1"] = [...(changelog["PRJ-1"] ?? []), { created: at(30 * MIN), author: user("a1", "Ann"), items: [{ field: "status", fieldId: "status", fromString: "In Progress", toString: "Done" }] }];
      pages = [{ id: "100", ...pages[0], version: { number: 4, when: at(45 * MIN), by: user("a2", "Bo") } }, ...pages.slice(1)];
    },
    // `n` issues of one project, all updated within the last ten days.
    fill(n: number) {
      issues = Array.from({ length: n }, (_, k) => issue(`BULK-${k + 1}`, -(k % 10) * DAY - MIN));
    },
    // Jira no longer returns the first `n` issues.
    drop(n: number) {
      issues = issues.slice(n);
    },
    // An issue is edited `ms` after the start.
    touch(key: string, ms: number) {
      issues = issues.map((i) => (i.key === key ? { ...i, fields: { ...i.fields, updated: at(ms) } } : i));
    },
    // A week later: Jira dropped PRJ-3.
    later() {
      issues = issues.filter((i) => i.key !== "PRJ-3");
    },
  };
}
