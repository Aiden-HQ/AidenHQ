// Neutral fixtures for the Board's dev loop (`bun run dev:board`): Alex at Acme, a small team, and work in every state the
// Board shows. The agents and connections are the loaded modules' own (the world needs the module host); the seed adds work
// and marks connections. Everything goes through the core's own entries or the Board's routes, so the shapes are the real ones.
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { append } from "../src/events/index.ts";
import { AgentId, TaskId } from "../src/kinds/index.ts";
import { close, createTask, recur, type AttemptCtx } from "../src/work/index.ts";
import { channelChat } from "../test/chat-fixture.ts";
import type { World } from "../test/fixture.ts";

export const STATES = ["fresh", "empty", "full"] as const;
type State = (typeof STATES)[number];
type Post = (path: string, body: unknown) => Promise<unknown>;


/** `stop` ends the scripted bodies that would otherwise run until the dev loop exits: the caller aborts it before closing the world. */
export async function seedBoard(w: World, state: State, post: Post, stop: AbortSignal) {
  // A module's agent, by key: the module host declared it when it loaded.
  const agent = async (key: string) => AgentId.parse((await w.q("select id from core.agents where workspace_id = $1 and key = $2", [w.ws, key]))[0]?.id);
  const aiden = await agent("chief-of-staff");
  // Aiden's standing chat, as setup gives the front agent one: Ask Aiden's composer needs it in every state.
  // Its first run does nothing; the scripted reply below replaces it between settled runs.
  w.bodies.set(aiden, async () => ({}));
  const chat = await w.task(aiden, { title: "Chat with Aiden" });
  await channelChat(w.q, aiden, chat);
  if (state === "fresh") return;
  const researcher = await agent("assistant");
  const intake = await agent("inbox-agent");
  const engineer = await agent("engineer");
  const chaser = await agent("open-loops");
  // Setup is finished in the empty state too: Home shows a quiet day, not Get started (that is `fresh`).
  if (state === "empty") return void (await w.q("update core.workspaces set onboarded_at = now() where id = $1", [w.ws]));

  // Mine: the owner's own tasks in every bucket, in two projects, some labelled (coloured below) for Home's cards.
  await w.q("insert into core.projects (workspace_id, name) values ($1, 'Launch'), ($1, 'Hiring') on conflict do nothing", [w.ws]);
  const mine: [string, string, { labels?: string[]; project?: string }?][] = [
    ["Review the Q1 hiring plan", "triage", { project: "Hiring" }],
    ["Reply to Dana about the offsite", "triage", { labels: ["needs-response"] }],
    ["Approve the design budget", "today", { project: "Launch", labels: ["finance"] }],
    ["Prepare the board update", "today", { project: "Launch" }],
    ["Draft the launch checklist", "today"],
    ["Call the accountant", "tomorrow", { labels: ["finance"] }],
    ["Renew the office lease", "later"],
    ["Legal review of the vendor contract", "later", { labels: ["waiting-on"], project: "Launch" }],
    ["Read the security audit", "backlog"],
    ["Schedule the Q1 interviews", "tomorrow", { project: "Hiring" }],
  ];
  for (const [title, bucket, extra] of mine) await post("/api/tasks", { title, assignee: "me", bucket, ...extra });
  for (const [name, color] of [["needs-response", "orange"], ["finance", "green"], ["waiting-on", "purple"]] as const) await w.q("update core.labels set color = $2 where workspace_id = $1 and name = $3", [w.ws, color, name]);
  // "Approve the design budget" has sat in Today for a week: Home shows it as carried over.
  await w.q("update core.tasks set bucket_since = current_date - 8 where workspace_id = $1 and title = 'Approve the design budget'", [w.ws]);

  // Delegated: one task in each lane.
  // Working: the run keeps its lease while the dev loop runs (a run that stops heartbeating is terminated).
  w.bodies.set(engineer, async (a: AttemptCtx) => {
    while (!stop.aborted) {
      await a.heartbeat();
      await sleep(10_000, undefined, { signal: stop }).catch(() => undefined);
    }
    return {};
  });
  await w.task(engineer, { title: "Fix the invoice export timeout" });
  w.bodies.set(chaser, async () => Promise.reject(new Error("The search service refused the request (429).")));
  await w.task(chaser, { title: "Chase the unanswered vendor emails" });
  w.bodies.set(intake, async () => ({ reply: "Filed and labelled the three new support emails.", close: "done" }));
  await w.task(intake, { title: "Triage this morning's support inbox" });
  // The Researcher's vendor question is a real `ask`: the wait carries the question to Needs you and the owner's answer resumes it.
  w.bodies.set(researcher, async (a: AttemptCtx) => {
    const [t] = await w.q("select title from core.tasks where id = $1", [a.task]);
    // The weekly digest's run fails, so Scheduled shows a routine whose last run failed.
    if (/digest/i.test(String(t?.title)) && /competitor/i.test(String(t?.title))) throw new Error("The search service refused the request (429).");
    if (!/shortlist/i.test(String(t?.title))) return { reply: "Here is what I found, with sources." };
    // The marker carries the multiple-choice form: Needs you answers it on the row, the thread answers it on a tap.
    const answer = await a.ask("vendor", 'Which vendor should we shortlist?\n<!-- aidenhq-questions:[{"question":"Which vendor should we shortlist?","options":["Northwind","Globex","Initech"]}] -->');
    return { reply: answer === "expired" || "kind" in answer ? "No answer came, so I left the shortlist open." : `Shortlisting ${answer.reply}.`, close: "done" };
  });
  const parent = await w.task(researcher, { title: "Draft the launch announcement" });
  await w.tx((x) => createTask(x, { title: "Gather customer quotes", assignee: { agent: researcher }, parent, by: w.owner, authority: "owner" }));
  // An ask that waits on the owner.
  await w.task(researcher, { title: "Shortlist a vendor for the launch" });

  // Chats beside Aiden's standing one: an active one, one settled, and a side chat about the stalled export.
  w.bodies.set(aiden, async () => ({ reply: "Noted. I'll look into it and tell you what I find." }));
  const offsite = z.object({ task: TaskId }).parse(await post("/api/chats", { agent: "chief-of-staff", text: "Where should the offsite be this spring?" }));
  const budget = z.object({ task: TaskId }).parse(await post("/api/chats", { agent: "chief-of-staff", text: "Summarise last quarter's budget" }));
  const stalled = z.object({ id: TaskId }).parse((await w.q("select id from core.tasks where workspace_id = $1 and title = 'Fix the invoice export timeout'", [w.ws]))[0]);
  // A grade the Grading module recorded: the task's detail shows it as one line.
  const [stalledRow] = await w.q("select number from core.tasks where id = $1", [stalled.id]);
  await w.db.owner.pool.query("insert into mod_grading.grades (task, verdict, reason, agent) values ($1, 'unmet', 'The report says the export still times out on large accounts.', 'grader')", [Number(stalledRow?.number)]);
  await post(`/api/tasks/${stalled.id}/aside`, { text: "Why is the export slow?", agent: "chief-of-staff" });
  await w.settled(budget.task);
  await w.settled(offsite.task);
  await post(`/api/chats/${budget.task}/settle`, { settled: true });

  // No approval card: a reviewed write is planned with the vendor credential, which the dev loop never holds.
  // Schedules.
  const brief = await w.task(aiden, { title: "Morning brief" });
  await w.tx((x) => recur(x, brief, { cron: "0 8 * * 1-5", tz: "Europe/London", by: w.owner }));
  const digest = await w.task(researcher, { title: "Weekly competitor digest" });
  const rec = await w.tx((x) => recur(x, digest, { cron: "0 9 * * 1", tz: "Europe/London", by: w.owner }));
  // Run it once now: it fails, and Scheduled says how the last run ended.
  if (typeof rec === "string") await post(`/api/schedules/${rec}/run`, { request: crypto.randomUUID() });

  // A finished owner task for Since and Done.
  const done = z.object({ id: TaskId }).parse(await post("/api/tasks", { title: "Send the signed NDA", assignee: "me", bucket: "today" }));
  await w.tx((x) => close(x, done.id, "done", w.owner));

  // A week of billed calls, denser today: Costs draws them by model, agent and hour, and drills into each. Some name no task.
  const attempts = await w.q("select id from core.attempts where workspace_id = $1 order by started_at", [w.ws]);
  const models = ["~openai/gpt-luna-latest", "~deepseek/deepseek-flash-latest", "~openai/gpt-sol-latest"];
  for (let h = 1; h < 168; h += h < 30 ? 1 : 5)
    for (const [i, a] of attempts.entries()) {
      if ((h + i) % 3 !== 0) continue;
      await w.q(
        "insert into core.spend (workspace_id, attempt_id, effect_key, step, status, reserved_usd, cost_usd, model, tokens, at) values ($1, $2, $3, 'turn', 'settled', $4, $4, $5, $6::jsonb, now() - $7 * interval '1 hour')",
        [w.ws, (h + i) % 7 === 0 ? null : a.id, `seed-${h}-${i}`, Number((0.04 * (1 + ((h * 7 + i) % 9))).toFixed(3)), models[(h * 7 + i * 3) % models.length], JSON.stringify({ input: 4000 + h * 11, cached: 9000 + i * 700, output: 600 + h * 3 }), h],
      );
    }
  // Outside systems in each state the Connections door and the reconnect banner show: one that worked and stopped, one
  // connected, the rest never connected. The module host declared the rows; nothing here reaches a vendor.
  const mark = (name: string, status: string, lastOk: string | null) =>
    w.q("update core.connections set status = $3, last_ok_at = $4::timestamptz, connected_at = $4::timestamptz where workspace_id = $1 and name = $2", [w.ws, name, status, lastOk]);
  // Feature pages: the repos Ship and the Maintainer work, the apps under UI testing, and a few holds and runs to read.
  const save = (key: string, value: unknown) => post("/api/settings", { changes: [{ subject: { kind: "setting", key }, value, base: 0 }] });
  await save("ship", { defaults: "cautious", repos: { "acme/api": "cautious", "acme/web": { preset: "full", dependabot: "failing", quiet_pr_days: 14 }, "acme/docs": { enabled: false } } });
  await save("maintainer_repos", { repos: [{ repo: "acme/api" }, { repo: "acme/web", triage: "new+backlog", no_reply_days: 14 }] });
  await save("ui_testing", { apps: [{ name: "acme-web", url: "https://app.acme.example", repo: "acme/web", spend: "standard" }, { name: "invoices", url: "https://invoices.acme.example", aidenhq_app: true }] });
  const sha = "3f9c2a71b8d04e5a96c1d7f02b4e8a63c5d19e70";
  for (const [repo, n, state, code, why] of [["acme/api", 412, "active", "capped", "the CI fix rounds reached the cap (3)"], ["acme/web", 97, "stopped", "stopped", "stopped: a draft or the stop label"], ["acme/web", 103, "active", "verdict_fail", "the code host won't merge it: a code owner has not approved"]] as const)
    await w.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, wait_code, wait_why) values ($1, $2, $3, 'label', $4, $5, $6)", [repo, n, state, sha, code, why]);
  await w.db.owner.pool.query("insert into mod_design.runs (id, target, kind, app, model, status, started, ended, cost_usd, report) values ('run-1', 'https://app.acme.example', 'pass', 'acme-web', '~openai/gpt-luna-latest', 'done', now() - interval '3 hours', now() - interval '2 hours 40 minutes', 1.42, '{\"summary\":\"Two contrast problems and one broken empty state.\"}'::jsonb), ('run-2', 'https://invoices.acme.example', 'pass', 'invoices', '~openai/gpt-luna-latest', 'done', now() - interval '2 days', now() - interval '2 days' + interval '14 minutes', 0.88, '{}'::jsonb)");
  // Pull requests the GitHub feed and the kernel's check events recorded, for Flow's journeys: one merged through review and the merge queue, one an agent
  // opened that has waited on its checks for hours, one a bot's that just opened.
  const hours = (h: number) => new Date(Date.now() - h * 3_600_000);
  const feed = (source: string, sourceId: string, kind: string, h: number, body: object) => w.tx((x) => append(x.tx, w.ws, { source, sourceId, kind, actor: { kind: "system" }, body: { account: "", resource: "acme/api", ...body }, at: hours(h) }));
  const url = (n: number) => `https://github.com/acme/api/pull/${n}`;
  await feed("github", "acme/api#409:opened", "pull_request.opened", 30, { author: "dana", url: url(409), text: "Retry the vendor token refresh", data: { number: 409, draft: false, author_kind: "owner" } });
  await feed("github", "check:901", "check_run.completed", 29.5, { data: { head: "h1", prs: [409] } });
  await feed("github", "acme/api#409:head:g.1", "pull_request.synchronize", 28, { data: { number: 409 } });
  await feed("core", "check.started:chk_409", "check.started", 27.9, { sandbox: "chk_409", run: "code-review", repo: "acme/api", spec: { pr: "409" } });
  await feed("core", "check.finished:chk_409:1", "check.finished", 27.2, { sandbox: "chk_409", verdict: "pass" });
  await feed("github", "review:902", "pull_request_review.submitted", 26, { author: "alex", data: { number: 409, state: "APPROVED" } });
  await feed("github", "merge_group:m1", "merge_group.checks_requested", 25.5, { data: { head: "m1", prs: [{ number: 409, head: "h2" }] } });
  await feed("github", "acme/api#409:merged:abc", "pull_request.closed", 25, { data: { number: 409, merged: true } });
  await feed("github", "acme/api#412:opened", "pull_request.opened", 5, { author: "aiden-bot", url: url(412), text: "Fix the invoice export timeout", data: { number: 412, draft: false, author_kind: "agent" } });
  await feed("github", "acme/api#412:head:g.2", "pull_request.synchronize", 4, { data: { number: 412 } });
  await feed("core", "check.started:chk_412", "check.started", 3.9, { sandbox: "chk_412", run: "code-review", repo: "acme/api", spec: { pr: "412" } });
  await feed("github", "acme/api#415:opened", "pull_request.opened", 0.5, { author: "dependabot[bot]", bot: true, url: url(415), text: "Bump vite from 6.3.1 to 6.3.2", data: { number: 415, draft: false, author_kind: "outside" } });
  // Setup is finished in the full state (no after-setup runner runs in the dev loop).
  await w.q("update core.workspaces set onboarded_at = now() where id = $1", [w.ws]);
  // The model provider is connected in the full state, so Get started reads as done (the fresh state shows it).
  await w.q("update core.connections set status = 'connected', last_ok_at = now(), connected_at = now() where workspace_id = $1 and name = 'openrouter'", [w.ws]);
  await mark("github", "needs_connect", new Date(Date.now() - 2 * 86_400_000).toISOString());
  await mark("slack", "connected", new Date().toISOString());
  // A vendor not answering for two hours (retried by itself), one down over a day (Needs you), and a refused sign-in app.
  const outage = (name: string, hours: number, why: string) =>
    w.q("update core.connections set status = 'problem', problem = $3, outage_since = now() - $4 * interval '1 hour', last_ok_at = now() - $4 * interval '1 hour', connected_at = now() - interval '9 days' where workspace_id = $1 and name = $2", [w.ws, name, why, hours]);
  await outage("glean", 2, "Glean is unavailable: its token endpoint answered 503 after 3 tries");
  await outage("lightdash", 26, "it answered 502");
  await w.q("update core.connections set status = 'needs_connect', problem = $3, app_refused = true, last_ok_at = now() - interval '1 day', connected_at = now() - interval '9 days' where workspace_id = $1 and name = $2", [w.ws, "google_workspace", "Google Workspace refused the sign-in app (invalid_client): check its client id and secret"]);
  // The apps platform's own connection is a dev-loop stand-in with no sign-in: connected, so no tile asks for one.
  await mark("apps", "connected", new Date().toISOString());
  await sleep(500);
}
