// The local code host's tools over the kernel's bare repos of org `local` (ported from legacy `modules/codehost-local`). The
// kernel runs every git command (`codehost.local_*`); this module keeps which check each change's head was asked for, and a
// merge hands the kernel that check, which it verifies on the exact head before it lands anything.
import { defineModule, text, type HostApi } from "@aidenhq/core-sdk";

const CHECK = "change";
const REPO = /^local\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
type Change = { number: number; head: string; base: string; state: string; branch: string; title: string };

function repoOf(a: unknown): string {
  const repo = isMap(a) ? text(a.repo) : "";
  if (!REPO.test(repo)) throw new Error("give repo as local/<name>");
  return repo;
}
function numberOf(a: unknown): number {
  const n = isMap(a) ? a.number : undefined;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw new Error("give the change's number");
  return n;
}
const change = (v: unknown): Change => {
  if (!isMap(v) || typeof v.number !== "number" || typeof v.head !== "string") throw new Error("the kernel did not answer with a change");
  return { number: v.number, head: v.head, base: text(v.base), state: text(v.state), branch: text(v.branch), title: text(v.title) };
};
const url = (repo: string, n: number) => `codehost:${repo}/change/${n}`;

/** The change's head as it is now, with the check started for it (its id), if any. */
async function current(ctx: HostApi, repo: string, n: number): Promise<{ c: Change; check: string | undefined }> {
  const c = change(await ctx.host("codehost.local_read", { repo, number: n }));
  const row = await ctx.db.tx(async (tx) => (await tx.query("select check_id from changes where repo = $1 and number = $2 and head = $3", [repo, n, c.head])).rows[0]);
  return { c, check: typeof row?.check_id === "string" ? row.check_id : undefined };
}

export default defineModule({
  tools: {
    codehost_local: {
      async repo_create(a, ctx) {
        const repo = repoOf(a);
        const r = await ctx.host("codehost.local_create", { repo });
        return { repo, created: isMap(r) && r.created === true };
      },
      // The open change of the branch moves to its tip (or a new one opens), and the change check starts on that head.
      async change_open(a, ctx) {
        const repo = repoOf(a);
        const branch = isMap(a) ? text(a.branch) : "";
        const title = isMap(a) && typeof a.title === "string" ? a.title : undefined;
        const body = isMap(a) && typeof a.body === "string" ? a.body : undefined;
        const c = change(await ctx.host("codehost.local_open", { repo, branch, ...(title ? { title } : {}), ...(body ? { body } : {}) }));
        const started = await ctx.host("checks.run", { check: CHECK, repo, sha: c.head, spec: { base: c.base || c.head } });
        if (!isMap(started) || typeof started.id !== "string") throw new Error("the kernel did not start the change's check");
        await ctx.db.tx((tx) =>
          tx.query("insert into changes (repo, number, head, check_id) values ($1, $2, $3, $4) on conflict (repo, number, head) do update set check_id = excluded.check_id", [repo, c.number, c.head, started.id]),
        );
        return { change: url(repo, c.number), number: c.number, head: c.head, check: started.id };
      },
      async change_state(a, ctx) {
        const repo = repoOf(a);
        const { c, check } = await current(ctx, repo, numberOf(a));
        const view = check ? await ctx.host("checks.result", { id: check }) : undefined;
        const receipt = isMap(view) && isMap(view.receipt) ? view.receipt : undefined;
        const checks = !check ? "not started: open the change again" : receipt ? `${text(receipt.verdict)}: ${text(receipt.summary).slice(0, 300)}` : isMap(view) && view.state === "exited" ? "ended with no result: open the change again" : "running";
        return { change: url(repo, c.number), state: c.state, head: c.head, base: c.base, branch: c.branch, title: c.title, checks };
      },
      // Lands the change at the head asked for: the kernel refuses unless it is still the change's head and its change check
      // passed there, verified on its receipt.
      async change_merge(a, ctx) {
        const repo = repoOf(a);
        const head = isMap(a) ? text(a.head) : "";
        if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("give head: the full sha of the head to merge (change_state gives it)");
        const { c, check } = await current(ctx, repo, numberOf(a));
        if (c.state !== "open") throw new Error(`${url(repo, c.number)} is ${c.state}`);
        if (c.head !== head) throw new Error(`${url(repo, c.number)} moved since it was asked for (head-moved): it is ${c.head.slice(0, 12)} now`);
        if (!check) throw new Error(`checks-not-green: no change check was started on ${c.head.slice(0, 12)}; open the change again`);
        const r = await ctx.host("codehost.local_merge", { repo, number: c.number, head: c.head, check: CHECK, id: check });
        return { change: url(repo, c.number), merged: isMap(r) ? text(r.sha) : "" };
      },
    },
  },
});
