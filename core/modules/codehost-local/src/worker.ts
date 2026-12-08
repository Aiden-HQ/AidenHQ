// The local code host's tools over the kernel's bare repos of org `local` (ported from legacy `modules/codehost-local`). The
// kernel runs every git command (`codehost.local_*`); this module keeps which check each change's head was asked for, and a
// merge hands the kernel that check, which it verifies on the exact head before it lands anything. Every refusal is decided in
// `hook:args`, before review, by the same host calls run dry: a write that gets past it acts.
import { defineModule, objectSchema, text, type HostApi, isMap } from "@aidenhq/core-sdk";

const CONNECTION = "codehost_local";
const CHECK = "change";
const REPO = /^local\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
type Change = { number: number; head: string; base: string; state: string; branch: string; title: string };

class Refused extends Error {}
function repoOf(a: unknown): string {
  const repo = isMap(a) ? text(a.repo) : "";
  if (!REPO.test(repo)) throw new Refused("give repo as local/<name>");
  return repo;
}
function numberOf(a: unknown): number {
  const n = isMap(a) ? a.number : undefined;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw new Refused("give the change's number");
  return n;
}
function headOf(a: unknown): string {
  const head = isMap(a) ? text(a.head) : "";
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Refused("give head: the full sha of the head to merge (change_state gives it)");
  return head;
}
const change = (v: unknown): Change => {
  if (!isMap(v) || typeof v.number !== "number" || typeof v.head !== "string") throw new Error("the kernel did not answer with a change");
  return { number: v.number, head: v.head, base: text(v.base), state: text(v.state), branch: text(v.branch), title: text(v.title) };
};
const url = (repo: string, n: number) => `codehost:${repo}/change/${n}`;
const opening = (a: unknown) => {
  const repo = repoOf(a);
  const branch = isMap(a) ? text(a.branch) : "";
  const title = isMap(a) && typeof a.title === "string" ? a.title : undefined;
  const body = isMap(a) && typeof a.body === "string" ? a.body : undefined;
  return { repo, branch, ...(title ? { title } : {}), ...(body ? { body } : {}) };
};

/** The check started for the change's head `head`, if any. */
async function checkOf(ctx: HostApi, repo: string, n: number, head: string): Promise<string | undefined> {
  const row = await ctx.db.tx(async (tx) => (await tx.query("select check_id from changes where repo = $1 and number = $2 and head = $3", [repo, n, head])).rows[0]);
  return typeof row?.check_id === "string" ? row.check_id : undefined;
}
async function merging(a: unknown, ctx: HostApi, dry: boolean): Promise<unknown> {
  const repo = repoOf(a);
  const n = numberOf(a);
  const head = headOf(a);
  const id = await checkOf(ctx, repo, n, head);
  if (!id) throw new Refused(`checks-not-green: no change check was started on ${head.slice(0, 12)}; open the change again`);
  return ctx.host("codehost.local_merge", { repo, number: n, head, check: CHECK, id, ...(dry ? { dry } : {}) });
}

// Each write's refusals, asked of the kernel with nothing changed.
const prechecks: Record<string, (a: unknown, ctx: HostApi) => Promise<unknown>> = {
  repo_create: (a, ctx) => ctx.host("codehost.local_create", { repo: repoOf(a), dry: true }),
  change_open: (a, ctx) => ctx.host("codehost.local_open", { ...opening(a), dry: true }),
  change_merge: (a, ctx) => merging(a, ctx, true),
  change_close: (a, ctx) => ctx.host("codehost.local_close", { repo: repoOf(a), number: numberOf(a), dry: true }),
};

const repo = { type: "string", pattern: "^local/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$", description: "local/<name>" };
const number = { type: "integer", minimum: 1, description: "the change's number" };
const DECLARED = {
  [CONNECTION]: {
    repo_create: {
      description: "Create a repository on this server (org `local`): { repo: local/<name> }. Returns whether it was newly created.",
      input_schema: objectSchema({ repo }, ["repo"]),
    },
    change_open: {
      description: "Open a change request from a branch you pushed to a local repository, or move the branch's open one to its tip: { repo: local/<name>, branch, title?, body? }. Its `change` check (secret scan, supply-chain checks, lint, tests and build) starts on that head. Returns the change's link, number, head and check.",
      input_schema: objectSchema({ repo, branch: { type: "string" }, title: { type: "string" }, body: { type: "string" } }, ["repo", "branch"]),
    },
    change_state: {
      description: "A change request's state: { repo: local/<name>, number }. Returns its state, head, base, branch, title and whether its check is running, passed or failed on the head.",
      input_schema: objectSchema({ repo, number }, ["repo", "number"]),
    },
    change_close: {
      description: "Close an open change request without merging it: { repo: local/<name>, number }. Its branch stays; publishing it again and calling change_open opens a new change.",
      input_schema: objectSchema({ repo, number }, ["repo", "number"]),
    },
    change_merge: {
      description: "Squash a change request onto the repository's default branch: { repo: local/<name>, number, head: the full sha of the head to merge (change_state gives it) }. It lands only while that is still the change's head and its check passed on exactly that head.",
      input_schema: objectSchema({ repo, number, head: { type: "string", pattern: "^[0-9a-f]{40}$", description: "the full sha of the head to merge" } }, ["repo", "number", "head"]),
    },
  },
};

export default defineModule({
  tools: {
    [CONNECTION]: {
      async repo_create(a, ctx) {
        const repo = repoOf(a);
        const r = await ctx.host("codehost.local_create", { repo });
        return { repo, created: isMap(r) && r.created === true };
      },
      // The open change of the branch moves to its tip (or a new one opens), and the change check starts on that head.
      async change_open(a, ctx) {
        const o = opening(a);
        const c = change(await ctx.host("codehost.local_open", o));
        const started = await ctx.host("checks.run", { check: CHECK, repo: o.repo, sha: c.head, spec: { base: c.base || c.head } });
        if (!isMap(started) || typeof started.id !== "string") throw new Error("the kernel did not start the change's check");
        await ctx.db.tx((tx) =>
          tx.query("insert into changes (repo, number, head, check_id) values ($1, $2, $3, $4) on conflict (repo, number, head) do update set check_id = excluded.check_id", [o.repo, c.number, c.head, started.id]),
        );
        return { change: url(o.repo, c.number), number: c.number, head: c.head, check: started.id };
      },
      async change_state(a, ctx) {
        const repo = repoOf(a);
        const c = change(await ctx.host("codehost.local_read", { repo, number: numberOf(a) }));
        const check = await checkOf(ctx, repo, c.number, c.head);
        const view = check ? await ctx.host("checks.result", { id: check }) : undefined;
        const receipt = isMap(view) && isMap(view.receipt) ? view.receipt : undefined;
        const checks = !check ? "not started: open the change again" : receipt ? `${text(receipt.verdict)}: ${text(receipt.summary).slice(0, 300)}` : isMap(view) && view.state === "exited" ? "ended with no result: open the change again" : "running";
        return { change: url(repo, c.number), state: c.state, head: c.head, base: c.base, branch: c.branch, title: c.title, checks };
      },
      async change_close(a, ctx) {
        const c = change(await ctx.host("codehost.local_close", { repo: repoOf(a), number: numberOf(a) }));
        return { change: url(repoOf(a), c.number), state: c.state };
      },
      // Lands the change at the head asked for: the kernel lands it only while that is still the change's head and its change
      // check passed there, verified on its receipt.
      async change_merge(a, ctx) {
        const r = await merging(a, ctx, false);
        const sha = isMap(r) ? text(r.sha) : "";
        // The default branch moved, said as the change feed says a GitHub branch move (`push`): the apps built from it deploy it.
        if (isMap(r) && /^[0-9a-f]{40}$/.test(sha) && text(r.branch)) {
          await ctx.events.append({ kind: "push", sourceId: `push:${repoOf(a)}:${sha}`, body: { resource: repoOf(a), data: { ref: `refs/heads/${text(r.branch)}`, before: text(r.before), after: sha } } });
        }
        return { change: url(repoOf(a), numberOf(a)), merged: sha };
      },
    },
  },
  hooks: {
    tools: () => DECLARED,
    args: async (input, ctx) => {
      if (!isMap(input) || input.connection !== CONNECTION || typeof input.tool !== "string") return {};
      const check = prechecks[input.tool];
      if (!check) return {};
      try {
        await check(input.args, ctx);
        return {};
      } catch (e) {
        return { refuse: e instanceof Error ? e.message.replace(/^.*?host call [^:]*: /, "") : String(e) };
      }
    },
  },
});
