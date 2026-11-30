#!/usr/bin/env node
// Copies shared code into the services that use it. Each service is its own Docker build context, so it holds a
// byte-identical copy; scripts/test/shared.test.ts fails when one drifts (the official modules' under modules/ included).
// The caller check, the fence and the vendor kit (proxy, oauth, needs) are no longer copied: every service imports them from
// @aidenhq/sdk at an exact pin (kernel/sdk/README.md), but for the AI reviewer's service, whose eval runs from a bare snapshot.
// The files below are still copied: consumed outside a package that can install it, or not SDK code. Every other SDK module is
// imported from npm (a service's own package.json pins it exactly).
//   kernel/sdk/src/tools-client.ts   the box's one MCP client, in the agent-base image (lib/tools.ts: no install step beside the generated tool files)
//   kernel/sdk/src/reviewer.ts       the reviewer side of reviewer@1, in the reviewer module's service
//   kernel/sdk/src/instance-details.ts, pass-rule.ts  in the reviewer module's service (no install step: its eval runs from a bare snapshot)
//   kernel/sdk/src/tiers.ts          risk tiers, in code review's service (the compiler imports its config.ts), its recipe, the engineer image and the CI template (copied into app repos)
//   kernel/sdk/src/checks.ts         how check results are read, in the code host's merge gate (the kernel imports it from the checkout, which has no service install)
//   kernel/sdk/src/judge.ts          the judges' models and model call, in the reviewer's service
//   kernel/sdk/src/{responses,provider}.ts  the Responses reader and the provider's words, in the reviewer's service and the code-review recipe
//   services/shared/review-files.ts  the changed files as the reviewer reads them, in the reviewer module's service
//   kernel/sdk/src/event-send.ts     the one source-to-kernel event sender (batches, outbox flush, scope), in every source module
//                                    (src/aidenhq-sdk/) until the SDK version that exports it is published; then they import it
//   services/shared/reason-codes.ts  reason codes on approvals and refusals, in the board
//   services/shared/card-words.ts    a card's tier-rule, reviewer-code and cap words, in the board (the kernel imports the original)
//   services/shared/schedule.ts      the plain-English schedule parser, in the board (compile and the kernel import the original)
//   services/shared/url-setting.ts   the URL setting check, in the board (the compiler imports the original)
//   services/shared/number-setting.ts  a number setting's declared range, in the board (the compiler and kernel import the original)
//   modules/apps-platform/design-system/      the design system, in the app starter and the agent computers
//   modules/apps-platform/starter/      the app starter, in the agent computers (a whole folder: SHARED_DIRS)
//   modules/design/eval/                the UI review's regression set, in the agent computers (/opt/aidenhq/design-eval)
//   kernel/sdk/src/{types,engine-io,progress,model-text}.ts  the SDK's engine side, in every module with an sdk/ folder
//   modules/engine-opencode/{plugins.json,package.json,bun.lock,bunfig.toml}  opencode's curated, locked plugin set, in the session image
//   modules/github/checks/{tests,history}.sh  a change's tests, in codehost-local's `change` check job
//   modules/code-review/recipe/{brief,engines,deepsec,proc,review-checklist,scope,self-review}.ts  an Engineer's pre-publish review, in the engineer image
//   modules/ci/template/.github/{code-review,review-tools,review-checklist}.ts  the review core, in the code review recipe
//   node scripts/sync-shared.ts
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The canonicals and their copies under `root` (a product checkout). The whole-tree entries depend on which modules are
 * materialised there, so it is computed per root: the product's own, or a scratch checkout at a new modules pin.
 */
export function sharedCopies(root = repo) {
  const files = {
  // The reviewer's fence stays a copy: its eval runs as a check job from a bare read-only snapshot of the subject commit (no
  // node_modules, no registry), so its service can't import @aidenhq/sdk from npm.
  "kernel/sdk/src/fence.ts": ["modules/ai-reviewer/service/src/aidenhq-sdk/fence.ts"],
  // The module MCP endpoint (tools and a Fleet page view): ship's, the Maintainer's and code review's.
  "modules/ship/service/src/mcp.ts": ["modules/maintainer/service/src/mcp.ts", "modules/code-review/service/src/mcp.ts", "modules/sessions/service/src/mcp.ts", "modules/design/service/src/mcp.ts", "modules/server-manager/service/src/mcp.ts", "modules/aria/service/src/mcp.ts", "modules/intake/service/src/mcp.ts"],
  // The Fleet pages' shared kit (the common styles and bridge script), inlined into each module's page.html when it is served (mcp.ts pageHtml).
  ...Object.fromEntries(["page-kit.css", "page-kit.js"].map((f) => [`services/shared/${f}`, [`modules/ship/service/src/${f}`, `modules/maintainer/service/src/${f}`, `modules/code-review/service/src/${f}`, `modules/design/service/src/${f}`, `modules/server-manager/service/src/${f}`, `modules/aria/service/src/${f}`, `modules/intake/service/src/${f}`]])),
  // The box's one MCP client (code mode): the agent-base image's /opt/aidenhq/lib/tools.ts, which the in-box `aidenhq` CLI and a
  // session's generated tool files import (the ui-review engine imports @aidenhq/sdk/tools-client).
  "kernel/sdk/src/tools-client.ts": ["services/computer/images/agent-base/lib/tools.ts"],
  // The one way a source sends its events to the kernel's log, copied until @aidenhq/sdk exports it in a published version.
  "kernel/sdk/src/event-send.ts": ["modules/github/service/src", "modules/slack/connections/slack-live/src", "modules/telegram/connections/telegram-live/src", "modules/whatsapp/connections/whatsapp-live/src", "modules/google/connections/google-workspace-mcp/src", "modules/apps-platform/apps-mcp/src", "modules/intake/service/src"].map((d) => `${d}/aidenhq-sdk/event-send.ts`),
  // The event selector, copied the same way: Intake's rules match items with the kernel's own matcher.
  "kernel/sdk/src/selector.ts": ["modules/intake/service/src/aidenhq-sdk/selector.ts"],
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
  // recipe (no install step; the engineer image's self-review runs it); the CI template classifies an app repo's PR itself.
  "kernel/sdk/src/tiers.ts": ["modules/code-review/service/src/aidenhq-sdk/tiers.ts", "modules/code-review/recipe/tiers.ts", "services/computer/images/engineer/code-review/tiers.ts", "modules/ci/template/.github/tiers.ts"],
  // The judges' shared library (design §4.4): the reviewer and the grader keep their own contracts and credentials.
  "kernel/sdk/src/judge.ts": ["modules/ai-reviewer/service/src/aidenhq-sdk/judge.ts"],
  // The one Responses reader and the provider's words (roles, error kinds): every other first-party model caller imports @aidenhq/sdk.
  ...Object.fromEntries(["responses.ts", "provider.ts"].map((f) => [`kernel/sdk/src/${f}`, [
    "modules/ai-reviewer/service/src/aidenhq-sdk/" + f,
    // A check recipe's folder is flat (compile reads regular files only) and its job runs with no node_modules, so the planner's copies sit beside plan.ts.
    "modules/code-review/recipe/" + f,
  ]])),
  // The changed files' shaping: the code host's plan shapes them for the reviewer, which (and its eval) reads this copy.
  "services/shared/review-files.ts": ["modules/ai-reviewer/service/src/review-files.ts", "modules/github/service/src/review-files.ts"],
  // The reliability checklist's matcher: the CI template's (MIT), used by its code review and by the AI reviewer.
  "modules/ci/template/.github/review-checklist.ts": ["modules/code-review/recipe/review-checklist.ts"],
  // The review core (the CI reviewer's codex runner, its brief and parse, and its read-only repo tools): CI's code-review job
  // and the code review module's recipe run the same code (canonical in the CI template, MIT, copied as is into app repos).
  ...Object.fromEntries(["code-review.ts", "review-tools.ts"].map((f) => [`modules/ci/template/.github/${f}`, [`modules/code-review/recipe/${f}`]])),
  "services/shared/reason-codes.ts": ["services/board/src/reason-codes.ts"],
  "services/shared/card-words.ts": ["services/board/src/card-words.ts"],
  // The plain-English schedule parser: compile and the kernel's change check import the original; the board holds a copy (its server and web).
  "services/shared/schedule.ts": ["services/board/src/schedule.ts"],
  "services/shared/url-setting.ts": ["services/board/src/url-setting.ts"],
  // A number setting's declared range (min, max, whole, exclusiveMin): compile, the board and the kernel's change check.
  "services/shared/number-setting.ts": ["services/board/src/number-setting.ts"],
  // A teammate's name and kit face: one rule for compile, the board and the kernel (docs/configuration.md "teammate").
  "services/shared/teammate-name.ts": ["services/board/src/teammate-name.ts"],
  "services/shared/face-kit.ts": ["services/board/src/face-kit.ts"],
  // The task a delegation was asked to be filed under when the control plane placed it elsewhere (Paperclip's agent
  // task-tree cap): the kernel's delegator, notices and dispatch read it, and the task tools group siblings by it.
  "services/shared/requested-parent.ts": ["modules/tasks/connections/tasks-mcp/src/requested-parent.ts", "modules/dispatch/service/src/requested-parent.ts", "modules/grading/service/src/requested-parent.ts"],
  // The supply-chain checks, version picker and image scan, for app repos (the app CI template is copied into each as it is).
  "scripts/supply-chain/best-version.ts": ["modules/ci/template/.github/supply-chain/best-version.ts", "modules/engineering/skills/supply-chain/best-version.ts", "modules/github/service/src/best-version.ts"],
  "scripts/supply-chain/pins.ts": ["modules/ci/template/.github/supply-chain/pins.ts"],
  "scripts/supply-chain/npm-age.ts": ["modules/ci/template/.github/supply-chain/npm-age.ts"],
  "scripts/supply-chain/image-scan.ts": ["modules/ci/template/.github/supply-chain/image-scan.ts"],
  // An Engineer's review of its own change before it publishes (self-review.ts) runs the check's codex-native engine and brief from the
  // engineer image: its context is its own folder, so it holds the copy (/opt/aidenhq/code-review).
  ...Object.fromEntries(["brief.ts", "engines.ts", "deepsec.ts", "proc.ts", "review-checklist.ts", "scope.ts", "self-review.ts"].map((f) => [`modules/code-review/recipe/${f}`, [`services/computer/images/engineer/code-review/${f}`]])),
  // The design system: the app starter vendors its theme (tokens.css, shadcn.css), and the agent computers carry it all at
  // /opt/aidenhq/design-system. components.css and kit.js are the deprecated plain-CSS kit (its README).
  ...Object.fromEntries(
    ["tokens.css", "shadcn.css", "components.css", "kit.js", "guidelines.md", "review-checklist.md", "README.md", "LICENSE"].map((f) => [
      `modules/apps-platform/design-system/${f}`,
      [...(f === "tokens.css" || f === "shadcn.css" ? [`modules/apps-platform/starter/src/styles/${f}`] : []), `services/computer/images/agent-base/design-system/${f}`],
    ]),
  ),
  // The theme presets (one file each): an app imports the one it picks; the starter's catalog imports them all.
  ...Object.fromEntries(
    readdirSync(join(root, "modules/apps-platform/design-system/presets")).map((f) => [
      `modules/apps-platform/design-system/presets/${f}`,
      [`modules/apps-platform/starter/src/styles/presets/${f}`, `services/computer/images/agent-base/design-system/presets/${f}`],
    ]),
  ),
  // opencode's curated plugin set: the session image installs exactly this list (its build context is the image folder).
  // Its package.json and bun.lock pin the plugins' whole tree: the image runs `bun install --frozen-lockfile` on them.
  "modules/engine-opencode/plugins.json": ["services/computer/images/session/plugins.json"],
  "modules/engine-opencode/package.json": ["services/computer/images/session/package.json"],
  "modules/engine-opencode/bun.lock": ["services/computer/images/session/bun.lock"],
  "modules/engine-opencode/bunfig.toml": ["services/computer/images/session/bunfig.toml"],
  // The SDK's engine side (A9: no npm package yet): a copy in every module that has an sdk/ folder, so an engine runs from its
  // module folder alone (in a job's sandbox or a computer box). A new module adds the folder; nothing here changes.
  ...Object.fromEntries(
    ["types.ts", "engine-io.ts", "progress.ts", "model-text.ts"].map((f) => [
      `kernel/sdk/src/${f}`,
      readdirSync(join(root, "modules"), { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(root, "modules", d.name, "sdk"))).map((d) => `modules/${d.name}/sdk/${f}`),
    ]),
  ),
  };

  // Whole folders, copied after the files above (so a folder's copy carries what was synced into it). Each copy is replaced
  // every time; node_modules and dist are never copied.
  const dirs = {
    // The app starter, so the UI/UX Designer, the UI Reviewer and Engineers in agent computers scaffold from /opt/aidenhq/app-starter.
    "modules/apps-platform/starter": ["services/computer/images/agent-base/app-starter"],
    // The UI review's regression set, so the UI Reviewer runs `node /opt/aidenhq/design-eval/run.ts <suite>` in its computer.
    "modules/design/eval": ["services/computer/images/agent-base/design-eval"],
  };
  return { files, dirs };
}

export const { files: SHARED, dirs: SHARED_DIRS } = sharedCopies(repo);
const SKIP = new Set(["node_modules", "dist"]);

/** Files under a folder, relative and sorted, without node_modules and dist. */
export function listFiles(dir: string, sub = ""): string[] {
  return readdirSync(join(dir, sub), { withFileTypes: true })
    .filter((e) => !SKIP.has(e.name))
    .flatMap((e) => (e.isDirectory() ? listFiles(dir, join(sub, e.name)) : [join(sub, e.name)]))
    .sort();
}

/** Copy every canonical to its places under `root`; returns how many files were written. */
export function syncShared(root = repo, copies = sharedCopies(root)) {
  let n = 0;
  for (const [canonical, places] of Object.entries(copies.files))
    for (const c of places) (mkdirSync(dirname(join(root, c)), { recursive: true }), copyFileSync(join(root, canonical), join(root, c)), n++);
  for (const [canonical, places] of Object.entries(copies.dirs))
    for (const c of places) {
      rmSync(join(root, c), { recursive: true, force: true });
      for (const f of listFiles(join(root, canonical))) {
        mkdirSync(dirname(join(root, c, f)), { recursive: true });
        copyFileSync(join(root, canonical, f), join(root, c, f));
        n++;
      }
    }
  return n;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const n = syncShared();
  console.log(`copied ${Object.keys(SHARED).length} shared files and ${Object.keys(SHARED_DIRS).length} folders to ${n} places`);
}
