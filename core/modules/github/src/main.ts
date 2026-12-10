import { defineModule, isMap, z, type HostApi, type ModuleDef } from "@aidenhq/core-sdk";
import { churnTick, flowReads, queueMerges } from "./churn-pass.ts";
import { approveWrites } from "./approve.ts";
import { checkerReads, checkerWrites } from "./checker.ts";
import { canonicalArgs, client, GITHUB, Refused, type Api } from "./client.ts";
import { codehostReads, codehostWrites, proveWrite, publishFacts, recordDelivered, recordPublication } from "./codehost.ts";
import legacyImport from "./legacy-import.ts";
import { maintainerReads, maintainerWrites, securityPrRepos, validateRepos } from "./maintainer.ts";
import { repoOf, unknownRepoHint } from "./known.ts";
import { noteAnswer } from "./needs.ts";
import { rates as shared, type Rates } from "./rate.ts";
import { linkReads, productReads, productWrites } from "./product.ts";
import { reads as coreReads } from "./reads.ts";
import { proveRepair, repairReads, repairWrites } from "./repair.ts";
import { setupReads, setupWrites } from "./setup.ts";
import { shareReads, shareWrites } from "./share.ts";
import { statusWrites } from "./status.ts";
import type { Ctx, Read, Write } from "./tool.ts";
import { sourceOp } from "./source-op.ts";
import { reconcileRerunQueue, recordRerunQueued, rerunTick, upkeepReads, upkeepWrites } from "./upkeep.ts";
import { onDeploy } from "./deploys.ts";
import { DUE, onProblems, problemCalls, problemsOwed } from "./upgrade.ts";
import { armedFor, onWait, waitReads } from "./waits.ts";
import { linkedState } from "./linked.ts";
import { appSetup } from "./app-setup.ts";
import { writes as coreWrites } from "./writes.ts";

// The github module's code: every tool of the `github` connection. A read runs here with the connection's credential; a
// write is a plan (the requests the kernel checks against the signed arguments and then sends itself). github_official is
// GitHub's own MCP server and needs no code here.

export const CONNECTION = "github";
const CHECKER = "github_checker";
const APPROVE = "github_approve";
const LINK = "github_report_link";

// `rates`: the worker's one record of GitHub's budgets, shared with the source (a test passes its own).
export function github(api: Api, rates: Rates = shared): ModuleDef {
  const reads: Record<string, Read> = { ...coreReads, ...productReads, ...maintainerReads, ...codehostReads, ...upkeepReads, ...repairReads, ...setupReads, ...waitReads, ...flowReads, ...shareReads };
  const writes: Record<string, Write> = { ...coreWrites, ...productWrites, ...maintainerWrites, ...statusWrites, ...codehostWrites, ...upkeepWrites, ...repairWrites, ...setupWrites, ...shareWrites };
  const ctxOf = (ctx: HostApi): Ctx => ({ gh: client(ctx, api, rates), ctx });
  // A refusal is the agent's to read; GitHub's own errors pass through with their status in the words.
  const words = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (err) {
      if (err instanceof Refused) throw new Error(err.message);
      throw err;
    }
  };
  // A read that failed on a repository the install's settings don't name (a guessed owner/name) says which ones they do.
  const read = async (t: Read, input: unknown, ctx: HostApi): Promise<unknown> => {
    try {
      return await words(() => t.run(canonicalArgs(input), ctxOf(ctx)));
    } catch (err) {
      const repo = repoOf(input);
      const hint = repo ? await unknownRepoHint(ctx, repo).catch(() => undefined) : undefined;
      if (hint && err instanceof Error) throw new Error(`${err.message}\n${hint}`);
      throw err;
    }
  };
  const describe = (t: { description: string; input: z.ZodType }) => ({ description: t.description, input_schema: z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) });
  return defineModule({
    tools: {
      [CONNECTION]: Object.fromEntries(Object.entries(reads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => read(t, input, ctx)])),
      [LINK]: Object.fromEntries(Object.entries(linkReads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.run(canonicalArgs(input), ctxOf(ctx)))])),
      [CHECKER]: Object.fromEntries(Object.entries(checkerReads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.run(canonicalArgs(input), ctxOf(ctx)))])),
    },
    plans: {
      [CONNECTION]: Object.fromEntries(Object.entries(writes).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.plan(canonicalArgs(input), ctxOf(ctx)))])),
      [CHECKER]: Object.fromEntries(Object.entries(checkerWrites).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.plan(canonicalArgs(input), ctxOf(ctx)))])),
      [APPROVE]: Object.fromEntries(Object.entries(approveWrites).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => words(() => t.plan(canonicalArgs(input), ctxOf(ctx)))])),
    },
    // `setup:app.*`: the install's GitHub App from the board (app-setup.ts).
    setup: { app: appSetup },
    ops: {
      legacy_import: legacyImport,
      // The security-PRs push gate's reader: the repos whose Maintainer entry sets `security_prs` (a malformed list throws, so the gate fails closed).
      maintained: async (rest, _input, ctx) => (rest === "security_prs" ? securityPrRepos(ctx) : Promise.reject(new Error(`github has no op maintained:${rest}`))),
      // `linked:state`: the pull requests a task links to, as the owner's account sees them (linked.ts).
      linked: async (rest, input, ctx) => (rest === "state" ? linkedState(input, ctxOf(ctx).gh, ctx) : Promise.reject(new Error(`github has no op linked:${rest}`))),
      // The github source (source-op.ts): decl, scopes, start, fetch.
      source: sourceOp,
      // `subscriber:github.on_wait`: the feed's closes and default-branch pushes end the waits `github_wait` armed (waits.ts); `on_deploy`: a settled deploy wakes the deployed waits (deploys.ts) and an upgrade problem is filed (upgrade.ts).
      subscriber: async (rest, input, ctx) => {
        // `on_deploy` hears the kernel's own events: a settled deploy, and a problem its check after an update found (upgrade.ts).
        if (rest === "github.on_deploy" || rest === "on_deploy") return [...(await onDeploy(input, ctx)), ...(await onProblems(input, ctx))];
        if (rest !== "github.on_wait" && rest !== "on_wait") throw new Error(`github has no subscriber ${rest}`);
        const events = z.object({ events: z.array(z.unknown()) }).parse(input).events;
        // The merges among them are only queued for churn here; the tick counts them (churn-pass.ts), off the waits' path.
        await queueMerges(events, ctx);
        const out = await onWait(input, ctx);
        // A tick counts a few merges within a short budget (churn-pass.ts), after the waits' own work; a queue behind a busy feed would never drain if ticks were skipped.
        const tick = events.map((e) => z.object({ kind: z.literal("github.tick"), position: z.string() }).safeParse(e)).find((p) => p.success)?.data;
        if (tick) await churnTick(ctx);
        // The work pass: `github.due` (a recorded upgrade problem, upgrade.ts) or the tick, whichever comes first in the batch.
        const pass = events.map((e) => z.object({ kind: z.literal(DUE), position: z.string() }).safeParse(e)).find((p) => p.success)?.data;
        // Runs `pr_rerun` cancelled for a job stuck queued are re-run as calls of the module's own (upkeep.ts `rerunTick`).
        // The problems are filed at `github.due`'s own position, apart from a tick's re-runs (a retry must not shift whose key is whose); a tick only asks for that pass.
        const problems = pass ? await problemCalls(ctx, pass.position) : tick ? await problemsOwed(ctx, tick.position) : [];
        return [...out, ...problems, ...(tick ? await rerunTick(ctxOf(ctx), tick.position) : [])];
      },
      codehost: (rest, input, ctx) => {
        if (rest === "published") return recordPublication(input, ctx);
        if (rest !== "facts") throw new Error(`github answers no codehost:${rest}`);
        return publishFacts(input, ctx);
      },
    },
    hooks: {
      validate: async (input) => validateRepos(input),
      // Whether a task holds a wait `github_wait` armed (waits.ts, deploys.ts): the kernel's follow-up check asks.
      waits: async (input, ctx) => ({ armed: await armedFor(z.object({ task: z.string() }).parse(input).task, ctx) }),
      tools: () => ({
        [CONNECTION]: Object.fromEntries([...Object.entries(reads), ...Object.entries(writes)].map(([name, t]) => [name, describe(t)])),
        [LINK]: Object.fromEntries(Object.entries(linkReads).map(([name, t]) => [name, describe(t)])),
        [CHECKER]: Object.fromEntries([...Object.entries(checkerReads), ...Object.entries(checkerWrites)].map(([name, t]) => [name, describe(t)])),
        [APPROVE]: Object.fromEntries(Object.entries(approveWrites).map(([name, t]) => [name, describe(t)])),
      }),
      // A write whose answer was lost: only a merge can be proved, by its own mark in the merge commit.
      status: async (input, ctx) => {
        const c = z.object({ connection: z.string(), tool: z.string(), args: z.unknown() }).safeParse(input);
        if (!c.success || c.data.connection !== CONNECTION) return { state: "unsupported" };
        const call = ctxOf(ctx);
        // A lost answer may leave a cancellation that landed unrecorded; its row is reconciled before the proof is read.
        if (c.data.tool === "pr_rerun") await reconcileRerunQueue(c.data.args, call).catch((err: unknown) => console.error(`github: ${c.data.tool}'s cancellations were not reconciled: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`));
        return c.data.tool === "pr_apply_repair" ? proveRepair(c.data.args, call) : proveWrite(c.data.tool, c.data.args, call);
      },
      // A write GitHub confirmed: a PR it opened is recorded with its number.
      delivered: async (input, ctx) => {
        const c = z.object({ connection: z.string(), tool: z.string(), args: z.unknown(), result: z.unknown(), task: z.string().nullable() }).safeParse(input);
        if (!c.success) return {};
        if (c.data.connection === CONNECTION || c.data.connection === APPROVE) await recordDelivered(c.data.tool, c.data.args, c.data.result, c.data.task, ctx);
        if (c.data.connection === CONNECTION && c.data.tool === "pr_rerun") await recordRerunQueued(c.data.args, ctx);
        return {};
      },
      // GitHub's answer to a write sent with the sign-in: an organization's single sign-on or app restriction is a need the
      // owner is told, and a success clears it.
      answered: async (input, ctx) => {
        const c = z.object({ connection: z.string(), status: z.number(), headers: z.record(z.string(), z.string()), body: z.string(), path: z.string() }).safeParse(input);
        if (c.success && c.data.connection === CONNECTION) await noteAnswer(ctx, c.data.path, c.data);
        return {};
      },
      args: async (input, ctx) => {
        const c = z.object({ connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), recheck: z.boolean().optional() }).safeParse(input);
        if (!c.success || ![CONNECTION, CHECKER, APPROVE].includes(c.data.connection)) return {};
        const fill = c.data.connection === CONNECTION ? writes[c.data.tool]?.args : c.data.connection === CHECKER ? checkerWrites[c.data.tool]?.args : approveWrites[c.data.tool]?.args;
        try {
          // The address a person pasted is checked and made owner/name before the kernel records the write.
          const given = canonicalArgs(c.data.args);
          const args = isMap(given) ? given : c.data.args;
          if (!fill) return args === c.data.args ? {} : { args };
          return { args: await fill(args, ctxOf(ctx), c.data.recheck === true) };
        } catch (err) {
          if (err instanceof Refused) return { refuse: err.message };
          throw err;
        }
      },
    },
  });
}

export default github(GITHUB);
