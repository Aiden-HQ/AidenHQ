// A local module's app (source: instance) never builds on the host: each built service runs the image the build box made from the
// exact instance commit (local-build.ts buildLocalImage), and without the box the deploy is refused before anything starts.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it } from "bun:test";
import { createEngine } from "../src/deploy.js";
import { parseApp } from "../src/registry.js";
import { openStore } from "../src/store.js";

const SHA = "a".repeat(40);
function engine(buildLocalImage?: (b: any) => Promise<string>) {
  const appsData = mkdtempSync(`${tmpdir()}/apps-`);
  // The checkout where the platform keeps it (policy.ts: build contexts are only paths inside it).
  const src = `${appsData}/.platform/echo-ui/src`;
  mkdirSync(src, { recursive: true });
  writeFileSync(`${src}/compose.yaml`, "services:\n  web:\n    build: .\n");
  const calls: string[][] = [];
  const e = createEngine({
    store: openStore(":memory:"), appsData, secretsDir: "/none", hostSecretsDir: "/none", identityKeysHostFile: "/none/keys.json", tailnetNode: () => true,
    exec: async (args) => { calls.push(args); return args.includes("config") ? JSON.stringify({ services: { web: { build: { context: src, dockerfile: "Dockerfile" } } } }) : ""; },
    checkout: async () => ({ sha: SHA, dir: src }),
    probe: async () => ({ ok: true, ms: 1 }),
    ...(buildLocalImage ? { buildLocalImage } : {}),
    sleep: async () => {},
  });
  return { e, appsData, calls };
}
const app = parseApp({ name: "echo-ui", repo: "acme/aidenhq-instance", owner: "a", description: "d", module: "echo", pin: SHA, source: "instance" });

it("an instance app's built service runs the box's image, never a host build", async () => {
  const seen: any[] = [];
  const { e, appsData, calls } = engine(async (b) => (seen.push(b), "aidenhq-local/app-echo-ui-web:0123456789abcdef"));
  expect((await e.deploy(app, { by: "t" })).status).toBe("healthy");
  expect(seen).toMatchObject([{ app: "echo-ui", service: "web", commit: SHA }]);
  const sb = JSON.parse(readFileSync(`${appsData}/.platform/echo-ui/compose.sandboxed.json`, "utf8"));
  expect(sb.services.web.build).toBeUndefined();
  expect([sb.services.web.image, sb.services.web.pull_policy]).toEqual(["aidenhq-local/app-echo-ui-web:0123456789abcdef", "never"]);
  expect(calls.some((c) => c.includes("up"))).toBe(true);
});

it("without the build box the deploy is refused before anything starts", async () => {
  const { e, calls } = engine();
  await expect(e.deploy(app, { by: "t" })).rejects.toThrow(/runs only in the build box/);
  expect(calls.some((c) => c.includes("up"))).toBe(false);
});
