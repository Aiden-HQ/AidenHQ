// The gate image copies only what its Dockerfile lists, and the image scan's exceptions are met by the repository's own Dockerfiles.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check as test, assert, read, root } from "./lib.ts";
import { bases, meets, readExceptions } from "../../modules/ci/template/.github/supply-chain/image-scan.ts";

test("the image ships every file the gate imports at runtime (main.ts's own imports included)", () => {
  // The gate runs the TypeScript directly: a module main.ts imports that the Dockerfile's COPY list omits is an image that
  // exits on start with ERR_MODULE_NOT_FOUND, taking ordinary app access down with it.
  const dir = fileURLToPath(new URL("modules/apps-platform/gate/", root));
  const dockerfile = readFileSync(join(dir, "Dockerfile"), "utf8");
  const copied = new Set((dockerfile.match(/^COPY\s+([^\n]+?)\s+\.\/?$/gm) ?? []).flatMap((l) => l.trim().split(/\s+/).slice(1, -1)));
  const seen = new Set<string>(), queue = ["main.ts", "gate.ts"];
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    const src = readFileSync(join(dir, f), "utf8");
    for (const m of src.matchAll(/from\s+"(\.\/[^"]+)"/g)) queue.push(m[1]!.replace(/^\.\//, ""));
  }
  for (const f of seen) assert.ok(copied.has(f), `${f} is imported at runtime but the Dockerfile doesn't copy it`);
});

test("the repository's own Dockerfiles meet the image-scan exceptions that name them", () => {
  // The front door's own Dockerfile must hold its exception: the scan reads the base's package database.
  const df = read("services/caddy/Dockerfile");
  const caddy = readExceptions(read(".github/image-scan-exceptions.yaml")).filter((e) => e.image === "caddy" && e.path === "/lib/apk/db/installed");
  assert.equal(caddy.length, 1);
  assert.ok(bases(df).uses.some((u) => meets(caddy[0]!, u)), "services/caddy/Dockerfile satisfies the caddy RUN apk upgrade exception");
  // The repository's own cadvisor Dockerfile satisfies it: only libpfm's three files and the binaries leave upstream.
  const cadvisor = readExceptions(read(".github/image-scan-exceptions.yaml")).filter((e) => e.image === "ghcr.io/google/cadvisor" && e.path === "/lib/apk/db/installed");
  assert.equal(cadvisor.length, 1);
  assert.ok(bases(read("modules/monitoring/cadvisor/Dockerfile")).uses.some((u) => meets(cadvisor[0]!, u)),
    "modules/monitoring/cadvisor/Dockerfile satisfies the cadvisor build-stage exception");
});
