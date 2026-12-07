import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CheckResult } from "../../launcher/protocol.ts";
import { SandboxId, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { queuedExpiryMs } from "./decide.ts";
import { SHA } from "./git.ts";
import { Receipt } from "./receipts.ts";

// Check runs: a module's recipe over a snapshot of `repo@sha`, in a credential-free box (no `.git`, no token, no model), on
// the launcher like any sandbox. `runCheck` records the intent; the reconciler launches it, and its exit transaction stores
// the `CheckResult` and the signed receipt and appends `check.finished`. A check has no wait: callers read `checkResult`.
//
// The caller's contract (phase 3b's module host, the only caller): the recipe, its folder and `hash` are the installed
// module's own (never the request's or the snapshot's), `run` is that recipe's name, the repo is one the asking module may
// read, and `images` is an official module's power (the box then reads an SBOM of every running image). The receipt signs
// what this records, so it is only as true as these.

const Recipe = z
  .object({
    command: z.array(z.string()).min(1),
    timeoutMs: z.number().int().positive(),
    readOnly: z.boolean(),
    // The recipe and its files, as legacy hashes them: the receipt binds it.
    hash: z.string().min(1),
    images: z.literal(true).optional(),
  })
  .strict();
export const CheckSpec = z
  .object({
    module: z.string().min(1),
    recipe: Recipe,
    repo: z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/, "owner/name"),
    sha: z.string().regex(SHA, "a full commit sha"),
    run: z.string().min(1).max(100),
    judge: z.string().min(1).nullable(),
    policy: z.string().min(1).nullable(),
  })
  .strict();
export type CheckSpec = z.infer<typeof CheckSpec>;
// `judgeDir`: the installed module's folder laid read-only at /aidenhq-judge (the recipe's own files), copied when asked.
export type CheckRequest = {
  ws: WorkspaceId;
  module: string;
  recipe: z.infer<typeof Recipe> & { judgeDir?: string };
  repo: string;
  sha: string;
  run: string;
  judge?: string;
  policy?: string;
};

export async function runCheck(store: Store, b: CheckRequest, now = new Date()): Promise<SandboxId> {
  const { judgeDir, ...recipe } = b.recipe;
  const spec = CheckSpec.parse({ module: b.module, recipe, repo: b.repo, sha: b.sha, run: b.run, judge: b.judge ?? null, policy: b.policy ?? null });
  const judge = judgeDir ? await packJudge(judgeDir) : null;
  // A fresh id per request (the nonce): asking again runs it again.
  const digest = createHash("sha256").update(JSON.stringify([spec.module, spec.recipe, spec.repo, spec.sha, randomUUID()])).digest("hex");
  const id = SandboxId.parse(`chk_${digest.slice(0, 32)}`);
  // The launcher kills the run at its own limit; the row's deadline also covers the time it may wait for a computer.
  const deadline = new Date(now.getTime() + queuedExpiryMs + spec.recipe.timeoutMs);
  await store.tx(async (tx) => {
    await tx.query("insert into core.sandboxes (workspace_id, id, kind, spec, deadline_at, judge) values ($1, $2, 'check', $3, $4, $5)", [b.ws, id, JSON.stringify(spec), deadline, judge]);
    await tx.query("select pg_notify('sandbox', $1)", [id]);
  });
  return id;
}

export type CheckView = { state: string; result: CheckResult | null; receipt: Receipt | null };

// A check's state, its completion record (`result.result` is the exact text the receipt's `result` hash covers) and its
// receipt: null until it exits, and for a run that was lost or that the kernel stopped.
export async function checkResult(tx: Tx, ws: WorkspaceId, id: SandboxId): Promise<CheckView | undefined> {
  const { rows } = await tx.query("select state, result, receipt from core.sandboxes where workspace_id = $1 and id = $2 and kind = 'check'", [ws, id]);
  const r = rows[0];
  if (!r) return undefined;
  const result = CheckResult.safeParse(r.result);
  return { state: z.string().parse(r.state), result: result.success ? result.data : null, receipt: r.receipt ? Receipt.parse(r.receipt) : null };
}

// The recipe's folder as a tar of `judge/`: regular files and folders only (a link is never followed).
async function packJudge(dir: string): Promise<Buffer> {
  const root = mkdtempSync(join(tmpdir(), "ahq-judge-"));
  try {
    cpSync(dir, join(root, "judge"), { recursive: true, filter: (src) => !lstatSync(src).isSymbolicLink() });
    const p = Bun.spawn(["tar", "-cf", "-", "-C", root, "judge"], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", COPYFILE_DISABLE: "1" } });
    const [bytes, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`the recipe's folder could not be packed: ${err.trim().slice(0, 300)}`);
    return Buffer.from(bytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
