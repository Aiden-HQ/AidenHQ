import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { exitCode, portModule, render } from "../src/cutover/port-module.ts";

// Ports legacy `modules/<m>/module.yaml` files to protocol 2 manifests under core/modules/<m>/ (the codemod itself is
// core/src/cutover/port-module.ts, which the cutover also runs on an instance's local modules). Usage:
//   bun core/scripts/port-module.ts <module>... [--all] [--check] [--force] [--root <checkout of the legacy branch>]
// Exit 0: ported, notes only. 1: a legacy key has no mapping (nothing written). 2: written, but steps remain for a person.
const args = Bun.argv.slice(2);
const at = args.indexOf("--root");
const root = at >= 0 ? resolve(args[at + 1] ?? ".") : resolve(import.meta.dir, "../..");
if (!existsSync(join(root, "modules"))) {
  console.error(`${root} has no legacy modules/ folder: pass --root <a checkout of the legacy branch>`);
  process.exit(1);
}
const named = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--root");
const modules = args.includes("--all") ? readdirSync(join(root, "modules")).filter((m) => existsSync(join(root, "modules", m, "module.yaml"))).sort() : named;
if (!modules.length) {
  console.error("name the module(s) to port, or pass --all: bun core/scripts/port-module.ts <module>... [--check] [--force] [--root <checkout>]");
  process.exit(1);
}
// The manifest goes into this checkout's core/modules/<m>/, whichever checkout --root reads.
const product = resolve(import.meta.dir, "../..");
const results = modules.map((m) => portModule({ root, module: m, out: join(product, "core/modules", m), check: args.includes("--check"), force: args.includes("--force") }));
for (const r of results) console.log(render(r));
process.exit(exitCode(results));
