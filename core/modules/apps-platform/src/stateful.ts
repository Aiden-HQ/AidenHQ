import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { AppName } from "./util.ts";

// A stateful app's deploy: `app_deploy_stateful` is a destructive write, so the AI reviewer decides
// it, and this module's `hook:args` pins what it reads: the exact commit and the change since the one running now. A change that touches
// a migration or schema file says so. The rest is the same deploy (`deploy.ts`), told it is the reviewed one.

const Args = z.looseObject({ name: AppName, sha: z.string().regex(/^[0-9a-f]{7,40}$/).optional() });
const Change = z.object({ sha: z.string(), stateful: z.boolean(), diff: z.string(), truncated: z.boolean(), subject: z.string() });
// Control and format characters out of a line the author wrote, the card's one line of their words.
const oneLine = (s: string, max: number) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** A diff that touches a migration, .sql or schema file (file names from `diff --git` headers only, which a hunk can't forge). */
const touchesMigrations = (diff: string) => diff.split("\n").some((l) => l.startsWith("diff --git ") && /migrat|\.sql\b|schema/i.test(l));

/** What runs now, as a review reads the change from it: the serving generation (`gen` 0: none) and the commit to diff from (its own,
 *  else the newest healthy one's: a digest-pinned image has none). A reviewed deploy runs only while `gen` is still the same (deploy.ts). */
export async function running(ctx: HostApi, name: string): Promise<{ gen: number; sha: string | null; healthy: boolean }> {
  const s = await ctx.host("apps.status", { name }).catch(() => null);
  const now = z.object({ gen: z.number(), healthy: z.boolean().optional() }).safeParse(s);
  const serving = now.success ? (await ctx.db.query("select sha from deploys where app = $1 and gen = $2", [name, now.data.gen])).rows[0] : undefined;
  const healthy = (await ctx.db.query("select gen, sha from deploys where app = $1 and state = 'healthy' order by gen desc limit 1", [name])).rows[0];
  const gen = now.success && serving ? now.data.gen : healthy ? Number(healthy.gen) : 0;
  if (now.success && typeof serving?.sha === "string") return { gen, sha: serving.sha, healthy: now.data.healthy === true };
  const last = (await ctx.db.query("select sha from deploys where app = $1 and state = 'healthy' and sha is not null order by gen desc limit 1", [name])).rows[0];
  return { gen, sha: typeof last?.sha === "string" ? last.sha : null, healthy: false };
}

export async function statefulArgs(input: unknown, ctx: HostApi): Promise<{ refuse: string } | { args: unknown } | undefined> {
  const c = z.object({ connection: z.string(), tool: z.string(), args: z.unknown() }).safeParse(input);
  if (!c.success || c.data.connection !== "apps" || c.data.tool !== "app_deploy_stateful") return undefined;
  const p = Args.safeParse(c.data.args);
  if (!p.success) return { refuse: `app_deploy_stateful: ${p.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}` };
  try {
    const now = await running(ctx, p.data.name);
    const got = Change.parse(await ctx.host("apps.change", { name: p.data.name, ...(p.data.sha ? { sha: p.data.sha } : {}), ...(now.sha ? { from: now.sha } : {}) }));
    if (!got.stateful) return { refuse: `${p.data.name} is not stateful: deploy it with app_deploy` };
    // Already running and healthy: nothing to file.
    if (now.sha === got.sha && now.healthy) return { refuse: `${p.data.name} already runs ${got.sha.slice(0, 12)} and is healthy: nothing to deploy` };
    if (got.truncated) return { refuse: `the change to ${p.data.name} since its running commit is too large (or couldn't be read) to review; deploy it in smaller steps, or try again` };
    // The pinned commit, and what the reviewer reads: the diff, a migration labelled as one, the commit's own subject line (the author's words).
    return {
      args: {
        ...p.data,
        sha: got.sha,
        migration: touchesMigrations(got.diff),
        changes_since: now.sha ?? null,
        reviewed_from_generation: now.gen,
        diff: got.diff || "(none in the app's directory: a redeploy of its last healthy commit, or a commit that changed only other files)",
        commit_subject_written_by_the_app_author: oneLine(got.subject, 120),
      },
    };
  } catch (err) {
    return { refuse: err instanceof Error ? err.message : String(err) };
  }
}
