// Source patterns the Oxlint rules cannot express: nothing reads the Claude login. (The UTC rules, [R:safety.utc-times], are
// lint/aidenhq-plugin.mjs's no-host-* rules.)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { check as test, assert } from "./lib.ts";
import { repo } from "../sync-shared.ts";

// Nothing reads the Claude login: code mounts the owner's login for the CLI and never opens the file itself. The image's build
// check (core/image/claude-check.ts) only writes a canary file of that name to prove the CLI never sends it.
const LOGIN_CANARY = new Set(["core/image/claude-check.ts"]);
test("no code reads the Claude login", () => {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(join(repo, dir))) {
      if (n === "node_modules" || n.startsWith(".") || n === "test") continue;
      const p = `${dir}/${n}`;
      if (statSync(join(repo, p)).isDirectory()) walk(p);
      else if (!LOGIN_CANARY.has(p) && /\.(ts|mjs|js|sh)$/.test(n) && /(readFile|createReadStream|\bcat\b|\bcp\b)[^\n]*\.credentials\.json/.test(readFileSync(join(repo, p), "utf8"))) hits.push(p);
    }
  };
  walk("core");
  assert.deepEqual(hits, []);
});
