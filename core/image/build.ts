// `bun run image`: builds the computer image from the repository root and tags it `aidenhq-computer:<content hash>`, the hash of
// every file the Dockerfile copies, so an unchanged image keeps its tag and layers.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
// What core/image/Dockerfile COPYs, as repository paths (core/image holds ui-review too).
const INPUTS = ["core/image", ".deepsec/package.json", ".deepsec/bun.lock", ".deepsec/bunfig.toml", "core/launcher/protocol.ts", "core/sdk/src/repo-name.ts", "core/modules/code-review/recipe", "core/modules/apps-platform/design-system", "core/modules/apps-platform/starter"];

// Install and build output and a local run's output: the image never carries them (Dockerfile.dockerignore).
const SKIP = new Set(["node_modules", "dist", ".aidenhq", "test-results"]);

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).filter((n) => !SKIP.has(n)).sort().flatMap((n) => files(join(path, n)));
}

const hash = createHash("sha256");
for (const f of INPUTS.flatMap((i) => files(join(ROOT, i)))) hash.update(relative(ROOT, f)).update("\0").update(readFileSync(f)).update("\0");
const tag = `aidenhq-computer:${hash.digest("hex").slice(0, 12)}`;

const started = Date.now();
const build = Bun.spawn(["docker", "build", "-f", join(ROOT, "core/image/Dockerfile"), "-t", tag, ROOT], { stdout: "inherit", stderr: "inherit" });
if ((await build.exited) !== 0) process.exit(1);
// The launcher passes no command, so the built image's default invocation must be the runner (the build checks it resolves).
const cmd = Bun.spawnSync(["docker", "image", "inspect", "--format", "{{json .Config.Cmd}}", tag]).stdout.toString().trim();
if (cmd !== '["aidenhq-session"]') {
  console.error(`${tag} runs ${cmd || "nothing"} by default, not aidenhq-session`);
  process.exit(1);
}
console.log(`${tag} built in ${Math.round((Date.now() - started) / 1000)}s`);
