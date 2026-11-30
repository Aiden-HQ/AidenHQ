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
  const ok = kernelBuilder("http://k", "key", async (url, _key, body) => (sent.push([url, JSON.parse(body)]), { status: 200, text: JSON.stringify({ image: "aidenhq-local/app-echo-ui-web:0123456789abcdef" }) }));
  expect(await ok({ app: "echo-ui", service: "web", context: "modules/echo/ui", dockerfile: "Dockerfile", commit: SHA })).toBe("aidenhq-local/app-echo-ui-web:0123456789abcdef");
  expect(sent[0][0]).toBe("http://k/v1/builds/app");
  const bad = kernelBuilder("http://k", "key", async () => ({ status: 200, text: JSON.stringify({ image: "evil/app:latest" }) }));
  await expect(bad({ app: "echo-ui", service: "web", context: "modules/echo/ui", dockerfile: "Dockerfile", commit: SHA })).rejects.toThrow(/no build-box image/);
});

it("a build the box fails is the commit's build_failed (counted by the auto-deploy limit); nothing starts", async () => {
  const { e, calls } = engine(async () => { throw Object.assign(new Error("the build failed: RUN make"), { commit: true }); });
  expect(await e.deploy(app, { by: "t" })).toMatchObject({ sha: SHA, status: "build_failed" });
  expect(calls.some((c) => c.includes("up"))).toBe(false);
});

it("a build the box fails after a healthy deploy leaves that deploy running: no rollback, no stop", async () => {
  let broken = false;
  const { e, calls } = engine(async () => { if (broken) throw Object.assign(new Error("the build failed: RUN make"), { commit: true }); return "aidenhq-local/app-echo-ui-web:0123456789abcdef"; });
  expect((await e.deploy(app, { by: "t" })).status).toBe("healthy");
  broken = true;
  calls.length = 0;
  expect(await e.deploy(app, { by: "t" })).toMatchObject({ status: "build_failed" });
  expect(calls.some((c) => c.includes("up") || c.includes("down"))).toBe(false);
});

it("a host that can't build now (a dropped connection, a 503) is no attempt of the commit's: the deploy throws, nothing recorded", async () => {
  const { e, calls } = engine(async () => { throw new Error("socket hang up"); });
  await expect(e.deploy(app, { by: "t" })).rejects.toThrow(/socket hang up/);
  expect(calls.some((c) => c.includes("up"))).toBe(false);
  const { kernelBuilder } = await import("../src/local-build.js");
  const busy = kernelBuilder("http://k", "key", async () => ({ status: 503, text: "another app build is running" }));
  const why = await busy({ app: "echo-ui", service: "web", context: "modules/echo/ui", dockerfile: "Dockerfile", commit: SHA }).catch((e) => e);
  expect([why instanceof Error, (why as { commit?: boolean }).commit]).toEqual([true, undefined]);
  const failed = kernelBuilder("http://k", "key", async () => ({ status: 422, text: "the build failed" }));
  expect(((await failed({ app: "echo-ui", service: "web", context: "modules/echo/ui", dockerfile: "Dockerfile", commit: SHA }).catch((e) => e)) as { commit?: boolean }).commit).toBe(true);
});
