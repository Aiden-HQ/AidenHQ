import { z } from "zod";

// The one contract shared by the kernel, the launcher and the in-box runner. Every body that crosses a process boundary
// is parsed with one of these schemas; the types are derived from them.

export const SandboxKind = z.enum(["session", "check", "build", "claude"]);
export type SandboxKind = z.infer<typeof SandboxKind>;

export const RunId = z.string().regex(/^[a-z0-9_-]{1,64}$/, "a run id is 1-64 of [a-z0-9_-]");

export const Limits = z.object({ memoryMb: z.number().int().positive(), cpus: z.number().positive(), pids: z.number().int().positive() }).strict();
export type Limits = z.infer<typeof Limits>;

export const EvidenceName = z.enum(["typecheck", "test", "screenshots"]);
export type EvidenceName = z.infer<typeof EvidenceName>;

// A repo's `.aidenhq/computer.yaml`. Strict, so an unknown key fails loudly with the key named.
export const ComputerYaml = z
  .object({
    setup: z.string().min(1).optional(),
    cache_key: z.array(z.string().min(1)).optional(),
    services: z.array(z.object({ name: z.string().min(1), start: z.string().min(1), ready: z.string().min(1) }).strict()).optional(),
    evidence: z
      .object({
        typecheck: z.string().min(1).optional(),
        test: z.string().min(1).optional(),
        app: z.object({ start: z.string().min(1), url: z.string().min(1), pages: z.array(z.string()).min(1) }).strict().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ComputerYaml = z.infer<typeof ComputerYaml>;

// Every evidence name the declaration has. The caller never narrows it.
export const declaredEvidence = (c: ComputerYaml): EvidenceName[] => {
  const e = c.evidence ?? {};
  return EvidenceName.options.filter((n) => (n === "screenshots" ? e.app !== undefined : e[n] !== undefined));
};

const sha = z.string().regex(/^[0-9a-f]{40}$/, "a full commit sha");

// `session.json`, written by the launcher into the run's out folder and read by the runner.
export const SessionSpec = z
  .object({
    sandbox: RunId,
    repo: z.string().min(1),
    branch: z.string().min(1),
    base: sha,
    also: z.array(z.string().min(1)).max(3),
    prompt: z.string(),
    preamble: z.string(),
    // The launching agent's name, for the commit trailer: commits are never unattributed.
    agent: z.string().min(1),
    harness: z.enum(["codex", "claude"]),
    model: z.string().min(1),
    effort: z.string().min(1),
    models: z.array(z.string().min(1)).min(1),
    skills: z.array(z.string().min(1)),
    // Read at launch from the repo's default-branch head, never from the session's own tree.
    computer: ComputerYaml,
    computerFrom: sha,
    declared: z.array(EvidenceName),
    deadlineAt: z.iso.datetime(),
    resumeFrom: z.object({ sandbox: RunId, checkpoint: z.number().int().nonnegative() }).strict().optional(),
    kernelUrl: z.url(),
  })
  .strict()
  .refine((s) => [...s.declared].sort().join() === declaredEvidence(s.computer).sort().join(), {
    message: "declared must be every evidence name computer.yaml declares",
    path: ["declared"],
  });
export type SessionSpec = z.infer<typeof SessionSpec>;

export const LaunchSpec = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("session"),
      image: z.string().min(1),
      token: z.string().min(1),
      limits: Limits,
      deadlineAt: z.iso.datetime(),
      sessionJson: SessionSpec,
      volume: z.string().regex(/^ws-[0-9a-f]{12}$/).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("check"),
      image: z.string().min(1),
      command: z.array(z.string()).min(1),
      judge: z.string().min(1).optional(),
      timeoutMs: z.number().int().positive(),
      readOnly: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal("build"), builder: z.string().min(1), tag: z.string().min(1), timeoutMs: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal("claude"), image: z.string().min(1), limits: Limits }).strict(),
]);
export type LaunchSpec = z.infer<typeof LaunchSpec>;

export const PutRun = z.object({ gen: z.number().int().positive(), spec: LaunchSpec }).strict();
export type PutRun = z.infer<typeof PutRun>;

export const RunView = z
  .object({
    id: RunId,
    gen: z.number().int().positive(),
    state: z.enum(["running", "exited", "missing"]),
    exitCode: z.number().int().nullable(),
    oom: z.boolean(),
    hasResult: z.boolean(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .strict();
export type RunView = z.infer<typeof RunView>;

export const Evidence = z
  .object({
    name: EvidenceName,
    command: z.string(),
    at: z.string(),
    exitCode: z.number().int(),
    ms: z.number().nonnegative(),
    output: z.string().max(64 * 1024),
    files: z.array(z.string()),
  })
  .strict();
export type Evidence = z.infer<typeof Evidence>;

// `result.json`, written by the runner on every exit path.
export const SessionResult = z
  .object({
    exit: z.enum(["done", "timeout", "harness_failed", "stopped"]),
    base: z.string(),
    head: z.string().nullable(),
    dirty: z.boolean(),
    commits: z.number().int().nonnegative(),
    diffstat: z.object({ files: z.number().int(), added: z.number().int(), removed: z.number().int() }).strict(),
    final: z.string(),
    evidence: z.array(Evidence),
    checkpoint: z.number().int().nonnegative(),
    harnessSession: z.string().nullable(),
    steered: z.array(z.string()),
    why: z.string().optional(),
  })
  .strict();
export type SessionResult = z.infer<typeof SessionResult>;

export const CheckResult = z
  .object({ exitCode: z.number().int().nullable(), timedOut: z.boolean(), verdict: z.unknown().nullable(), result: z.unknown().nullable(), log: z.string() })
  .strict();
export type CheckResult = z.infer<typeof CheckResult>;

export const BuildResult = z.object({ exitCode: z.number().int().nullable(), tag: z.string().nullable(), log: z.string() }).strict();
export type BuildResult = z.infer<typeof BuildResult>;

// One checkpoint's `manifest.json`.
export const CheckpointManifest = z
  .object({ n: z.number().int().nonnegative(), at: z.iso.datetime(), head: z.string(), base: z.string(), dirtyHash: z.string() })
  .strict();
export type CheckpointManifest = z.infer<typeof CheckpointManifest>;

// `GET /runs/:id/result`: the runner's result (sessions), the completion record (checks and builds), and the latest
// checkpoint the run left.
export const RunResult = z
  .object({ result: z.unknown().nullable(), checkpoint: CheckpointManifest.nullable() })
  .strict();
export type RunResult = z.infer<typeof RunResult>;

// What the launcher POSTs to the kernel's `/sandbox/hint` when a container dies: a hint to look now, never the record.
export const Hint = z.object({ id: RunId, gen: z.number().int().positive(), exitCode: z.number().int().nullable() }).strict();
export type Hint = z.infer<typeof Hint>;

// The largest request a box may send through the launcher to the kernel (a model call's whole conversation).
export const BOX_BODY_MAX = 32 * 1024 * 1024;

// Header names on the box route: the launcher's key proves the request came through the launcher.
export const LAUNCHER_HEADER = "x-aidenhq-launcher";
// Label names: the launcher's only memory.
export const LABEL = { sandbox: "aidenhq.sandbox", gen: "aidenhq.gen", kind: "aidenhq.kind" } as const;
export const containerName = (id: string, gen: number) => `aidenhq-sbx-${id}-g${gen}`;
