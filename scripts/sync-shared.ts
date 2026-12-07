#!/usr/bin/env node
// Copies shared code into the services that use it. Each service is its own Docker build context, so it holds a
// byte-identical copy; scripts/lint/cross-file.ts (`bun run lint`) fails when one drifts (the official modules' under modules/ included).
// The caller check, the fence and the vendor kit (proxy, oauth, needs) are no longer copied: every service imports them from
// @aidenhq/sdk at an exact pin (kernel/sdk/README.md), but for the AI reviewer's service, whose eval runs from a bare snapshot.
// The files below are still copied: consumed outside a package that can install it, or not SDK code. Every other SDK module is
// imported from npm (a service's own package.json pins it exactly).
// The board, the module MCP endpoint and its page kit, the schedule parser, the setting checks and requested-parent are imported from
// npm too (the kernel and compile import kernel/sdk/src by path).
//   kernel/sdk/src/tools-client.ts   the box's one MCP client, in the computer image (lib/tools.ts: no install step beside the generated tool files)
//   kernel/sdk/src/reviewer.ts       the reviewer side of reviewer@1, in the reviewer module's service
//   kernel/sdk/src/instance-details.ts, pass-rule.ts  in the reviewer module's service (no install step: its eval runs from a bare snapshot)
//   kernel/sdk/src/tools-client.ts   the box's one MCP client: also in code review's recipe (the computer image builds from that folder)
//   kernel/sdk/src/tiers.ts          risk tiers, in code review's service (the compiler imports its config.ts), its recipe and the CI template (copied into app repos)
//   kernel/sdk/src/checks.ts         how check results are read, in the code host's merge gate (the kernel imports it from the checkout, which has no service install)
//   kernel/sdk/src/judge.ts          the judges' models and model call, in the reviewer's service
//   kernel/sdk/src/{responses,provider}.ts  the Responses reader and the provider's words, in the reviewer's service and the code-review recipe
//   core/modules/code-review/recipe/{responses,provider}.ts  the new core's copies, in the approval judge's recipe folder (a box sees only its own module's folder)
//   services/shared/review-files.ts  the changed files as the reviewer reads them, in the reviewer module's service
//   kernel/sdk/src/{types,engine-io,progress,model-text}.ts  the SDK's engine side, in every module with an sdk/ folder
//   kernel/sdk/src/ingress-capture.ts  the cutover's ingress tap, in each push transport's service
//   modules/engine-opencode/{plugins.json,package.json,bun.lock,bunfig.toml}  opencode's curated, locked plugin set, in the computer image
//   modules/github/checks/{tests,history}.sh  a change's tests, in codehost-local's `change` check job
//   node scripts/sync-shared.ts
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The canonicals and their copies under `root` (a product checkout). The whole-tree entries depend on which modules are
 * materialised there, so it is computed per root: the product's own, or a scratch checkout at a new modules pin.
 */
function sharedCopies(root = repo) {
  const files = {
  // The secret detector: the board masks what the owner types before it posts it (its own build context, so kernel/src is not importable).
  "kernel/src/mask-secrets.ts": ["services/board/src/mask-secrets.ts"],
  // An agent's routing text rule: compile and the kernel import it by path, the board holds a copy (its build context can't import kernel/src).
  "kernel/src/agent-text.ts": ["services/board/src/agent-text.ts"],
  // The reviewer's fence stays a copy: its eval runs as a check job from a bare read-only snapshot of the subject commit (no
  // node_modules, no registry), so its service can't import @aidenhq/sdk from npm.
  "kernel/sdk/src/fence.ts": ["modules/ai-reviewer/service/src/aidenhq-sdk/fence.ts"],
  // The box's one MCP client (code mode): the computer image's /opt/aidenhq/lib/tools.ts, which the in-box `aidenhq` CLI and a
  // session's generated tool files import (the ui-review engine imports @aidenhq/sdk/tools-client). The Engineer's self-review (recipe/self-review.ts)
  // asks code review for the gate's combos through it.
  "kernel/sdk/src/tools-client.ts": ["services/computer/image/lib/tools.ts", "modules/code-review/recipe/tools-client.ts"],
  // A change's tests (the secret scan, supply chain, lint, tests and build), run the same for a change request on this server.
  ...Object.fromEntries(["tests.sh", "history.sh"].map((f) => [`modules/github/checks/${f}`, [`modules/codehost-local/checks/${f}`]])),
  // How GitHub check results are read: the merge gate, which the kernel imports (through codehost-local) from the checkout with no service install.
  "kernel/sdk/src/checks.ts": ["modules/github/service/src/aidenhq-sdk/checks.ts"],
  // The reviewer side of reviewer@1, in the reviewer module's service (its own Docker build context).
  "kernel/sdk/src/reviewer.ts": ["modules/ai-reviewer/service/src/aidenhq-sdk/reviewer.ts"],
  // The instance-details scan: the reviewer's code check (the code-review service imports @aidenhq/sdk/instance-details).
  "kernel/sdk/src/instance-details.ts": ["modules/ai-reviewer/service/src/aidenhq-sdk/instance-details.ts"],
  // The eval's pass rule: the kernel's check job and the reviewer's own eval script apply this one copy.
  "kernel/sdk/src/pass-rule.ts": ["modules/ai-reviewer/service/src/aidenhq-sdk/pass-rule.ts"],
  // Risk tiers: code review's service (the compiler and the kernel import its config.ts from the checkout, which has no service install) and its
  // recipe (no install step; the computer image builds from that folder); the CI template classifies an app repo's PR itself.
  "kernel/sdk/src/tiers.ts": ["modules/code-review/service/src/aidenhq-sdk/tiers.ts", "modules/code-review/recipe/tiers.ts"],
  // The judges' shared library: the reviewer and the grader keep their own contracts and credentials.
  "kernel/sdk/src/judge.ts": ["modules/ai-reviewer/service/src/aidenhq-sdk/judge.ts"],
  // The one Responses reader and the provider's words (roles, error kinds): every other first-party model caller imports @aidenhq/sdk.
  ...Object.fromEntries(["responses.ts", "provider.ts"].map((f) => [`kernel/sdk/src/${f}`, [
    "modules/ai-reviewer/service/src/aidenhq-sdk/" + f,
    // A check recipe's folder is flat (compile reads regular files only) and its job runs with no node_modules, so the planner's copies sit beside plan.ts.
    "modules/code-review/recipe/" + f,
  ]])),
  // The new core's check recipes run from their own folder alone (no imports across modules, no node_modules): the approval judge's
  // copies of code review's Responses reader and provider words sit beside judge.ts.
  ...Object.fromEntries(["responses.ts", "provider.ts"].map((f) => [`core/modules/code-review/recipe/${f}`, [`core/modules/approval-carry/recipe/${f}`]])),
  // The cutover's ingress tap, in each push transport (their services pin @aidenhq/sdk from npm, so a copy reaches them in the PR that adds it).
  "kernel/sdk/src/ingress-capture.ts": ["modules/slack/connections/slack-live/src/ingress-capture.ts", "modules/telegram/connections/telegram-live/src/ingress-capture.ts", "modules/channel-telegram/connections/telegram/src/ingress-capture.ts", "modules/whatsapp/connections/whatsapp-live/src/ingress-capture.ts", "modules/primer/connections/primer-mcp/src/ingress-capture.ts"],
  // Where a named_host sign-in returns on a board at an IP: the proxies that check that redirect (the board and the Slack app that lists it import it from the SDK; so does Caddy's site).
  "kernel/sdk/src/vendor/signin-host.ts": ["modules/hubspot/connections/hubspot-mcp/src/signin-host.ts", "modules/slack/connections/slack-mcp/src/signin-host.ts"],
  // The public product issue's owner-data scrub: the kernel rewrites a legacy report before the reviewer reads it, github-mcp
  // files it and the core GitHub module files it in the new core, all with one copy so no two can drift apart.
  "kernel/src/public-issue-scrub.ts": ["modules/github/connections/github-mcp/src/public-issue-scrub.ts", "core/modules/github/src/public-issue-scrub.ts"],
  // The changed files' shaping: the code host's plan shapes them for the reviewer, which (and its eval) reads this copy.
  "services/shared/review-files.ts": ["modules/ai-reviewer/service/src/review-files.ts", "modules/github/service/src/review-files.ts"],
  // The app CI template (the workflow and the supply-chain checks every app repo starts from) in the new core: the module carries its own copy, so it stands once the legacy tree is gone.
  ...Object.fromEntries(
    (existsSync(join(root, "modules/ci/template")) ? readdirSync(join(root, "modules/ci/template"), { recursive: true, withFileTypes: true }) : [])
      .filter((d) => d.isFile())
      .map((d) => relative(root, join(d.parentPath, d.name)))
      .map((f) => [f, [`core/${f}`]]),
  ),
  // The version picker (canonical in the app CI template, with the supply-chain checks): the engineering skill and the code host run the same file.
  "modules/ci/template/.github/supply-chain/best-version.ts": ["modules/engineering/skills/supply-chain/best-version.ts", "modules/github/service/src/best-version.ts", "core/modules/engineering/skills/supply-chain/best-version.ts", "core/modules/ci/template/.github/supply-chain/best-version.ts"],
  // The engineering rules every agent reads, in the standards skill (agents in other repositories have no product checkout). The only copies of rule text outside docs/conventions-*.md (the design rules write-code cites apply in every repository); the rule-ids check skips them.
  // write-code carries them too: an agent granted write-code only through an instance override still gets the rules it cites.
  ...Object.fromEntries(["code", "design"].map((p) => [`docs/conventions-${p}.md`, ["engineering-standards", "write-code"].map((s) => `modules/engineering/skills/${s}/references/conventions-${p}.md`)])),
  // A stored login's bounded vocabulary (spellings, unwrapping): the kernel's session check reads it by path, and the sign-in
  // job's request guard ships in the computer image (its own build context, so it holds a copy).
  "core/src/text/hidden.ts": ["core/image/ui-review/hidden.ts"],
  // The core's own rules, for agents working on core/ (the standards skill's references).
  "docs/conventions-core.md": ["modules/engineering/skills/engineering-standards/references/conventions-core.md", "core/modules/engineering/skills/engineering-standards/references/conventions-core.md"],
  // The host's daily kernel updates: legacy setup installs ops/vm's, the new core's updater carries this copy (embedded in its binary).
  "ops/vm/kernel-updates.sh": ["core/src/updater/kernel-updates.sh"],
  // opencode's curated plugin set: the computer image installs exactly this list (its build context is the image folder).
  // Its package.json and bun.lock pin the plugins' whole tree: the image runs `bun install --frozen-lockfile` on them.
  "modules/engine-opencode/plugins.json": ["services/computer/image/opencode/plugins.json"],
  "modules/engine-opencode/package.json": ["services/computer/image/opencode/package.json"],
  "modules/engine-opencode/bun.lock": ["services/computer/image/opencode/bun.lock"],
  "modules/engine-opencode/bunfig.toml": ["services/computer/image/opencode/bunfig.toml"],
  // The SDK's engine side (A9: no npm package yet): a copy in every module that has an sdk/ folder, so an engine runs from its
  // module folder alone (in a job's sandbox or a computer box). A new module adds the folder; nothing here changes.
  ...Object.fromEntries(
    ["types.ts", "engine-io.ts", "progress.ts", "model-text.ts"].map((f) => [
      `kernel/sdk/src/${f}`,
      readdirSync(join(root, "modules"), { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(root, "modules", d.name, "sdk"))).map((d) => `modules/${d.name}/sdk/${f}`),
    ]),
  ),
  };

  return { files };
}

export const { files: SHARED } = sharedCopies(repo);
const SKIP = new Set(["node_modules", "dist"]);

/** Files under a folder, relative and sorted, without node_modules and dist. */
export function listFiles(dir: string, sub = ""): string[] {
  return readdirSync(join(dir, sub), { withFileTypes: true })
    .filter((e) => !SKIP.has(e.name))
    .flatMap((e) => (e.isDirectory() ? listFiles(dir, join(sub, e.name)) : [join(sub, e.name)]))
    .sort();
}

/** Copy every canonical to its places under `root`; returns how many files were written. */
function syncShared(root = repo, copies = sharedCopies(root)) {
  let n = 0;
  for (const [canonical, places] of Object.entries(copies.files))
    for (const c of places) (mkdirSync(dirname(join(root, c)), { recursive: true }), copyFileSync(join(root, canonical), join(root, c)), n++);
  return n;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const n = syncShared();
  console.log(`copied ${Object.keys(SHARED).length} shared files to ${n} places`);
}
