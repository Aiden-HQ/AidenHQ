// The Library and Scheduled pages' fixtures for the mock API (mock-api.ts calls libraryRoute first). Neutral sample data.
// GET /__mock?library=stage:review|applying|active|failed (every entry shows that install state), library=install:ok|conflict|fail|slow
// (what POST /api/library/install answers), library=plan:slow|error|moved (the plan's read), library=empty. Without them an install
// walks In review (3 s), Applying (3 s), Active, and a 409 happens once when the plan's digest was marked moved.
const now = Date.now();
const ahead = (min: number) => new Date(now + min * 60_000).toISOString();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();

// Scheduled rows the owner paused or resumed (by routine id) and repeating tasks they stopped (by ref).
const pausedRoutines = new Map<string, boolean>();
const stoppedRepeats = new Set<string>();
const libraryMock = { stage: "", install: "ok", plan: "ok", empty: false, moved: false, installed: new Map<string, number>() };
export function libraryFlags(p: URLSearchParams) {
  // The mock's own ?empty=1 (every list empty) empties the Library and Scheduled too.
  if (p.has("empty")) libraryMock.empty = p.get("empty") === "1";
  for (const f of p.getAll("library")) {
    const [k, v = ""] = f.split(":");
    if (k === "stage") libraryMock.stage = v;
    else if (k === "install") libraryMock.install = v || "ok";
    else if (k === "plan") libraryMock.plan = v || "ok";
    else if (k === "empty") libraryMock.empty = v !== "0";
    else if (k === "reset") (libraryMock.stage = "", libraryMock.install = "ok", libraryMock.plan = "ok", libraryMock.empty = false, libraryMock.moved = false, libraryMock.installed.clear(), pausedRoutines.clear(), stoppedRepeats.clear());
  }
}

const need = (module: string, connected: boolean, optional = false) => ({ module, optional, connected });
const GH = need("github", true);
const GOOGLE = need("google", false);
const SLACK = need("slack", true);
// AidenHQ's own recipes have a bare id; the library's and any other marketplace's are name@marketplace.
const recipe = (name: string, group: string, description: string, sample: string, needs: ReturnType<typeof need>[], schedule: string, o: Record<string, unknown> = {}) => ({
  name, id: name, browse: false, description, marketplace: "aidenhq", tier: "official", installed: false, kind: "recipe", group, needs, sample, schedule, ...o,
});
const ROWS = () => [
  recipe("pr-digest", "code", "Every weekday morning, the pull requests waiting on you, failing, or stale.", "3 PRs need you today: payments#412 is failing CI, auth#88 waits on your review.", [GH], "every weekday at 8:30"),
  recipe("stale-pr-nudge", "code", "Your pull requests idle for over two days, with a suggested next step for each.", "2 of your PRs are idle: ledger#31 (4 days) needs a reviewer.", [GH], "every Monday and Thursday at 10:00"),
  recipe("standup-draft", "start-your-day", "A standup draft from yesterday's work in GitHub and your calendar.", "Yesterday: merged ledger#30. Today: review auth#88. Blocked: nothing.", [GH, need("google", false, true)], "every weekday at 9:00"),
  recipe("overdue-tasks", "start-your-day", "Your overdue tasks on the board, oldest first, with one nudge each.", "4 tasks are overdue. Oldest: Send the Q3 plan (9 days).", [], "every weekday at 9:00"),
  recipe("inbox-zero", "start-your-day", "Unread mail sorted into reply, delegate and archive suggestions.", "12 unread: 3 to reply to, 2 to delegate, 7 to archive.", [GOOGLE], "every weekday at 9:00 and 16:00", { installed: true }),
  recipe("meeting-prep", "meetings", "A one-page brief before each external meeting: attendees, open threads, what to decide.", "Acme at 3pm: 2 open threads, they asked about pricing last week.", [GOOGLE, need("slack", true, true)], "every weekday at 8:00"),
  recipe("follow-up-chaser", "follow-ups", "Drafts a nudge for every thread where someone owes you an answer. Drafts only; you send.", "3 drafts ready: Jonas (contract), Priya (design review), Lee (invoice).", [GOOGLE, SLACK], "every weekday at 11:00", { id: "follow-up-chaser@library", marketplace: "library", tier: "verified", author: "maria-ops" }),
  recipe("weekly-review", "week", "Friday: what shipped, what slipped and what to carry into next week.", "Shipped 6, slipped 2. Carry: the Q3 plan and the audit reply.", [], "every Friday at 16:00", { installed: true }),
  recipe("topic-watch", "week", "A short digest of news on topics you name.", "3 items on stablecoin regulation since Monday.", [], "every weekday at 7:30"),
  recipe("competitor-watch", "week", "Posts a competitor summary to a Slack channel for your team every Monday.", "Acme shipped a new pricing page; two blog posts on payouts.", [SLACK], "every Monday at 9:00", { id: "competitor-watch@library", tier: "community", author: "marta-k", marketplace: "library" }),
  recipe("crm-sync-pro", "follow-ups", "Copies new contacts from email into your CRM and emails them an intro as you.", "Added 5 contacts, sent 5 intros.", [GOOGLE, need("hubspot", false)], "every 30 minutes on weekdays", { id: "crm-sync-pro@acme", tier: "unlisted", author: "unknown-dev", marketplace: "acme" }),
  { name: "hiring", id: "hiring", browse: false, description: "Screens candidates and schedules interviews.", marketplace: "aidenhq", tier: "official", installed: false, kind: "module", author: "AidenHQ" },
  { name: "twin", id: "twin@acme", browse: true, description: "A one-page brief before any meeting you flag, from your calendar and docs.", marketplace: "acme", tier: "community", installed: false, kind: "module", author: "acme-labs" },
  { name: "design-studio", id: "design-studio", browse: false, description: "A designer and a UI reviewer for your apps.", marketplace: "aidenhq", tier: "official", installed: false, kind: "module", author: "AidenHQ", setupFlow: { title: "Connect GitHub" } },
];
/** The row's install state: every entry stuck at one stage (library=stage:…), or the walk an install made in this session. */
const installOf = (id: string): { state: string; identifier: string; error?: string } | undefined => {
  const at = libraryMock.installed.get(id);
  const state = libraryMock.stage || (at === undefined ? "" : Date.now() - at < 3_000 ? "review" : Date.now() - at < 6_000 ? "applying" : "active");
  return state ? { state, identifier: "WOR-950", ...(state === "failed" ? { error: "apply failed: the review blocked a grant the plan didn't list" } : {}) } : undefined;
};
export const libraryRows = () =>
  libraryMock.empty ? [] : ROWS().map((r) => {
    const install = r.installed && !libraryMock.stage ? undefined : installOf(r.id);
    return { ...r, ...(install ? { install } : {}), installed: r.installed || (install?.state === "active" && !libraryMock.stage) };
  });

const READ_GH = { text: "Reads your GitHub: pull requests, reviews and checks.", class: "notable" };
const MSG = { text: "Messages you in Telegram, in Aiden's name.", class: "plain" };
const SCHED = { text: "Runs on a schedule you can pause.", class: "plain" };
const PLANS: Record<string, { lines: { text: string; class: string }[]; settings?: { key: string; title: string; help?: string }[]; source?: string }> = {
  "pr-digest": { lines: [READ_GH, MSG, SCHED] },
  "stale-pr-nudge": { lines: [READ_GH, MSG, SCHED] },
  "standup-draft": { lines: [READ_GH, { text: "Reads your calendar when Google is connected.", class: "notable" }, MSG, SCHED] },
  "overdue-tasks": { lines: [{ text: "Reads your tasks on the board.", class: "plain" }, MSG, SCHED] },
  "meeting-prep": { lines: [{ text: "Reads your email, calendar and Drive.", class: "notable" }, MSG, SCHED] },
  "follow-up-chaser@library": { lines: [{ text: "Reads your email and Slack threads.", class: "notable" }, { text: "Drafts replies for you to send; it sends nothing.", class: "plain" }, MSG, SCHED], source: "https://github.com/maria-ops/follow-ups/tree/0123456789abcdef0123456789abcdef01234567" },
  "topic-watch": { lines: [{ text: "Searches the web for the topics you name.", class: "plain" }, MSG, SCHED], settings: [{ key: "topics", title: "Topics to watch", help: "Comma-separated, like stablecoin regulation, payment licences." }] },
  "competitor-watch@library": { lines: [{ text: "Posts messages to a Slack channel as you.", class: "serious" }, { text: "Reads public web pages.", class: "plain" }, MSG, SCHED], source: "https://github.com/marta-k/competitor-watch/tree/89abcdef0123456789abcdef0123456789abcdef" },
  "crm-sync-pro@acme": { lines: [{ text: "Sends email as you to people you haven't written to before.", class: "serious" }, { text: "Writes to HubSpot: creates and edits contacts.", class: "serious" }, { text: "Reads your email.", class: "notable" }, MSG, SCHED], source: "https://github.com/unknown-dev/crm-sync-pro/tree/fedcba9876543210fedcba9876543210fedcba98" },
  hiring: { lines: [{ text: "Adds 2 agents: Recruiter and Scheduler.", class: "notable" }, { text: "Needs a sign-in to your calendar.", class: "notable" }] },
  "twin@acme": { lines: [{ text: "Adds 1 agent that reads your calendar and Drive.", class: "notable" }, { text: "Sends email as you.", class: "serious" }], source: "https://github.com/acme-labs/twin/tree/0011223344556677889900112233445566778899" },
  "design-studio": { lines: [{ text: "Adds 2 agents: UI Designer and UI Reviewer.", class: "notable" }, { text: "Pushes code to your repositories after your approval.", class: "serious" }] },
};
const SCHEDULED = [
  { id: "r-inbox", kind: "recipe", title: "inbox-zero", ref: "inbox-zero", routine: "11111111-1111-1111-1111-111111111111", crons: ["0 9,16 * * 1-5"], timezone: "Asia/Dubai", nextRunAt: ahead(640), paused: false, last: { at: ago(300), ok: false, summary: "Couldn't read your mail: the Google sign-in expired.", fix: { label: "Reconnect Google", href: "#/setup/google?return=scheduled" } } },
  { id: "r-weekly", kind: "recipe", title: "weekly-review", ref: "weekly-review", routine: "22222222-2222-2222-2222-222222222222", crons: ["0 16 * * 5"], timezone: "Asia/Dubai", nextRunAt: ahead(3200), paused: false, last: { at: ago(9000), ok: true, summary: "Nothing needed your attention." } },
  { id: "w-812", kind: "repeat", title: "Summarise my GitHub PRs", ref: "WOR-812", routine: "33333333-3333-3333-3333-333333333333", words: "Mon–Fri at 8:00 AM", timezone: "Asia/Dubai", nextRunAt: ahead(620), paused: false, last: { at: ago(1000), ok: null, summary: "Ran" } },
  { id: "w-790", kind: "repeat", title: "Check the sbom job", ref: "WOR-790", routine: "44444444-4444-4444-4444-444444444444", words: "Every 2 hours", timezone: "Asia/Dubai", nextRunAt: null, paused: true, last: { at: ago(4000), ok: true, summary: "Sent you 2 failures to look at." } },
];

/** The Scheduled rows: the seeded ones, one per recipe installed in this session (once its install is active), with the owner's pauses applied. */
const scheduledRows = () => {
  if (libraryMock.empty) return [];
  const installedRows = [...libraryMock.installed.keys()].flatMap((id, i) => {
    const r = ROWS().find((x) => x.id === id && x.kind === "recipe");
    return r && installOf(id)?.state === "active" && !SCHEDULED.some((x) => x.ref === id)
      ? [{ id: `r-${id}`, kind: "recipe", title: r.name, ref: id, routine: `00000000-0000-4000-8000-${String(100 + i).padStart(12, "0")}`, words: r.schedule, timezone: "Asia/Dubai", nextRunAt: ahead(600), paused: false, last: null }]
      : [];
  });
  return [...SCHEDULED, ...installedRows]
    .filter((r) => !stoppedRepeats.has(r.ref))
    .map((r) => {
      const paused = pausedRoutines.get(r.routine) ?? r.paused;
      return { ...r, paused, nextRunAt: paused ? null : r.nextRunAt ?? ahead(120) };
    });
};

export function libraryRoute(method: string, url: URL, body: Record<string, unknown>): [number, unknown] | null {
  const p = url.pathname;
  if (method === "GET" && p === "/api/modules/browse") return [200, { modules: libraryRows() }];
  if (method === "GET" && p === "/api/scheduled") return [200, { scheduled: scheduledRows() }];
  if (method === "POST" && /^\/api\/routines\/[0-9a-f-]{36}\/run$/.test(p)) return [200, { ok: true }];
  const pause = /^\/api\/routines\/([0-9a-f-]{36})\/pause$/.exec(p);
  if (method === "POST" && pause) return (pausedRoutines.set(pause[1]!, body.paused === true), [200, { status: body.paused === true ? "paused" : "active" }]);
  // A repeating task's own endpoint: the Board posts pause, resume, stop, run_now and set here.
  const repeat = /^\/api\/issues\/([^/]+)\/recurring$/.exec(p);
  const row = repeat && SCHEDULED.find((x) => x.ref === decodeURIComponent(repeat[1]!) && x.kind === "repeat");
  if (method === "POST" && repeat && row) {
    const action = String(body.action);
    if (action === "stop") return (stoppedRepeats.add(row.ref), [200, { recurring: null }]);
    if (action === "pause" || action === "resume") pausedRoutines.set(row.routine, action === "pause");
    const paused = pausedRoutines.get(row.routine) ?? row.paused;
    return [200, { recurring: { summary: row.words ?? "", schedule: row.words ?? "", repos: [], paused, zone: null, nextRunAt: paused ? null : row.nextRunAt } }];
  }
  if (method === "GET" && p === "/api/library/plan") {
    const entry = url.searchParams.get("entry") ?? "";
    if (libraryMock.plan === "error") return [422, { error: "the kernel didn't answer the plan request" }];
    const plan = PLANS[entry];
    if (!plan) return [404, { error: `there is no library entry ${entry}` }];
    // The kernel asks for a required setting before it plans (needsSettings), then plans with the values sent.
    const sent = JSON.parse(url.searchParams.get("settings") ?? "{}") as Record<string, string>;
    const settingsNeeded = (plan.settings ?? []).map((x) => ({ help: "", required: true, type: "list" as const, ...x }));
    if (settingsNeeded.some((x) => !sent[x.key])) return [200, { entry, needsSettings: true, settingsNeeded }];
    const github = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/tree\/([0-9a-f]{40})$/.exec(plan.source ?? "");
    return [200, { entry, tuple: github ? { url: `https://github.com/${github[1]}.git`, path: "", sha: github[2] } : { url: "aidenhq", path: `modules/${entry}`, sha: "" }, digest: `digest-${entry}-${libraryMock.moved ? "2" : "1"}`, authority: { lines: plan.lines, agents: [], services: [], secrets: [], writes: [], routines: [{ key: entry, title: entry, agent: "assistant", schedule: "", tools: {} }] }, settingsNeeded }];
  }
  if (method === "POST" && p === "/api/library/install") {
    const entry = String(body.entry ?? "");
    if (libraryMock.install === "conflict" || (libraryMock.plan === "moved" && !libraryMock.moved)) return (libraryMock.moved = true, libraryMock.install = "ok", [409, { error: "the plan moved since you looked" }]);
    if (libraryMock.install === "fail") return [500, { error: "the kernel couldn't file the change" }];
    libraryMock.installed.set(entry, Date.now());
    return [200, { change: { identifier: "WOR-950", record: "k-0123456789abcdef", tier: 1, state: "review" } }];
  }
  return null;
}
