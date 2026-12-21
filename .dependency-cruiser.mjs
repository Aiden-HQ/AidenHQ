// The repo's one boundary config, run by `bun run boundaries` (part of `bun run lint`) over `core/`: modules are
// `core/src/<mod>/` with one entry `core/src/<mod>/index.ts`; tests live in `core/test/`. Each comment names the fix.
// Architecture rules (which layer imports which) join this file as the components land.
// Product telemetry's contract and its examples are entries of their own: the private receiver and the distro's release gate
// import them alone, so they re-export nothing.
const entry = "^core/src/[^/]+/index\\.ts$|^core/src/kinds/telemetry(-examples)?\\.ts$"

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
      comment: "Keep reducers and kinds pure: move the I/O to the module's shell and pass its result in. The SDK's contract files (types and zod only) and its import-free repository parser may be read. [R:core.functional-core]",
      from: { path: "^core/src/(?:([^/]+)/decide[^/]*\\.ts|kinds/.+)$" },
      to: { pathNot: ["^core/src/kinds/[^/]+\\.ts$", "^core/src/$1/decide[^/]*\\.ts$", "node_modules/zod/", "^zod$", "^core/sdk/src/(?:source|module|manifest|repo-name|backoff|setting-checks)\\.ts$"], dependencyTypesNot: ["type-only"] },
    },
    {
      name: "pure-core-types",
      severity: "error",
      comment: "A reducer may name another module's types (`import type`), never import its code: move the I/O to the module's shell and pass its result in. [R:core.functional-core]",
      from: { path: "^core/src/(?:([^/]+)/decide[^/]*\\.ts|kinds/.+)$" },
      to: { dependencyTypes: ["type-only"], pathNot: ["^core/src/kinds/[^/]+\\.ts$", "^core/src/$1/decide[^/]*\\.ts$", "^core/launcher/protocol\\.ts$", "^core/sdk/src/(?:source|module|manifest|backoff|setting-checks)\\.ts$", "node_modules/zod/", "^zod$"] },
    },
    {
      name: "pure-loop",
      severity: "error",
      comment: "The loop's render, parse, decide and fence are pure: move the I/O to the loop's shell and pass its result in. [R:core.functional-core]",
      from: { path: "^core/src/loop/(?:render|parse|decide|fence)\\.ts$" },
      to: { pathNot: ["^core/src/kinds/[^/]+\\.ts$", "^core/src/loop/(?:render|parse|decide|fence)\\.ts$", "^core/sdk/src/fence\\.ts$", "^@aidenhq/core-sdk/fence$", "node_modules/zod/", "^zod$"] },
    },
    {
      name: "core-standalone",
      severity: "error",
      comment: "Nothing under core/ imports a path outside core/ (the new core ships as its own image): copy the helper into core/ with its tests.",
      from: { path: "^core/" },
      to: { dependencyTypes: ["local", "aliased"], pathNot: "^core/" },
    },
    {
      name: "updater-standalone",
      severity: "error",
      comment: "core/src/updater is the host updater, compiled on its own: it imports only zod, the Sigstore verifier (@sigstore/*, for signed release metadata), core/src/kinds, its own files, the launcher's computers-network script (embedded as text) and runtime built-ins. Take anything else through the Host port. [R:code.module-entries]",
      from: { path: "^core/src/updater/" },
      to: { dependencyTypesNot: ["core"], pathNot: ["^core/src/updater/", "^core/src/kinds/[^/]+\\.ts$", "^core/launcher/computer-net\\.sh$", "node_modules/zod/", "^zod$", "node_modules/@sigstore/", "^@sigstore/", "^bun:ffi$"] },
    },
    {
      name: "sdk-standalone",
      severity: "error",
      comment: "core/sdk is the MIT module SDK: it imports only zod and its own files, never core/src (AGPL). Move the shared part into core/sdk and import it from there. [R:core.modules-through-sdk]",
      from: { path: "^core/sdk/" },
      to: { path: "^core/(src|test|modules)/" },
    },
    {
      name: "modules-through-sdk",
      severity: "error",
      comment: "Import the SDK (@aidenhq/core-sdk) or move the shared part into core/sdk; a module's tests may use core/test. [R:core.modules-through-sdk]",
      from: { path: "^core/modules/[^/]+/", pathNot: "/test/" },
      to: { path: "^core/(src|test)/" },
    },
    {
      name: "core-not-modules",
      severity: "error",
      comment: "core/src never imports core/modules: a module's behaviour is a declaration or worker code the host loads, so move shared code into core/src or the module's own folder. Fix: delete the import. [R:design.generic-core]",
      from: { path: "^core/src/" },
      to: { path: "^core/modules/" },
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
      name: "writes-without-modhost",
      severity: "error",
      comment: "core/src/writes reaches the module host only through the ToolPorts and Executor the runtime injects: take the port as a dependency instead. [R:code.module-entries]",
      from: { path: "^core/src/writes/" },
      to: { path: "^core/src/modhost/" },
    },
    {
      name: "parts-opt-in",
      severity: "error",
      comment: "The runtime and the test fixture import the Board, apps and code parts, the sandbox and the loop as types only: a world composes the parts a test hands it (`parts: { board, apps, code }`, the loop as `loop`), and a value import here would make every flow depend on them again. [R:core.parts-opt-in]",
      from: { path: "^core/(src/runtime/index|test/fixture)\\.ts$" },
      to: { path: "^core/src/(board|apps|code|sandbox|loop)/", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "launcher-standalone",
      severity: "error",
      comment: "core/launcher is a separate process that keeps no state: it imports only its own files, zod and node:*. Pass what it needs over its HTTP API, and put shared shapes in core/launcher/protocol.ts. [R:core.sandbox-one-record]",
      from: { path: "^core/launcher/" },
      to: { pathNot: ["^core/launcher/", "node_modules/zod/", "^zod$", "^node:"], dependencyTypesNot: ["core"] },
    },
    {
      name: "runner-standalone",
      severity: "error",
      comment: "The in-box runner (core/image/runner) ships in the computer image: it imports only its own files, zod, node:* and core/launcher/protocol.ts. [R:core.sandbox-one-record]",
      from: { path: "^core/image/runner/" },
      to: { pathNot: ["^core/image/runner/", "^core/launcher/protocol\\.ts$", "node_modules/zod/", "^zod$", "^node:"], dependencyTypesNot: ["core"] },
    },
    {
      name: "sandbox-launcher-protocol-only",
      severity: "error",
      comment: "The kernel reaches the launcher only over its HTTP API: import core/launcher/protocol.ts, never another launcher file (the updater alone embeds computer-net.sh as text, to run it on the host; the hosted host, core/src/kube, runs the launcher itself as the launcher container does on a server). [R:core.sandbox-one-record]",
      from: { path: "^core/src/", pathNot: "^core/src/kube/" },
      to: { path: "^core/launcher/", pathNot: "^core/launcher/(protocol\\.ts|computer-net\\.sh)$" },
    },
    {
      name: "sandbox-above",
      severity: "error",
      comment: "Only loop and the composition (runtime and the parts it composes: code, apps, the Board's start) import the sandbox module (cancellation is level-triggered by its reconciler, not called from below): pass what the lower module needs in, or move the code. [R:code.module-entries]",
      from: { path: "^core/src/", pathNot: ["^core/src/(sandbox|loop|runtime|code|apps)/", "^core/src/board/(start|app-publish|build-kit)\\.ts$"] },
      to: { path: "^core/src/sandbox/" },
    },
    {
      name: "no-circular",
      severity: "error",
      comment: "Break the cycle: move the shared part into a third module both import, or pass it in as a parameter. [R:code.module-entries]",
      // The web's own component cycles and the ui-review engine's are the copied code's, judged by its own lint.
      from: { pathNot: "^core/(web|image/ui-review)/" },
      to: { circular: true },
    },
    {
      name: "tests-through-entries",
      severity: "error",
      comment: "A test imports a module only through its entry (core/src/<mod>/index.ts): test the behaviour the entry exposes. [R:code.tests-through-entries]",
      from: { path: "^core/(test|evals)/" },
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
    // swc reads type-only imports itself; `tsPreCompilationDeps` would need a TypeScript the tool supports (not 7.0).
    parser: "swc",
    doNotFollow: { path: "node_modules" },
    enhancedResolveOptions: { extensions: [".ts", ".tsx", ".js", ".mjs", ".json"] },
  },
}
