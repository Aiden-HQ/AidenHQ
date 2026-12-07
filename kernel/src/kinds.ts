// The kernel's own write kinds: kernel.apply (a fleet apply: a commit landed on the instance repo and applied,
// with the module changes it brings; planned by apply-tier.ts) and kernel.fleet_op (the Fleet Steward's operations,
// fleet-ops.ts). Their args schemas are strict.
import type { Card } from "./records.ts";
import { FLEET_OP, FLEET_OP_KIND } from "./fleet-ops.ts";
import { LISTED_KIND, LISTED_KIND_DECL, SWITCH_KIND_DECL, SWITCH_TOOLS } from "./listed-connections.ts";
import type { Kind, Schema } from "./writes.ts";
import { NAME as RELEASE_NAME } from "../../scripts/compiler/release.ts";

/** The kind of a summoned teammate's reply in the conversation it was summoned into (summon.ts). */
export const SUMMON_REPLY = "conversation.reply";
const SHA: Schema = { type: "string", pattern: "^[0-9a-f]{40}$" };
// owner/name only: no `.git`, no trailing slash, no further path (repoKey canonicalises what reaches the same repo).
const NAME = "[\\w.-]+\\/(?![\\w.-]*\\.git(?:$|\\/))[\\w.-]*[\\w-]";
const REPO: Schema = { type: "string", pattern: `^${NAME}$` };
const REF: Schema = { type: "string", minLength: 1, maxLength: 200, pattern: "^[^\\s`]+$" };
const obj = (properties: Record<string, Schema>, required: string[]): Schema => ({ type: "object", additionalProperties: false, required, properties });

// authority: the module changes the apply brings, one line each (scripts/compiler/authority.ts), shown on the card; release:
// the release the owner's auto-updates ask for, set only by the planner on the updater's verified move (apply-tier.ts
// standingRelease); reapply: the updater reinstalling the pin already on main, which changes no file (apply-tier.ts).
const APPLY_ARGS = obj({
  repo: REPO, branch: REF, sha: SHA, files: { type: "array", minItems: 0, maxItems: 200, items: { type: "string", maxLength: 300 } },
  authority: { type: "array", minItems: 1, maxItems: 1000, items: { type: "string", maxLength: 4000, pattern: "^[^\\p{Cc}\\p{Cf}]+$" } },
  release: { type: "string", pattern: RELEASE_NAME.source },
  reapply: { type: "boolean" },
  retry: { type: "boolean" },
}, ["repo", "branch", "sha", "files"]);

/** An apply's card, from its validated args and the diff the planner computed (bound by its hash in the record's targets). */
export function applyCard(a: { repo: string; branch: string; sha: string; files: string[]; authority?: string[]; reapply?: boolean; retry?: boolean }, diff: string, line?: string): Card {
  const authority = a.authority?.length ? `\nModule changes:\n${a.authority.join("\n")}` : "";
  const identity = line ? `\n${line}` : "";
  if (a.reapply) return { target: `${a.repo} ${a.branch}`, sentence: `Re-apply the pin already on main (commit ${a.sha.slice(0, 12)}).`, changes: `Lands ${a.sha.slice(0, 12)} on ${a.repo}'s main and re-applies the live fleet: this host is not running the pin, so it installs it again. The commit changes no file.${authority}${identity}`, reads: "Nothing new.", cost: "No model cost; services restart.", details: diff };
  if (a.retry) return { target: `${a.repo} ${a.branch}`, sentence: `Apply ${a.sha.slice(0, 12)} again: its last apply was refused before anything switched.`, changes: `Re-applies the instance's main (commit ${a.sha.slice(0, 12)}, already on ${a.repo}) on the live fleet: its newest apply was refused at validation, so nothing was switched and the commit changes no file now.${authority}${identity}`, reads: "Nothing new.", cost: "No model cost; services restart.", details: diff };
  return { target: `${a.repo} ${a.branch}`, sentence: `Apply a change to the fleet's configuration (commit ${a.sha.slice(0, 12)}).`, changes: `Lands ${a.sha.slice(0, 12)} on ${a.repo}'s main and re-applies the live fleet. Files: ${a.files.join(", ")}${authority}${identity}`, reads: "Nothing new.", cost: "No model cost; services restart.", details: diff };
}

/**
 * The product and instance repositories (owner/name, AIDENHQ_PRODUCT_REPO, AIDENHQ_INSTANCE_REPO) and the agents orgs the
 * fleet's own repos live in: one per enabled code host (`agentsOrgs`: the GitHub agents org, and `local` with codehost-local);
 * `agentsOrg` alone is the GitHub-only shape.
 */
export type Repos = { product?: string; instance?: string; agentsOrg?: string; agentsOrgs?: string[] };
/** The org codehost-local owns: a change request there is `codehost:local/<name>/change/<n>`. */
export const LOCAL_ORG = "local";
/**
 * A repository as one key, however it is written: owner/name lower-cased, a trailing `.git` and slashes dropped; anything
 * else (more path, odd characters, nothing) is no repository (undefined). Every rule here compares only these keys.
 */
export function repoKey(v: unknown): string | undefined {
  const s = String(v ?? "").trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  return /^[\w.-]+\/[\w.-]+$/.test(s) && !/(^|\/)\.+($|\/)/.test(s) ? s : undefined;
}
/**
 * The kernel's roles: each opens one backplane route, a kernel check or, for kernel.apply, filing that kernel kind. `holder`:
 * a module's own token holds it (module.yaml roles.requests) or its agents do (the module requests it and an agent lists it
 * under roles). `product`: only the pinned product's modules may request it (scripts/compiler/capabilities.ts). No module
 * declares a kernel.* role or a role named after a write kind (compile refuses both). kernel.security-fixes marks the security
 * agent rather than opening anything: work rooted in it pushes and opens PRs only where the owner allowed (security-prs.ts).
 */
type KernelRole = { holder: "module" | "agent"; product?: true };
const M = (product?: true): KernelRole => ({ holder: "module", ...(product ? { product } : {}) });
const A = (product?: true): KernelRole => ({ holder: "agent", ...(product ? { product } : {}) });
export const KERNEL_ROLES: Record<string, KernelRole> = {
  "kernel.app-build": M(true), "kernel.app-principal": M(true), "kernel.apply": M(true), "kernel.attest-owner": M(true), "kernel.checks": M(true), "kernel.cp-read": M(), "kernel.events": M(),
  "kernel.facts": M(), "kernel.flow-read": M(), "kernel.grader": M(true), "kernel.jobs": M(true), "kernel.lane": M(true),
  "kernel.memory": M(), "kernel.notify": M(true), "kernel.owner-notice": M(), "kernel.routing": M(true), "kernel.settings": M(),
  "kernel.tasks": M(), "kernel.test-session": M(true), "kernel.wake": M(), "kernel.work-read": M(),
  "kernel.settle-route": M(true), "kernel.session": A(true), "kernel.platform-engineer": A(true), "kernel.architect": A(true), "kernel.fleet-admin": A(true),
  "kernel.fleet-audit": A(true), "kernel.fleet-settle": A(true), "kernel.routing-tuner": A(true), "kernel.librarian": A(true),
  "kernel.repo-checkout": A(true), "kernel.app-tester": A(true), "kernel.board-writer": A(), "kernel.fleet-read": A(), "kernel.ops-key": A(), "kernel.security-fixes": A(true),
  "kernel.researcher": A(true),
};

/** The kernel's kinds, beside the modules' compiled ones (config/kernel/writes.json). */
export const KERNEL_KINDS: Record<string, Kind> = {
  // An apply is always read by the reviewer first (floor 1): planned by the kernel (apply-tier.ts).
  "kernel.apply": { module: "kernel", floor: 1, tools: [], args: APPLY_ARGS },
  // The Fleet Steward's operations (fleet-ops.ts): filed through its tool, read by the AI reviewer first.
  [FLEET_OP]: FLEET_OP_KIND,
  // The owner's own change to a connection added from the form (listed-connections.ts): his save is his approval.
  [LISTED_KIND]: LISTED_KIND_DECL,
  // An agent's switch of a listed connection's tools (change_settings `connection_tools`): its card names each tool and class,
  // and its tier is the class's (listed-connections.ts switchTier), never owner-only.
  [SWITCH_TOOLS]: SWITCH_KIND_DECL,
  // A summoned teammate's reply in the owner's chat (summon.ts): planned and posted by the kernel, read by the AI reviewer first.
  [SUMMON_REPLY]: { module: "kernel", floor: 1, tools: ["conversation.conversation_reply"], args: obj({ text: { type: "string", minLength: 1, maxLength: 4000 } }, ["text"]) },
};
