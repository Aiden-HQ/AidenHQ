import { realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";

// Bundles one module's worker entry into a single file, offline: `@aidenhq/core-sdk`, its `/official` subpath and `zod` resolve to
// the kernel's prebuilt SDK file (which re-exports the subpath), `node:` and `bun:` builtins stay external, and any other bare import needs the Bundler port (npm
// dependencies, phase 6), so it fails naming it. This file imports only builtins: a third-party build runs it as a
// script inside the sandbox, where no node_modules exist.
const NEEDS_BUNDLER = "needs the Bundler port";

export async function buildModule(o: { entry: string; root: string; sdk: string; out: string }): Promise<{ ok: true } | { ok: false; why: string }> {
  // Real paths on both sides: the bundler hands importers over resolved, symlinks included.
  const root = realpathSync(resolve(o.root));
  const inside = (p: string) => {
    const r = relative(root, p);
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
  };
  try {
    const r = await Bun.build({
      entrypoints: [resolve(root, o.entry)],
      target: "bun",
      format: "esm",
      throw: false,
      plugins: [
        {
          name: "aidenhq-module",
          setup(b) {
            b.onResolve({ filter: /.*/ }, (args) => {
              const spec = args.path;
              // The SDK re-exports its `z`, so a file shared with the module's own service (which has zod itself) bundles as it is.
              if (spec === "@aidenhq/core-sdk" || spec === "@aidenhq/core-sdk/official" || spec === "zod") return { path: o.sdk };
              if (/^(node|bun):/.test(spec) || builtinModules.includes(spec)) return { path: spec, external: true };
              if (spec.startsWith(".") || isAbsolute(spec)) {
                const to = resolve(dirname(args.importer), spec);
                const real = (() => {
                  try {
                    return realpathSync(to);
                  } catch {
                    // ignore: a missing file fails the build on its own, and must still be inside the folder.
                    return to;
                  }
                })();
                // The SDK file is the kernel's; everything else must be the module's own.
                if (args.importer === o.sdk || inside(real)) return undefined;
                throw new Error(`${spec} is outside the module's folder`);
              }
              if (args.importer === o.sdk) return undefined;
              throw new Error(`imports ${spec}: an npm dependency ${NEEDS_BUNDLER} (phase 6), which this build does not bind`);
            });
          },
        },
      ],
    });
    if (!r.success) return { ok: false, why: r.logs.map((l) => l.message).join("; ") || "the build failed" };
    const out = r.outputs[0];
    if (!out) return { ok: false, why: "the build produced nothing" };
    await Bun.write(o.out, out);
    return { ok: true };
  } catch (err) {
    return { ok: false, why: err instanceof Error ? err.message : String(err) };
  }
}

if (import.meta.main) {
  const [entry, root, sdk, out] = process.argv.slice(2);
  if (!entry || !root || !sdk || !out) throw new Error("usage: bundle.ts <entry> <root> <sdk> <out>");
  const r = await buildModule({ entry, root, sdk, out });
  if (!r.ok) {
    console.error(r.why);
    process.exit(1);
  }
}
