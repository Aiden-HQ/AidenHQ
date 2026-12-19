import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CheckResult } from "../../launcher/protocol.ts";
import { isRepo, Repo, SandboxId, type WorkspaceId } from "../kinds/index.ts";
import { CHECK_SPEC_KINDS, type CheckSpecKind } from "@aidenhq/core-sdk";
import { append } from "../events/index.ts";
import { envelopeUsd, reserveEnvelope, type LimitsOf } from "../policy/index.ts";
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

// How each spec field is written; `merge_base` is a commit of the repo, or a branch whose tip the
// kernel reads from the code host when it lays the check, and the kernel lays its merge base with the head.
// A branch name as git's ref rules take it (check-ref-format): no space, control character or ~^:?*[\\, no `..`, `@{`, `//` or
// `/.`, not starting with `-`, `/` or `.`, not ending with `/` or `.`, no component ending `.lock`.
const BRANCH = /^(?![-/.])(?!.*(?:\.\.|@\{|\/\/|\/\.|\.lock\/))(?!.*(?:\/|\.|\.lock)$)[^\x00-\x20\x7f~^:?*[\\]{1,250}$/u;
const isObject = (v: string) => {
  try {
    const j: unknown = JSON.parse(v);
    return typeof j === "object" && j !== null && !Array.isArray(j);
  } catch {
    return false;
  }
};
const SPEC_KINDS: Record<CheckSpecKind, (v: string) => boolean> = {
  sha: (v) => SHA.test(v),
  merge_base: (v) => SHA.test(v) || BRANCH.test(v),
  slug: isRepo,
  policy: (v) => /^[0-9a-f]{7,64}$/.test(v),
  dir: (v) => /^(\.|(?!.*(^|\/)\.\.(\/|$))[\w.-]+(\/[\w.-]+)*)$/.test(v),
  int: (v) => /^[1-9][0-9]{0,9}$/.test(v),
  usd: (v) => /^[0-9]{1,4}(\.[0-9]{1,4})?$/.test(v),
  text: (v) => /^[^\x00-\x08\x0b-\x1f\x7f]{0,2000}$/.test(v),
  json: (v) => v.length <= 16_384 && isObject(v),
  input: (v) => /^([0-9a-f]{64})?$/.test(v),
};
const Recipe = z
  .object({
    command: z.array(z.string()).min(1),
    timeoutMs: z.number().int().positive(),
    readOnly: z.boolean(),
    // The recipe and its files: the receipt binds it.
    hash: z.string().min(1),
    images: z.literal(true).optional(),
    // The shared check cache volume at /aidenhq-cache, for a check whose manifest opts in (`cache: true`).
    cache: z.literal(true).optional(),
    // A model credential for this check alone, billed to the check's own envelope.
    model: z.literal(true).optional(),
    // Each spec field's kind, as the recipe declares it; the box reads the values at $AIDENHQ_SPEC.
    kinds: z.record(z.string(), z.enum(CHECK_SPEC_KINDS)).optional(),
    // The `dir` field naming the folder the recipe runs in.
    cwdFrom: z.string().optional(),
  })
  .strict();
export const CheckSpec = z
  .object({
    module: z.string().min(1),
    recipe: Recipe,
    repo: Repo,
    sha: z.string().regex(SHA, "a full commit sha"),
    run: z.string().min(1).max(100),
    judge: z.string().min(1).nullable(),
    policy: z.string().min(1).nullable(),
    // The recipe's typed inputs: exactly its declared fields, each well-formed.
    spec: z.record(z.string(), z.string()).default({}),
  })
  .strict()
  .superRefine((s, ctx) => {
    const kinds = s.recipe.kinds ?? {};
    for (const [k, v] of Object.entries(s.spec)) {
      const kind = kinds[k];
      if (!kind || !SPEC_KINDS[kind](v)) ctx.addIssue({ code: "custom", path: ["spec", k], message: `spec.${k} isn't a ${s.run} check's (${Object.keys(kinds).join(", ") || "none"})` });
    }
    for (const k of Object.keys(kinds)) if (!(k in s.spec)) ctx.addIssue({ code: "custom", path: ["spec"], message: `a ${s.run} check's spec names ${k}` });
    // An input is a file at out/<field>, which the box's own out entries (its home, the kept file, the SBOM batch) already hold.
    for (const [k, kind] of Object.entries(kinds)) if (kind === "input" && ["home", "keep", "sbom"].includes(k)) ctx.addIssue({ code: "custom", path: ["recipe", "kinds", k], message: `${k} is a box path: name the input field otherwise` });
    const cwd = s.recipe.cwdFrom;
    if (cwd !== undefined && kinds[cwd] !== "dir") ctx.addIssue({ code: "custom", path: ["recipe", "cwdFrom"], message: "cwdFrom names a dir field" });
  });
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
  spec?: Record<string, string>;
  // The caller's stable key for this ask: asking again with it finds the same check instead of starting another.
  key?: string;
};

/** What a check's start says of it, for Flow's journeys (`check.started` is no module's subscription: only the Board reads it): who ran what on which commit, and the short plain values of its spec (a pull request's number, never its text). */
function startedBody(id: string, spec: z.infer<typeof CheckSpec>) {
  return { sandbox: id, module: spec.module, run: spec.run, repo: spec.repo, sha: spec.sha, spec: Object.fromEntries(Object.entries(spec.spec).filter(([, v]) => /^[\w.-]{1,16}$/.test(v))) };
}

// `limits`: a model check's envelope is reserved at the ask, so a check the install's limits refuse never queues.
export async function runCheck(store: Store, b: CheckRequest, o: { now?: Date; limits?: LimitsOf } = {}): Promise<SandboxId> {
  const now = o.now ?? new Date();
  const { judgeDir, ...recipe } = b.recipe;
  const spec = CheckSpec.parse({ module: b.module, recipe, repo: b.repo, sha: b.sha, run: b.run, judge: b.judge ?? null, policy: b.policy ?? null, spec: b.spec ?? {} });
  const judge = judgeDir ? await packJudge(judgeDir) : null;
  // A fresh id per request (the nonce): asking again runs it again; with a `key`, the id is the key's, so a replay finds the check.
  const digest = createHash("sha256").update(JSON.stringify(b.key === undefined ? [spec.module, spec.recipe, spec.repo, spec.sha, randomUUID()] : [b.ws, spec.module, "key", b.key])).digest("hex");
  const id = SandboxId.parse(`chk_${digest.slice(0, 32)}`);
  // The launcher kills the run at its own limit; the row's deadline also covers the time it may wait for a computer.
  const deadline = new Date(now.getTime() + queuedExpiryMs + spec.recipe.timeoutMs);
  await store.tx(async (tx) => {
    const added = await tx.query("insert into core.sandboxes (workspace_id, id, kind, spec, deadline_at, judge) values ($1, $2, 'check', $3, $4, $5) on conflict (id) do nothing returning id", [b.ws, id, JSON.stringify(spec), deadline, judge]);
    if (!added.rows.length) return;
    if (spec.recipe.model) {
      if (!o.limits) throw new Error("a model check needs the install's spend limits");
      const env = await reserveEnvelope(tx, { ws: b.ws, check: id }, `check:${spec.run}`, envelopeUsd, await o.limits(tx, b.ws));
      if ("kind" in env) throw new Error(`the check can't start: ${env.why}`);
      await tx.query("update core.sandboxes set envelope = $3 where workspace_id = $1 and id = $2", [b.ws, id, env.id]);
    }
    await append(tx, b.ws, { source: "core", sourceId: `check.started:${id}`, kind: "check.started", actor: { kind: "system" }, body: startedBody(id, spec) });
    await tx.query("select pg_notify('sandbox', $1)", [id]);
  });
  return id;
}

export type CheckView = { state: string; result: CheckResult | null; receipt: Receipt | null };

// A check's state, its completion record (`result.result` is the exact text the receipt's `result` hash covers) and its
// receipt: null until it exits, and for a run that was lost or that the kernel stopped.
// A check's kept file (/aidenhq-out/keep) is read whole up to here: the worker protocol caps one host reply at 16 MiB encoded.
export const KEPT_MAX = 16 * 1024 * 1024;

// A finished check's kept file as stored on its row before the run folder was purged (reconcile removeFinished), or none.
// The copy is readable as soon as it is committed, so a reader that loses the folder mid-read still finds it.
export async function storedKept(store: Store, ws: WorkspaceId, id: SandboxId): Promise<{ kept: Uint8Array | undefined } | undefined> {
  const { rows } = await store.pool.query("select kept from core.sandboxes where workspace_id = $1 and id = $2 and kind = 'check'", [ws, id]);
  if (!rows[0]) return undefined;
  const kept: unknown = rows[0].kept;
  return { kept: kept instanceof Uint8Array ? kept : undefined };
}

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
