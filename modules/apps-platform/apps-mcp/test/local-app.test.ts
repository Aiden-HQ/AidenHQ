// A local module's app (source: instance) never builds on the host: each built service runs the image the kernel built in a box
// from the exact instance commit (local-build.ts kernelBuilder), named by its folder in the instance; without one, refused.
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
    exec: async (args) => { calls.push(args); return args.includes("config") ? JSON.stringify({ services: { web: { build: { context: `${src}/modules/echo/ui`, dockerfile: "Dockerfile" } } } }) : ""; },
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
  expect(seen).toMatchObject([{ app: "echo-ui", service: "web", context: "modules/echo/ui", commit: SHA }]);
  const sb = JSON.parse(readFileSync(`${appsData}/.platform/echo-ui/compose.sandboxed.json`, "utf8"));
  expect(sb.services.web.build).toBeUndefined();
  expect([sb.services.web.image, sb.services.web.pull_policy]).toEqual(["aidenhq-local/app-echo-ui-web:0123456789abcdef", "never"]);
  expect(calls.some((c) => c.includes("up"))).toBe(true);
});

it("without the build box the deploy is refused before anything starts", async () => {
  const { e, calls } = engine();
  await expect(e.deploy(app, { by: "t" })).rejects.toThrow(/no build box to build it in/);
  expect(calls.some((c) => c.includes("up"))).toBe(false);
});

it("the kernel client sends the build and takes only a build-box tag back", async () => {
  const { kernelBuilder } = await import("../src/local-build.js");
  const sent: any[] = [];
  const ok = kernelBuilder("http://k", "key", (async (url: string, init: any) => (sent.push([url, JSON.parse(init.body)]), new Response(JSON.stringify({ image: "aidenhq-local/app-echo-ui-web:0123456789abcdef" })))) as any);
  expect(await ok({ app: "echo-ui", service: "web", context: "modules/echo/ui", dockerfile: "Dockerfile", commit: SHA })).toBe("aidenhq-local/app-echo-ui-web:0123456789abcdef");
  expect(sent[0][0]).toBe("http://k/v1/builds/app");
  const bad = kernelBuilder("http://k", "key", (async () => new Response(JSON.stringify({ image: "evil/app:latest" }))) as any);
  await expect(bad({ app: "echo-ui", service: "web", context: "modules/echo/ui", dockerfile: "Dockerfile", commit: SHA })).rejects.toThrow(/no build-box image/);
});
