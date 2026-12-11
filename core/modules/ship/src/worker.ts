import { defineModule, z } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import { onTick } from "./duties.ts";
import { tracked } from "./health.ts";
import page from "./page.html" with { type: "text" };
import { DUE, handle } from "./subscriber.ts";
import { checkArgs, shipTools, validateSettings } from "./tools.ts";

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const REPO = { type: "string", description: "owner/name or the repository's GitHub address, or `defaults` for the entry every repo without its own takes" };

const DECLARED = {
  ship: {
    ship_config: { description: "What Ship is set to: the raw setting, its problems, the presets, the fleet repos it works without an entry, whether it is paused, and each listed repo's effective settings.", input_schema: obj({}) },
    ship_status: { description: "Ship's status: whether it is paused, each listed repo's headline settings ({ repo, removable, preset, enabled, handoff, by_tier, unwatched, settings, own, inherits, over }), the defaults' and the PRs on hold, stopped, or whose merge GitHub refuses, with their reasons ({ repo? } narrows to one repo). The Ship page reads it.", input_schema: obj({ repo: { type: "string" } }) },
    ship_configure: {
      description:
        "Change Ship's settings in one reviewed settings change: { repo: owner/name or `defaults`, change } where change is a preset name (cautious | full), a map of the fields to change (reset: [field, caps.<cap>, by_tier.<tier>.approve or by_tier.<tier>.merge or unwatched.merge to drop back to the preset], enabled, preset, handoff, rebase, generated { globs, command } or { globs, ci: the file in .github/workflows of the workflow that regenerates these paths }, fix, protected, caps { wakes_per_head, ci_rounds, rounds: null = unlimited }, by_tier, unwatched, stop_label, ignore_authors [GitHub logins of automation accounts whose comments are never requests; adding one is the owner's], dependabot: off | failing | all (turning on either is the owner's), quiet_pr_days: days or null (turning it on is the owner's)) or null to drop the entry; and/or { paused: true | false } for the kill switch (its own setting, so it works whatever state the repo entries are in); { edits: { repos: { <repo>: change, ... }, paused? } } applies several together (the Ship page's pending edits); or { repo, add: true } (the owner's: gives a new repo its Ship entry), or { repo, remove: true } (the owner's: drops the repo's entry, nothing else; a fleet repo stays covered). Refused whole when the result wouldn't validate. A change that loosens anything (more handoff, a higher or removed cap, a tier's approve or merge raised, a wider fix, a narrower protected list, a new ignore_authors login, a repo added, clearing paused) is the owner's own save on the Ship page; on the owner's Ship page the call only proposes.",
      input_schema: obj({ repo: REPO, change: {}, paused: { type: "boolean" }, add: { type: "boolean" }, remove: { type: "boolean" }, edits: { type: "object", description: "{ repos?: { <repo>: change }, paused? }" }, settings: { type: "object", description: "set by Ship's check" }, base: { type: "object", description: "set by Ship's check" } }),
    },
  },
};

export default defineModule({
  tools: { ship: shipTools },
  hooks: { tools: () => DECLARED, args: checkArgs, validate: validateSettings },
  ops: {
    legacy_import: legacyImport,
    // `page:ship`, the board's page as an MCP Apps resource (the frame inlines the shared page kit at its markers).
    page: (rest) => {
      if (rest !== "ship") throw new Error(`ship has no page ${rest}`);
      return { contents: [{ uri: "ui://ship/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
    // `subscriber:ship.<handler>`, the handler the `subscribes` entry names.
    // Each batch counts toward Ship's health (health.ts): a pass failing for 15 minutes reaches the fleet's settler.
    subscriber: (rest, input, ctx) => tracked(rest, input, ctx, () => handle(rest.startsWith("ship.") ? rest.slice("ship.".length) : rest, input, ctx, (ctx, raw, cfg, reservedMs) => onTick(ctx, raw, cfg, z.object({ kind: z.string() }).loose().safeParse(raw).data?.kind === DUE, reservedMs))),
    // The push gate's question (`codehost:facts`, kernel-routed to every module providing publish_facts): the adoption on
    // this branch as the code host's Ship type, or nothing when Ship does not hold it.
    "codehost": async (rest, input, ctx) => {
      if (rest !== "facts") throw new Error(`ship has no op codehost:${rest}`);
      const q = z.object({ repo: z.string(), branch: z.string(), task: z.string().optional(), open: z.array(z.object({ number: z.number(), repo: z.string() })).default([]), markers: z.array(z.string()).default([]) }).parse(input);
      const r = (await ctx.db.query("select number, generation, head, head_ref, state, needs_handoff, task, fork, head_repo, can_modify from adoptions where repo = $1 and head_ref = $2 and state <> 'closed'", [q.repo.toLowerCase(), q.branch])).rows[0];
      if (!r) return {};
      // The push lands on every open PR of the branch: Ship vouches only when its adoption is the only one.
      if (q.open.some((p) => p.number !== Number(r.number) || p.repo.toLowerCase() !== q.repo.toLowerCase())) return {};
      // The kill switch stops pushes too, read live: work filed before the pause doesn't land while it holds.
      const paused = z.object({ ship_paused: z.object({ value: z.unknown() }).optional() }).parse(await ctx.host("settings.read", { keys: ["ship_paused"] })).ship_paused?.value === true;
      // Ship refuses every push only for what is sticky: no task named, the kill switch, a draft or the stop label, or a fork's PR that
      // needs a fresh hand-off. Whatever else the PR waits on is derived each round, and a push of the tasks below is how it moves on.
      const hold = !q.task ? { kind: "no-task", reason: "the push names no task" } : paused ? { kind: "paused", reason: "Ship is paused" } : r.state === "stopped" ? { kind: "stopped", reason: "a draft or the stop label" } : r.needs_handoff ? { kind: "fork", reason: String(r.needs_handoff) } : undefined;
      // Ship owns an active adoption once it has asked a fix: the tasks it filed that are still at work push, whatever hand-off
      // asked them (a re-hand-off bumps the generation while an earlier fix may still change this branch). A legacy import's
      // task has no end Ship can know, so it counts only at the hand-off its row names; otherwise a task finished before the
      // import would take the opener's push away for good. With no fix at work the opener's task pushes, and a row without a task
      // names no task that could push, so it never takes the opener's push away.
      // A fix filed moments ago can reach its first push before its `task.created` event links it: the task's own marker links it now.
      if (q.task) await ctx.db.query("update fixes set task = $2 where marker = any($1) and task is null and filed and not ended", [q.markers, q.task]);
      const filedRows = (await ctx.db.query("select task from fixes where repo = $1 and number = $2 and (filed or generation = $3) and task is not null and not ended", [q.repo.toLowerCase(), r.number, r.generation])).rows;
      const fixes = [...new Set(filedRows.map((x) => String(x.task)))];
      const filed = typeof r.task === "string" && !fixes.length ? [r.task] : fixes;
      return { ship: { ...(q.task ? { task: q.task } : {}), filedOn: filed, number: Number(r.number), generation: Number(r.generation), expected: String(r.head), head: String(r.head), headRef: String(r.head_ref), ...(r.fork === true ? { headRepo: typeof r.head_repo === "string" ? r.head_repo : null, canModify: r.can_modify === true } : {}), branch: q.branch, current: Number(r.generation), ...(hold ? { hold } : {}) } };
    },
  },
});
