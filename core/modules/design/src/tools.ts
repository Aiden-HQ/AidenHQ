// The design connection's tools. A run belongs to the agent that started it (the live call's attempt), and only that agent
// writes to it. design_pass_start asks for a pass: the subscriber on its `design.pass` event files the task.
import { repoName, z, type HostApi } from "@aidenhq/core-sdk";
import { ceiling, DEPTHS, MODES, readApps, type Mode } from "./apps.ts";
import { PUT_FILES } from "./evidence-limits.ts";
import { appsOf } from "./subscriber.ts";
import { finishRun, image, noteIssue, putEvidence, runOf, runs, startRun, stopPass, sweep } from "./store.ts";

const str = z.string().min(1).max(1000);
export const Inputs = {
  design_run_start: z.object({ target: str, kind: z.enum(["review", "scan", "pass"]), model: str, app: str.optional(), run: str.optional() }),
  design_evidence_put: z.object({ run: str, files: z.array(z.object({ name: str, data: z.string() })).min(1).max(PUT_FILES) }),
  design_run_finish: z.object({ run: str, report: z.record(z.string(), z.unknown()) }),
  design_runs: z.object({ app: str.optional(), limit: z.number().int().min(1).max(200).optional() }),
  design_run: z.object({ run: str }),
  design_issue_note: z.object({ app: str, marker: str, repo: z.string().min(1).max(300), number: z.number().int().min(1) }),
  design_apps: z.object({}),
  design_overview: z.object({}),
  design_configure: z.object({ apps: z.array(z.record(z.string(), z.unknown())).max(100) }),
  design_pass_start: z.object({ app: str, depth: z.enum(DEPTHS).optional(), mode: z.enum(MODES).optional(), model: str.optional() }),
  design_pass_stop: z.object({ app: str }),
  design_image: z.object({ run: str, name: str, offset: z.number().int().min(0).optional(), length: z.number().int().min(0).optional() }),
  design_evidence_attach: z.object({ run: str, names: z.array(str).min(1).max(20) }),
};
export const DESCRIPTIONS: Record<keyof typeof Inputs, string> = {
  design_run_start: "Start a design run of a target (a URL or repo@commit) for the calling task and agent; returns its run id. For a pass, give its app and the run id the task names (kind pass): that run is yours. Put its evidence with design_evidence_put, then finish it.",
  design_evidence_put: "Store files for your run: { name, data (base64) }, at most 8 MB per call; names are letters, digits, . _ - ending .png .jpg .webp .json .md .diff or .webm (a recording goes in a call of its own). In a box, `ui-review put` sends files for you.",
  design_run_finish: "Finish your run with its report (the ui-review report.json object); returns the run's board url.",
  design_runs: "Recent design runs, newest first, optionally of one app.",
  design_run: "One run: its row, its report, the names of its evidence files and its app's known GitHub issues (marker, repo, number).",
  design_issue_note: "Remember the GitHub issue you filed or adopted for a marker (ui-review issue-body prints each marker, without its <!-- -->): later passes update that number and never search for it again. Call it at once after the issue is created or found.",
  design_apps: "The apps set up for UI testing (settings.ui_testing): name, url, repo, whether it is an AidenHQ app, its live-app mode (the most a pass may do; AidenHQ apps are read-only) and whether a supplied login is set.",
  design_overview: "Every app set up for UI testing: its settings (url, repo, schedule, spend mode, live-app mode, daily cap, models, recording), today's spend, whether a login is set, its running pass and its last run (status and cost).",
  design_configure: "Propose the apps tested by the UI Reviewer (settings.ui_testing), the whole list: { apps: [{ name, url, repo?, aidenhq_app?, live_mode?, schedule?, day_cap_usd?, spend?, models?, recording? }] }. Checked whole; on the owner's UI testing page it only proposes: the owner's Save applies it.",
  design_pass_start: "Start a UI review pass of a configured app: one task for the UI Reviewer against the app's url (or its repo's default branch, never a PR head). depth (default from the app's spend mode): scan (signed out), signed-in or tester (clicking pass). mode may only narrow the app's live_mode. One pass runs per app; a request while one runs is refused, and none starts once the app's passes billed its day cap in the last 24 hours.",
  design_pass_stop: "Stop an app's running pass: it frees the app for a new pass.",
  design_evidence_attach: "Attach files of your run to your own task (the before|after images your comment shows). It runs in your session's box, `ui-review attach --run <run> <name>...`, so no image passes through you; called here it refuses and says so.",
  design_image: "One evidence file of a run with its media type and size in bytes: a picture or recording as base64 `data`, a .json, .md or .diff file as `text`; with offset and length, only those bytes of it (read a long text file in parts of 10,000 bytes, each from the `next` the last part returned).",
};

const rank = (m: Mode) => MODES.indexOf(m);
const agentOf = (ctx: HostApi): string => ctx.call.ref?.agent ?? "";
const needAgent = (ctx: HostApi): string => agentOf(ctx) || (() => { throw new Error("this runs only as an agent's call"); })();

/** Whether the app has a supplied login in the secret `ui_logins` (the kernel says only whether an entry is there, never what it holds). */
const loginSet = async (ctx: HostApi, app: string): Promise<boolean> => z.object({ fingerprint: z.string().nullable() }).parse(await ctx.host("secret.fingerprint", { name: "ui_logins", key: app })).fingerprint !== null;

export const designTools: Record<string, (input: unknown, ctx: HostApi) => Promise<unknown>> = {
  design_run_start: async (i, ctx) => {
    const a = Inputs.design_run_start.parse(i);
    const q = ctx.db.query;
    return startRun(q, { target: a.target, kind: a.kind, model: a.model, ...(a.app ? { app: a.app } : {}), ...(a.run ? { run: a.run } : {}), ...(ctx.call.ref ? { task: ctx.call.ref.task } : {}), agent: needAgent(ctx) });
  },
  design_evidence_put: async (i, ctx) => {
    const a = Inputs.design_evidence_put.parse(i);
    return putEvidence(ctx.db.query, a.run, needAgent(ctx), a.files);
  },
  design_run_finish: async (i, ctx) => {
    const a = Inputs.design_run_finish.parse(i);
    const r = await finishRun(ctx.db.query, a.run, needAgent(ctx), a.report);
    await sweep(ctx.db.query);
    return r;
  },
  design_runs: async (i, ctx) => {
    const a = Inputs.design_runs.parse(i);
    return runs(ctx.db.query, { ...(a.app ? { app: a.app } : {}), ...(a.limit ? { limit: a.limit } : {}) });
  },
  design_run: async (i, ctx) => runOf(ctx.db.query, Inputs.design_run.parse(i).run),
  design_issue_note: async (i, ctx) => noteIssue(ctx.db.query, Inputs.design_issue_note.parse(i)),
  design_image: async (i, ctx) => {
    const a = Inputs.design_image.parse(i);
    return image(ctx.db.query, a.run, a.name, a.offset === undefined && a.length === undefined ? undefined : { offset: a.offset ?? 0, length: a.length ?? Number.MAX_SAFE_INTEGER });
  },
  design_evidence_attach: async (i) => {
    Inputs.design_evidence_attach.parse(i);
    throw new Error("Refused: attach from your session's box: ui-review attach --run <run> <name>... (the kernel puts the files on your task; no image passes through you)");
  },
  design_apps: async (_i, ctx) => ({ apps: await Promise.all((await appsOf(ctx)).map(async (a) => ({ name: a.name, url: a.url, ...(a.repo ? { repo: a.repo } : {}), aidenhq_app: a.aidenhq_app === true, live_mode: ceiling(a), login: await loginSet(ctx, a.name) }))) }),
  design_overview: async (_i, ctx) => {
    const apps = await appsOf(ctx);
    const out = [];
    for (const a of apps) {
      const active = (await ctx.db.query("select id, started from runs where kind = 'pass' and slot = 1 and app = $1", [a.name])).rows[0];
      const last = (await ctx.db.query("select id, ended, status, cost_usd from runs where app = $1 and status <> 'running' order by started desc limit 1", [a.name])).rows[0];
      const today = Number((await ctx.db.query("select coalesce(sum(cost_usd), 0) as usd from runs where kind = 'pass' and app = $1 and started > now() - interval '1 day'", [a.name])).rows[0]?.usd ?? 0);
      out.push({ ...a, today_usd: Math.round(today * 100) / 100, login: await loginSet(ctx, a.name), ...(active ? { active: { run: String(active.id), started: new Date(String(active.started)).toISOString() } } : {}), ...(last ? { last: { run: String(last.id), status: String(last.status), cost_usd: last.cost_usd ?? 0 } } : {}) });
    }
    return { apps: out };
  },
  design_configure: async (i, ctx) => {
    const a = Inputs.design_configure.parse(i);
    // The apps are the owner's: their page proposes (no attempt), or an agent doing the owner's own work.
    if (ctx.call.ref && ctx.call.ref.authority !== "owner") throw new Error("the apps under UI testing are the owner's: they set them on the UI testing page");
    // A repo is kept as owner/name, whatever form it was given in (an address that isn't one stays as given and is refused below).
    const apps = a.apps.map((x) => (typeof x.repo === "string" ? { ...x, repo: repoName(x.repo) ?? x.repo } : x));
    const { errors } = readApps({ apps });
    if (errors.length) throw new Error(errors.join("; "));
    const was = new Set((await appsOf(ctx)).map((x) => x.name));
    const now = new Set(apps.map((x) => String(x.name)));
    const changes = [...[...now].filter((n) => !was.has(n)).map((n) => `add ${n}`), ...[...was].filter((n) => !now.has(n)).map((n) => `remove ${n}`)];
    return { changes: changes.length ? changes : ["update the apps' settings"], _aidenhq: { settings_change: [{ kind: "setting", key: "ui_testing", value: { apps } }] } };
  },
  design_pass_start: async (i, ctx) => {
    const a = Inputs.design_pass_start.parse(i);
    const app = (await appsOf(ctx)).find((x) => x.name === a.app);
    if (!app) throw new Error(`Refused: unknown app: ${a.app.slice(0, 40)} isn't in settings.ui_testing.`);
    if (a.mode && rank(a.mode) > rank(ceiling(app))) throw new Error(`Refused: mode may only narrow the app's live_mode (${ceiling(app)}).`);
    const active = (await ctx.db.query("select id from runs where kind = 'pass' and slot = 1 and app = $1 and started > now() - interval '2 hours'", [app.name])).rows[0];
    if (active) throw new Error(`Refused: already running: ${String(active.id)}.`);
    const spent = Number((await ctx.db.query("select coalesce(sum(cost_usd), 0) as usd from runs where kind = 'pass' and app = $1 and started > now() - interval '1 day'", [app.name])).rows[0]?.usd ?? 0);
    if (app.day_cap_usd <= 0 || spent >= app.day_cap_usd) throw new Error(`Refused: ${app.name}'s day cap (${app.day_cap_usd} USD) is spent (${spent.toFixed(2)} USD in the last 24 hours).`);
    await ctx.events.append({ kind: "design.pass", sourceId: `pass:${app.name}:${ctx.call.id}`, externalId: `${app.name}:${crypto.randomUUID()}`, body: { resource: app.name, kind: "design.pass", data: { ...(a.depth ? { depth: a.depth } : {}), ...(a.mode ? { mode: a.mode } : {}), ...(a.model ? { model: a.model } : {}) } } });
    return { requested: app.name };
  },
  design_pass_stop: async (i, ctx) => {
    const a = Inputs.design_pass_stop.parse(i);
    const run = await stopPass(ctx.db.query, a.app);
    if (!run) throw new Error("Refused: nothing is running for that app.");
    return { stopped: run };
  },
};

/** `hook:validate`: the module's check of a ui_testing save, and of a pasted ui_logins, which arrives as { secret: { name, op, key? } } with no value. */
export function validate(input: unknown): { ok: true } | { ok: false; errors: { field: string; message: string }[] } {
  const settings = typeof input === "object" && input !== null && "settings" in input && typeof input.settings === "object" && input.settings !== null ? input.settings : {};
  const errors = "ui_testing" in settings ? readApps(settings.ui_testing).errors.map((message) => ({ field: "ui_testing", message })) : [];
  return errors.length ? { ok: false, errors } : { ok: true };
}
