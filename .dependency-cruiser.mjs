// The repo's one boundary config, run by `bun run boundaries` (part of `bun run lint`) over `core/`: modules are
// `core/src/<mod>/` with one entry `core/src/<mod>/index.ts`; tests live in `core/test/`. Each comment names the fix.
// Architecture rules (which layer imports which) join this file as the components land.
const entry = "^core/src/[^/]+/index\\.ts$"

/** @type {import("dependency-cruiser").IConfiguration} */
export default {
  forbidden: [
    {
      name: "entry-only",
      severity: "error",
      comment: "Import another module only through its entry (core/src/<mod>/index.ts): export what the caller needs from the entry, or move the code. [R:code.module-entries]",
      from: { path: "^core/src/([^/]+)/" },
      to: { path: "^core/src/([^/]+)/", pathNot: ["^core/src/$1/", entry] },
    },
    {
      name: "entry-only-from-root",
      severity: "error",
      comment: "Import a module only through its entry (core/src/<mod>/index.ts): export what the caller needs from the entry. [R:code.module-entries]",
      from: { path: "^core/src/[^/]+\\.ts$" },
      to: { path: "^core/src/[^/]+/", pathNot: entry },
    },
    {
      name: "pure-core",
      severity: "error",
      comment: "Keep reducers and kinds pure (they may use the SDK, which is pure by sdk-standalone): move the I/O to the module's shell and pass its result in. [R:core.functional-core]",
      from: { path: "^core/src/(?:([^/]+)/decide[^/]*\\.ts|kinds/.+)$" },
      to: { pathNot: ["^core/src/kinds/index\\.ts$", "^core/src/$1/decide[^/]*\\.ts$", "^core/sdk/src/", "^@aidenhq/core-sdk$", "node_modules/zod/", "^zod$"] },
    },
    {
      name: "pure-loop",
      severity: "error",
      comment: "The loop's render, parse, decide and fence are pure: move the I/O to the loop's shell and pass its result in. [R:core.functional-core]",
      from: { path: "^core/src/loop/(?:render|parse|decide|fence)\\.ts$" },
      to: { pathNot: ["^core/src/kinds/index\\.ts$", "^core/src/loop/(?:render|parse|decide|fence)\\.ts$", "node_modules/zod/", "^zod$"] },
    },
    {
      name: "core-standalone",
      severity: "error",
      comment: "Nothing under core/ imports a path outside core/ (the new core ships as its own image): copy the helper into core/ with its tests. [R:core.side-by-side]",
      from: { path: "^core/" },
      to: { dependencyTypes: ["local", "aliased"], pathNot: "^core/" },
    },
    {
      name: "sdk-standalone",
      severity: "error",
      comment: "core/sdk is the MIT module SDK: it imports only zod and its own files, never core/src (AGPL). Move the shared part into core/sdk and import it from there. [R:core.side-by-side]",
      from: { path: "^core/sdk/" },
      to: { path: "^core/(src|test|modules)/" },
    },
    {
      name: "proc-leaf",
      severity: "error",
      comment: "core/src/proc supervises processes and imports no other core module: pass what it needs in its spec. [R:code.module-entries]",
      from: { path: "^core/src/proc/" },
      to: { path: "^core/src/(?!proc/)" },
    },
    {
      name: "web-contract-only",
      severity: "error",
      comment: "core/web imports nothing from core/src except the Board contract: add the shape to core/src/board/contract.ts.",
      from: { path: "^core/web/" },
      to: { path: "^core/src/", pathNot: "^core/src/board/contract\\.ts$" },
    },
    {
      name: "web-contract-type-only",
      severity: "error",
      comment: "core/web imports the Board contract as types only, so no server code reaches the browser bundle: use `import type`.",
      from: { path: "^core/web/" },
      to: { path: "^core/src/board/contract\\.ts$", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "no-circular",
      severity: "error",
      comment: "Break the cycle: move the shared part into a third module both import, or pass it in as a parameter. [R:code.module-entries]",
      // The web's own component cycles are the copied legacy code's, judged by its own lint.
      from: { pathNot: "^core/web/" },
      to: { circular: true },
    },
    {
      name: "tests-through-entries",
      severity: "error",
      comment: "A test imports a module only through its entry (core/src/<mod>/index.ts): test the behaviour the entry exposes. [R:code.tests-through-entries]",
      from: { path: "^core/test/" },
      to: { path: "^core/src/", pathNot: entry },
    },
    {
      name: "no-prod-imports-test",
      severity: "error",
      comment: "Production code never imports from core/test/: move the shared helper into core/src/<mod>/ and export it from the entry. [R:code.tests-through-entries]",
      from: { path: "^core/src/" },
      to: { path: "^core/test/" },
    },
  ],
  options: {
    parser: "swc",
    tsPreCompilationDeps: true,
    doNotFollow: { path: "node_modules" },
    enhancedResolveOptions: { extensions: [".ts", ".tsx", ".js", ".mjs", ".json"] },
  },
}
