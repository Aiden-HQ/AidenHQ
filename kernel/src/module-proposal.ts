// propose_module's gate (owner MCP, docs/design/build-in-claude.md): the owner's own Claude proposes a local module as a bounded
// set of text files. Checked here before anything is written, once: the board only forwards. The files become one commit on the
// instance's main and one kernel.apply card (settings-change.ts proposeModule); nothing about the module is trusted until it compiles.
import { createHash } from "node:crypto";
import { MODULE_FILE } from "../sdk/src/instance-paths.ts";
import { maskSecrets } from "./mask-secrets.ts";

export class ProposalRefused extends Error { status = 422; }
const refuse = (msg: string): never => {
  throw new ProposalRefused(msg);
};

/** The code hosts' own bounds (an apply: 200 files, 1 MB a file) held under the owner MCP's 1 MB request. */
const PROPOSAL_LIMITS = { files: 200, file: 400_000, total: 800_000, plan: 8_000 };
const MODULE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const BASE = /^[0-9a-f]{40}$/;
const APP_PATH = /^(?!.*(^|\/)\.{1,2}(\/|$))(?!\.git(\/|$))[\w.-]+(\/[\w.-]+)*$/;
/** Text only: no NUL or other control characters but tab, newline and carriage return. */
const TEXT = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/;

export type Proposal = { name: string; base: string; files: Record<string, string>; plan: string; appFiles?: Record<string, string>; appDelete?: string[]; appBase?: string };

/** The proposal as sent, or why not. Paths are relative to `modules/<name>/`; every one must be a file an apply may land. */
export function checkProposal(b: unknown): Proposal {
  const p = (b ?? {}) as Record<string, unknown>;
  const name = typeof p.name === "string" && MODULE_NAME.test(p.name) ? p.name : refuse("name: lowercase letters, digits and hyphens, at most 41 characters");
  const base = typeof p.base === "string" && BASE.test(p.base) ? p.base : refuse("base: the 40-character commit build_guide named as the instance's main");
  const plan = typeof p.plan === "string" && p.plan.trim() && p.plan.length <= PROPOSAL_LIMITS.plan && TEXT.test(p.plan) ? p.plan : refuse(`plan: one page of text, at most ${PROPOSAL_LIMITS.plan} characters`);
  if (maskSecrets(plan) !== plan) refuse("plan: holds what looks like a credential: the plan is written into the module and shown on the card");
  const files = p.files && typeof p.files === "object" && !Array.isArray(p.files) ? (p.files as Record<string, unknown>) : refuse("files: a map of path (relative to the module's folder) to text");
  const paths = Object.keys(files);
  if (!paths.length || paths.length > PROPOSAL_LIMITS.files) refuse(`files: one to ${PROPOSAL_LIMITS.files} files`);
  let total = 0;
  for (const rel of paths) {
    const text = files[rel];
    // Absolute paths, `..`, a hidden or `node_modules`/`dist` segment all fail the one rule an apply lands files by.
    if (rel.includes("\\") || rel.startsWith("/") || !MODULE_FILE.test(`modules/${name}/${rel}`)) refuse(`${rel.slice(0, 120)}: not a file of a module (a relative path of plain names; no hidden file, node_modules or dist)`);
    if (typeof text !== "string" || !TEXT.test(text)) return refuse(`${rel}: text only (a binary file can't be proposed)`);
    if (text.length > PROPOSAL_LIMITS.file) refuse(`${rel}: over ${PROPOSAL_LIMITS.file} characters`);
    total += text.length;
    // Secrets go through the board's secret fields; one in code would sit in git and in every checkout.
    if (maskSecrets(text) !== text) refuse(`${rel}: holds what looks like a credential. Keep secrets out of code: the module declares a secret by name and the owner sets its value on the board`);
  }
  if (total > PROPOSAL_LIMITS.total) refuse(`files: ${total} characters in all, over ${PROPOSAL_LIMITS.total}`);
  // An app's code (its own repository, which github.publish_app writes): any path a repo may hold, text only, no credential.
  let appFiles: Record<string, string> | undefined;
  let appDelete: string[] | undefined;
  let appBase: string | undefined;
  if (p.app_delete !== undefined) {
    appDelete = Array.isArray(p.app_delete) && p.app_delete.length <= PROPOSAL_LIMITS.files && p.app_delete.every((x) => typeof x === "string" && APP_PATH.test(x) && x.length <= 300) ? (p.app_delete as string[]) : refuse(`app_delete: up to ${PROPOSAL_LIMITS.files} paths in the app's repository`);
  }
  if (p.app_base !== undefined) appBase = typeof p.app_base === "string" && BASE.test(p.app_base) ? p.app_base : refuse("app_base: the 40-character head commit of the app's repository you read");
  if ((appDelete || appBase) && p.app_files === undefined) p.app_files = {};
  if (p.app_files !== undefined) {
    const af = p.app_files && typeof p.app_files === "object" && !Array.isArray(p.app_files) ? (p.app_files as Record<string, unknown>) : refuse("app_files: a map of path (in the app's repository) to text");
    const apaths = Object.keys(af);
    if ((!apaths.length && !appDelete?.length) || apaths.length > PROPOSAL_LIMITS.files) refuse(`app_files: one to ${PROPOSAL_LIMITS.files} files (or app_delete paths)`);
    let atotal = 0;
    for (const rel of apaths) {
      const text = af[rel];
      if (rel.includes("\\") || rel.length > 300 || !APP_PATH.test(rel)) refuse(`app_files ${rel.slice(0, 120)}: not a file path of a repository (a relative path of plain names; no .git, no .. segments)`);
      if (/(^|\/)\.(env|npmrc|netrc)/.test(rel)) refuse(`app_files ${rel}: a file that holds secrets is never proposed`);
      if (typeof text !== "string" || !TEXT.test(text)) return refuse(`app_files ${rel}: text only`);
      if (text.length > PROPOSAL_LIMITS.file) refuse(`app_files ${rel}: over ${PROPOSAL_LIMITS.file} characters`);
      if (maskSecrets(text) !== text) refuse(`app_files ${rel}: holds what looks like a credential`);
      atotal += text.length;
    }
    if (atotal > PROPOSAL_LIMITS.total) refuse(`app_files: ${atotal} characters in all, over ${PROPOSAL_LIMITS.total}`);
    appFiles = af as Record<string, string>;
  }
  if (typeof files["module.yaml"] !== "string") refuse("files: a module has a module.yaml");
  return { name, base, plan, files: files as Record<string, string>, ...(appFiles ? { appFiles, ...(appDelete ? { appDelete } : {}), ...(appBase ? { appBase } : {}) } : {}) };
}

/** The proposal's identity: the same module, base, files and plan always give the same key (a retry), any change a new one (a refreshed base too: the commit must land on the main it names). */
export const proposalHash = (p: Proposal): string =>
  createHash("sha256").update(JSON.stringify([p.name, p.base, p.plan, Object.entries(p.files).sort(([a], [b]) => (a < b ? -1 : 1)), Object.entries(p.appFiles ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)), [...(p.appDelete ?? [])].sort(), p.appBase ?? null])).digest("hex");

/** One module's proposals are `module/<name>-<12 hex of its hash>` branches: the name is what a re-proposal supersedes by. */
export const branchOf = (name: string, hash: string) => `module/${name}-${hash.slice(0, 12)}`;
export const branchNameOf = (branch: string) => /^module\/([a-z0-9][a-z0-9-]*)-[0-9a-f]{12}$/.exec(branch)?.[1];
