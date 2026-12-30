// An isolated module service (the browser): how the release's entry is rendered, and when the updater starts it.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHost, neededImages, Paths, provisionPlan, renderCompose, type CoreManifest, type Exec, type Exposure } from "../../src/updater/index.ts";
import { renderServices } from "../../src/kube/index.ts";
import { manifest } from "./world.ts";

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { foreign: Record<string, unknown> };
const image = `ghcr.io/aiden-hq/browser@sha256:${"9".repeat(64)}`;
const release: CoreManifest = manifest({ images: { ...manifest().images, browser: image }, foreign: { browser: pins.foreign.browser } });
const local: Exposure = { mode: "local", lan: false };
type Svc = { runtime?: string; security_opt?: string[]; restart: string; volumes: string[]; networks: Record<string, { ipv4_address?: string }> | string[] };
const doc = (text: string) => JSON.parse(text.slice(text.indexOf("\n") + 1)) as { services: Record<string, Svc>; networks: Record<string, unknown> };

test("it is rendered under gVisor, on a network of its own that only the updater joins the kernel to, and Docker never starts it", () => {
  const d = doc(renderCompose(release, local, { launcher: false, foreignEnabled: ["browser"] }, Paths));
  const s = d.services["browser-browser"]!;
  expect(s).toMatchObject({ runtime: "runsc", restart: "no", security_opt: ["no-new-privileges:true", "seccomp=unconfined"], networks: { "isolated-browser-browser": { ipv4_address: "10.231.11.2" } } });
  expect(s.volumes).toEqual(expect.arrayContaining([`${Paths.secrets}/browser_browser_token:/run/secrets/credential:ro`, `${Paths.data}/modules/resolv.conf:/etc/resolv.conf:ro`]));
  expect(d.networks["isolated-browser-browser"]).toEqual({ external: true, name: "aidenhq-isolated-browser-browser" });
  // Neither the kernel nor the gate is on it in the file: the kernel joins it once its rule is in place, the gate never.
  expect([d.services.kernel?.networks, d.networks["module-browser"]]).toEqual([["internal"], undefined]);
  expect(provisionPlan(release, ["browser"])).toMatchObject({ generated: ["browser_browser_token"], shared: ["browser_browser_token"] });
  // Its image is pulled only while the module is on.
  expect(neededImages(release, [])).not.toContain(image);
  expect(neededImages(release, ["browser"])).toContain(image);
});

test("nothing loses its syscall filter without gVisor, and the cluster runs it only under the sandbox runtime class, asking for no exemption", () => {
  const all = { launcher: false, foreignEnabled: ["browser"] };
  const { isolated: _, ...plain } = (pins.foreign.browser as { services: { browser: { isolated: object } } }).services.browser;
  const unisolated: CoreManifest = { ...release, foreign: { browser: { ...(pins.foreign.browser as object), services: { browser: plain } } as never } };
  for (const s of Object.values(doc(renderCompose(unisolated, local, all, Paths)).services))
    if (s.runtime !== "runsc") expect(s.security_opt ?? []).not.toContain("seccomp=unconfined");
  const compose = renderCompose(release, local, { launcher: false, foreignEnabled: ["browser"] }, Paths);
  const cluster = (runtimeClass: string) => renderServices(doc(compose) as never, { placement: { class: "c", runtimeClass, tolerations: [], node: "n" }, gen: 1, registry: "", env: {}, read: () => "x", keep: (n) => n === "browser-browser" });
  // Pod Security `baseline` refuses a pod that names an unconfined profile.
  expect(cluster("gvisor").deployments).toHaveLength(1);
  expect(JSON.stringify(cluster("gvisor").deployments)).not.toContain("Unconfined");
  expect(cluster("").deployments).toEqual([]);
});

function host(o: { runsc: boolean; rule?: string; containers?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-isolated-"));
  const paths = { ...Paths, opt: dir, data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  mkdirSync(paths.secrets, { recursive: true });
  writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(release)}\n`);
  const calls: string[] = [];
  const told: string[] = [];
  const state = { running: false };
  const file = () => doc(readFileSync(join(paths.opt, "compose.yaml"), "utf8"));
  const exec: Exec = async (argv, x) => {
    const line = argv.join(" ");
    calls.push(argv[0] === "bash" ? `rule ${x?.env?.NET} peer ${x?.env?.PEER}` : line);
    if (argv[0] === "bash") return o.rule ? { code: 1, out: "", err: o.rule } : { code: 0, out: "", err: "" };
    if (line.startsWith("docker info")) return { code: 0, out: o.runsc ? '{"runsc":{}}' : '{"runc":{}}', err: "" };
    if (line.includes("config --services")) return { code: 0, out: "kernel\n", err: "" };
    if (line.includes("--status running")) return { code: 0, out: state.running ? "c1\n" : "", err: "" };
    if (line.startsWith("docker ps -aq")) return { code: 0, out: o.containers ?? "", err: "" };
    return { code: 0, out: "", err: "" };
  };
  const h = dockerHost({ packages: async () => undefined, paths, exec, compose: ["docker", "compose"], state: async () => ({ exposure: local, launcher: false, foreignEnabled: ["browser"] }), disabled: async (module, service, reason) => void told.push(`${module}/${service}: ${reason}`), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  return { h, calls, told, state, file };
}
const started = "docker compose up -d --no-deps browser-browser";

test("the updater starts it only after its rule is loaded, and leaves a running one alone", async () => {
  const w = host({ runsc: true });
  await w.h.superviseIsolated();
  expect(w.calls.indexOf("rule aidenhq-isolated-browser-browser peer 10.231.11.2")).toBeLessThan(w.calls.indexOf(started));
  expect(w.calls).toContain(started);
  expect(w.file().services["browser-browser"]).toBeDefined();
  w.state.running = true;
  w.calls.length = 0;
  await w.h.superviseIsolated();
  expect(w.calls).not.toContain(started);
  // The rule is confirmed again each round.
  expect(w.calls).toContain("rule aidenhq-isolated-browser-browser peer 10.231.11.2");
});

test.each([
  ["a host without gVisor", { runsc: false }, "gVisor (runsc) is not installed"],
  ["a rule that does not load", { runsc: true, rule: "nft: no such table" }, "nft: no such table"],
])("%s keeps it off, out of the file, and says why", async (_title, o, why) => {
  const w = host(o);
  await w.h.superviseIsolated();
  await w.h.rerender(local, ["browser"]);
  expect(w.calls).not.toContain(started);
  expect(w.calls).toContain("docker ps -aq --filter label=com.docker.compose.project=aidenhq --filter label=com.docker.compose.service=browser-browser");
  expect(w.file().services["browser-browser"]).toBeUndefined();
  expect(w.told[0]).toContain(why);
  await expect(w.h.beforeRestart("browser-browser")).rejects.toThrow("is not restarted");
});

test("one whose rule cannot be loaded any more has its container removed, though the file no longer names it", async () => {
  const w = host({ runsc: true, rule: "br_netfilter is missing", containers: "c9\n" });
  await w.h.superviseIsolated();
  expect(w.calls).toContain("docker rm -f c9");
  expect(w.calls).not.toContain(started);
  expect(w.told.join()).toContain("br_netfilter is missing");
});
