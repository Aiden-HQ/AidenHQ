// `bun run image`: builds the computer image from the repository root and tags it `aidenhq-computer:<content hash>`, the hash of
// every file the Dockerfile copies, so an unchanged image keeps its tag and layers.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
// What core/image/Dockerfile COPYs, as repository paths (services/computer/image holds the shared pieces until the cutover).
const INPUTS = [
  "core/image", "core/launcher/protocol.ts", "services/computer/image/ui-review", "services/computer/image/gitleaks", "services/computer/image/home",
  "services/computer/image/bin/sleep", "services/computer/image/bin/aidenhq-browse", "services/computer/image/uv.toml", "services/computer/image/pip.conf",
];

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).filter((n) => n !== "node_modules").sort().flatMap((n) => files(join(path, n)));
}

const hash = createHash("sha256");
for (const f of INPUTS.flatMap((i) => files(join(ROOT, i)))) hash.update(relative(ROOT, f)).update("\0").update(readFileSync(f)).update("\0");
const tag = `aidenhq-computer:${hash.digest("hex").slice(0, 12)}`;

const started = Date.now();
const build = Bun.spawn(["docker", "build", "-f", join(ROOT, "core/image/Dockerfile"), "-t", tag, ROOT], { stdout: "inherit", stderr: "inherit" });
if ((await build.exited) !== 0) process.exit(1);
console.log(`${tag} built in ${Math.round((Date.now() - started) / 1000)}s`);
