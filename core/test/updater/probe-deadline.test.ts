import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Paths, dockerHost } from "../../src/updater/index.ts";

type DockerHostOpts = Parameters<typeof dockerHost>[0];
type Exec = NonNullable<DockerHostOpts["exec"]>;

const opts = (o: Partial<DockerHostOpts>): DockerHostOpts => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  return { packages: async () => undefined, paths: { ...Paths, opt: dir, data: dir }, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0, ...o };
};

// A readiness read that hangs (a wedged kernel behind Caddy) is bounded by what is left of the wait: the upgrade reaches its
// recovery instead of waiting in preparation forever.
test("a hung probe is cut at the wait's deadline, and the wait fails", async () => {
  // The read never answers by itself: only its own signal ends it.
  const hung = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  const host = dockerHost(opts({ fetch: hung }));
  const started = Date.now();
  await expect(host.prepared(1_500)).rejects.toThrow("did not happen within");
  await expect(host.ready(1_500)).rejects.toThrow("did not happen within");
  expect(Date.now() - started).toBeLessThan(10_000);
}, 30_000);

// Both read the board's loopback route over HTTP, with `aidenhq prepared` and `aidenhq ready`'s acceptance, and spawn nothing.
test("prepared takes a held kernel that passed its gate; ready takes only a ready one", async () => {
  const urls: string[] = [];
  let body = { status: 503, text: "aidenhq-held" };
  const get = async (url: string) => (urls.push(url), new Response(body.text, { status: body.status }));
  const spawned: string[][] = [];
  const run: Exec = async (argv) => (spawned.push(argv), { code: 1, out: "", err: "" });
  const host = dockerHost(opts({ fetch: get, exec: run }));
  await expect(host.prepared(300)).rejects.toThrow("did not happen within");
  body = { status: 503, text: "aidenhq-held prepared core-2026.12.20" };
  await host.prepared(300);
  await expect(host.ready(300)).rejects.toThrow("did not happen within");
  expect(await host.probes.board()).toBeNull();
  body = { status: 200, text: "aidenhq-ready core-2026.12.20 i-1" };
  await host.ready(300);
  expect(await host.probes.board()).toBe("core-2026.12.20");
  expect(new Set(urls)).toEqual(new Set(["http://127.0.0.1:3121/ready"]));
  expect(spawned).toEqual([]);
});

// Docker's own event log rolls over within minutes, so each stop reads its containers' exit times back at once.
test("a stop records each container's seconds to its exit and its exit code", async () => {
  const at = 1_000_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "123456Z");
  const run: Exec = async (argv) => {
    const a = argv.join(" ");
    if (a.endsWith("config --services")) return { code: 0, out: "kernel\nlauncher\n", err: "" };
    if (a.endsWith("ps -q kernel")) return { code: 0, out: "k1\n", err: "" };
    if (a.endsWith("ps -q launcher")) return { code: 0, out: "l1\n", err: "" };
    if (argv[1] === "inspect" && argv.includes("k1")) return { code: 0, out: `/aidenhq-kernel-1 ${iso(at + 400)} 0\n`, err: "" };
    if (argv[1] === "inspect" && argv.includes("l1")) return { code: 0, out: `/aidenhq-launcher-1 ${iso(at + 10_100)} 137\n`, err: "" };
    return { code: 0, out: "", err: "" };
  };
  const host = dockerHost(opts({ exec: run, now: () => at, apparmorDir: null }));
  expect(await host.stop()).toEqual([
    { name: "aidenhq-kernel-1", s: 0.4, code: 0 },
    { name: "aidenhq-launcher-1", s: 10.1, code: 137 },
  ]);
});

// The apps a resume started answer where the launcher's health look reads them: a health service's own container, its health port.
test("the apps read is the resumed boxes at their health addresses; a sidecar only has to run", async () => {
  const urls: string[] = [];
  const get = async (url: string) => (urls.push(url), new Response("", { status: 401 }));
  const run: Exec = async (argv) => {
    if (argv[1] === "inspect" && argv.at(-1) === "sbx-app-b-g2_api") return { code: 0, out: "10.0.0.9 \n", err: "" };
    if (argv[1] === "inspect" && argv.includes("a1"))
      return { code: 0, out: "/sbx-app-a-g1|true|8080|/api/health|||10.0.0.2 \n/sbx-app-b-g2|true|3000|/healthz|9000|api|10.0.0.3 \n/sbx-app-b-g2_db|true|||||10.0.0.4 \n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  const o = opts({ fetch: get, exec: run });
  const host = dockerHost(o);
  expect(await host.probes.apps()).toBeNull();
  writeFileSync(join(o.paths?.data ?? "", "restore-apps.pending"), "a1\nb1\nb2\n");
  await host.resumeApps().catch(() => undefined);
  expect(await host.probes.apps()).toBe(true);
  expect(urls.sort()).toEqual(["http://10.0.0.2:8080/api/health", "http://10.0.0.9:9000/healthz"]);
});
