// deepsec's setup PR (legacy engine.ts `fileSetup`, `setupBranchOf`, the `setups` table). A deepsec run that set a repository up
// leaves the files deepsec means to be committed in its result's `setup`; they are asked for once as ONE setup PR through the
// github module's `pr_setup` (the code host adds only the allowlisted `.deepsec/` files the default branch lacks, on a new
// aidenhq/setup-<sha> branch, and closes an earlier setup PR; it never merges). A setup PR still open blocks a second request
// (unreadable counts as open); a refused one is asked again after a day, a lost one after an hour. Until the PR merges, a deepsec run scans with the
// branch's files (`pendingFiles`) instead of setting the repo up again.
import { text, type HostApi, isMap } from "@aidenhq/core-sdk";
import { NoRoom, readWithin } from "./room.ts";
import type { CallEffect } from "./status.ts";

/** The files a setup PR may add, as the code host allows them. */
const SETUP_PATH = /^\.deepsec\/(\.gitignore|deepsec\.config\.ts|generated-matchers\.ts|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|data\/[A-Za-z0-9_.-]+\/INFO\.md)$/;
/** The small files a check's spec carries (a json spec field holds 16 KB): its package.json and lockfile stay in the setup PR. */
const BOX_SETUP = /^\.deepsec\/(deepsec\.config\.ts|generated-matchers\.ts|data\/[A-Za-z0-9_.-]+\/INFO\.md)$/;
const SETUP_FILES_MAX = 16_000;
/** A setup PR refused is asked for again after this; one asked for and never answered (a worker that stopped), after the shorter lost wait. */
const SETUP_RETRY = "24 hours";
const SETUP_LOST = "1 hour";

const strings = (v: unknown): Record<string, string> => (isMap(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string")) : {});

/** The open setup PR the github module sees on the repo: its files, none when no setup PR is open, undefined when it can't be read. */
async function pending(ctx: HostApi, repo: string): Promise<{ number: number; files: Record<string, string> } | null | undefined> {
  try {
    const got = await readWithin(ctx, "reading a setup PR", () => ctx.tools.call("github", "setup_pending", { repo }));
    const res = isMap(got) && got.kind === "ok" ? got.result : undefined;
    if (!isMap(res) || !("pr" in res)) return undefined;
    return isMap(res.pr) ? { number: Number(res.pr.number), files: strings(res.pr.files) } : null;
  } catch (e) {
    // No room is not an unreadable setup PR: the pass stops here and the continuation reads it again.
    if (e instanceof NoRoom) throw e;
    // ignore: an unreadable setup PR reads as open, so a second one is not asked for
    return undefined;
  }
}

/**
 * What a deepsec run is handed besides the commit: the small files the setup PR was filed with, read from the request's own
 * row (a setup PR filed before this recorded them falls back to GitHub's), `{}` when none or they don't fit.
 */
export async function pendingFiles(ctx: HostApi, repo: string): Promise<string> {
  const row = (await ctx.db.query("select files from setups where repo = $1", [repo])).rows[0];
  const kept = strings(row?.files);
  const files = Object.keys(kept).length ? kept : (await pending(ctx, repo))?.files ?? {};
  const boxed = Object.fromEntries(Object.entries(files).filter(([path]) => BOX_SETUP.test(path)));
  return JSON.stringify(boxed).length <= SETUP_FILES_MAX ? JSON.stringify(boxed) : "{}";
}

/** The call a deepsec run's `setup` files owe: none unless the repo has no open setup PR and none was asked for lately; the slot is taken here, so a concurrent run asks no second PR. */
export async function setupCall(ctx: HostApi, repo: string, raw: unknown, position: string): Promise<CallEffect[]> {
  const files = Object.fromEntries(Object.entries(strings(raw)).filter(([p]) => SETUP_PATH.test(p)));
  if (!Object.keys(files).length || !position) return [];
  if ((await pending(ctx, repo)) !== null) return [];
  // The files are kept with the request, so a deepsec start after it reads them here instead of the setup PR's live read.
  const boxed = Object.fromEntries(Object.entries(files).filter(([path]) => BOX_SETUP.test(path)));
  const taken = await ctx.db.tx(async (tx) => {
    const r = await tx.query(
      `insert into setups (repo, answer, files) values ($1, 'asking', $2::jsonb)
       on conflict (repo) do update set asked_at = now(), answer = 'asking', files = $2::jsonb where setups.answer = 'delivered' or setups.asked_at < now() - interval '${SETUP_RETRY}' or (setups.answer = 'asking' and setups.asked_at < now() - interval '${SETUP_LOST}')`,
      [repo, JSON.stringify(boxed)],
    );
    return r.rowCount > 0;
  });
  if (!taken) return [];
  const title = `Set up deepsec for ${repo}`;
  const body = "deepsec set this repository up while scanning it. These are the files it means to be committed: its config, matchers, package and lockfile, and the repository summary. Nothing else is changed; review them like any change.";
  return [{ position, kind: "call", connection: "github", tool: "pr_setup", ref: `setup:${repo}`, args: { repo, files, title, body } }];
}

/** The kernel's word on a setup request: delivered, or the refusal kept so the next ask waits. */
export async function setupOutcome(ctx: HostApi, repo: string, b: Record<string, unknown>): Promise<void> {
  const answer = b.outcome === "delivered" ? "delivered" : `${text(b.outcome) || "failed"}: ${text(b.why).slice(0, 300)}`;
  // A request that never became a PR has no files to hand a later run.
  await ctx.db.tx((tx) => tx.query("update setups set answer = $2, files = case when $3 then files else null end where repo = $1", [repo, answer, b.outcome === "delivered"]));
}
