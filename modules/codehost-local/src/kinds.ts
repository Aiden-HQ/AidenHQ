// codehost-local's write kinds: `codehost-local.{push,pr,merge,close,create_repo}`, the same actions codehost-github declares, each with its args schema,
// floor and card. They belong to the module holding the `codehost` role for the org `local` (module.yaml `provides`); the executor is this module's own, in
// the kernel's process (src/host.ts `executor`), so nothing here touches GitHub or a token. The floors are codehost-github's: every kind files at 0 and plan.ts
// raises what it must; a `local/*` merge is Tier 1 `local-merge` (modules/github/service/src/plan.ts mergeParts), so the AI reviewer still reads its diff.
import type { Kind } from "../../../kernel/src/writes.ts";

type Schema = Record<string, unknown>;
const obj = (properties: Record<string, Schema>, required: string[]): Schema => ({ type: "object", additionalProperties: false, required, properties });
const REPO = { type: "string", pattern: "^local/[\\w.-]+$" };
const BRANCHES = obj({
  workspace: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9]*-[0-9]+$" },
  only: { type: "array", minItems: 1, maxItems: 30, items: obj({ repo: REPO, branch: { type: "string", minLength: 1, maxLength: 200, pattern: "^[\\w./-]+$" }, sha: { type: "string", pattern: "^[0-9a-f]{40}$" } }, ["repo", "branch", "sha"]) },
  // `body` is optional: `aidenhq publish` without --body-file names no body, and an open change keeps its description.
  text: obj({ title: { type: "string", maxLength: 300 }, body: { type: "string", maxLength: 60000 } }, ["title"]),
}, ["workspace", "only"]);
const CHANGES = (head: boolean) => obj({ prs: { type: "array", minItems: 1, maxItems: 30, items: obj({ repo: REPO, number: { type: "integer", minimum: 1 }, ...(head ? { head: { type: "string", pattern: "^[0-9a-f]{40}$" } } : {}) }, head ? ["repo", "number", "head"] : ["repo", "number"]) } }, ["prs"]);
const CARD = { target: "{{target}}", sentence: "{{sentence}}", details: "{{diff}}" };

export const LOCAL_ACTIONS: { action: "push" | "pr" | "merge" | "close" | "create_repo"; args: Schema }[] = [
  { action: "push", args: BRANCHES },
  { action: "pr", args: BRANCHES },
  { action: "merge", args: CHANGES(true) },
  { action: "close", args: CHANGES(false) },
  { action: "create_repo", args: obj({ repo: { type: "string", pattern: "^local/[a-z][a-z0-9-]{0,62}$" } }, ["repo"]) },
];

/**
 * The kinds the kernel registers for codehost-local, by kind id. The kernel calls `host.ts`'s plan and execute directly (kernel/src/writes.ts `inProcess`).
 * `module: "codehost-local"` routes a `codehost.<action>` naming a `local/*` repo here (kernel/src/codehost.ts `routeKind`) and grants an Engineer job the kinds it may ask for (kernel/src/admission.ts CODEHOSTS).
 */
export function localKinds(): Record<string, Kind> {
  return Object.fromEntries(LOCAL_ACTIONS.map(({ action, args }) => [
    `codehost-local.${action}`,
    { module: "codehost-local", floor: 0, tools: [], args, card: CARD } as Kind,
  ]));
}

export const LOCAL_KINDS: Record<string, Kind> = localKinds();
