// Local and third-party modules' own containers (`module_services` of the host-apply body): the updater derives every container,
// network and mount from the kernel's closed spec, so these tests read what it renders and what the host runs.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceName, type ModuleServiceSpec } from "../../src/kinds/index.ts";
import { HEADER, Paths, dockerHost, renderCompose, type Exec, type Exposure } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

const local: Exposure = { mode: "local", lan: false };
const m = manifest();
const spec = (module: string, service: string, o: Partial<ModuleServiceSpec> = {}): ModuleServiceSpec => ({ module, service, tier: "local", image: `docker.io/library/${service}@sha256:${"a".repeat(64)}`, port: 8080, env: {}, volume: false, limits: { memoryMb: 256, cpus: 1.5, pids: 300 }, ...o });
type Doc = { services: Record<string, Record<string, unknown>>; networks: Record<string, unknown> };
const doc = (text: string): Doc => JSON.parse(text.slice(HEADER.length)) as Doc;
const render = (specs: ModuleServiceSpec[], runsc: boolean) => doc(renderCompose(m, local, { launcher: false, moduleServices: specs, runsc }, Paths));

test("a local and a third-party service are placed under the kernel's derived name on their module's own network, with the owner's limits", () => {
  const d = render([spec("alpha", "echo", { env: { A: "1" }, volume: true }), spec("beta", "tool", { tier: "third-party" })], true);
  const alpha = d.services[serviceName("alpha", "echo")];
  const beta = d.services[serviceName("beta", "tool")];
  expect(alpha).toMatchObject({ runtime: "runsc", networks: ["aidenhq-mod-alpha"], mem_limit: "256m", cpus: 1.5, pids_limit: 300, environment: { A: "1" }, cap_drop: ["ALL"], read_only: true });
  expect(beta).toMatchObject({ runtime: "runsc", networks: ["aidenhq-mod-beta"] });
  // No alias a module chose: once the kernel joins the network, `postgres` or `gate` named there would shadow a core name for it.
  expect(JSON.stringify([alpha, beta])).not.toContain("aliases");
  // Docker's embedded resolver fails under gVisor: a runsc service mounts the public resolvers' file (and only a runsc one).
  expect(alpha?.volumes).toEqual([`${Paths.data}/modules/alpha/echo:/data`, `${Paths.data}/modules/resolv.conf:/etc/resolv.conf:ro`]);
  expect(alpha?.volumes).toContain(`${Paths.data}/modules/resolv.conf:/etc/resolv.conf:ro`);
  expect(JSON.stringify(render([spec("alpha", "echo")], false).services)).not.toContain("resolv.conf");
  expect(beta?.volumes).toEqual([`${Paths.data}/modules/resolv.conf:/etc/resolv.conf:ro`]);
  expect(d.networks["aidenhq-mod-alpha"]).toEqual({ name: "aidenhq-mod-alpha" });
  // No Docker socket, vault, secrets directory, updater socket, privilege or host port, and the only mount is its own data folder.
  for (const s of [alpha, beta]) {
    expect(s?.security_opt).toEqual(["no-new-privileges:true"]);
    for (const key of ["cap_add", "privileged", "ports", "network_mode", "pid", "devices", "env_file", "secrets"]) expect([key, s?.[key]]).toEqual([key, undefined]);
    for (const v of (s?.volumes as string[] | undefined) ?? []) expect(v.startsWith(`${Paths.data}/modules/`)).toBe(true);
  }
});

test("runc is for a local service only: a host without runsc runs it, and a third-party one is not placed", () => {
  const d = render([spec("alpha", "echo"), spec("beta", "tool", { tier: "third-party" })], false);
  expect(d.services[serviceName("alpha", "echo")]?.runtime).toBe("runc");
  // Docker's own resolver works for runc, so a local service keeps it (and reaches its module's other services by name).
  
  expect(d.services[serviceName("beta", "tool")]).toBeUndefined();
  expect(d.networks["aidenhq-mod-beta"]).toBeUndefined();
});

test("the kernel's own entry never changes with the placed services, so a push never recreates it", () => {
  const none = renderCompose(m, local, { launcher: false }, Paths);
  const some = render([spec("alpha", "echo")], true);
  expect(some.services.kernel).toEqual(doc(none).services.kernel);
  expect(renderCompose(m, local, { launcher: false, moduleServices: [], runsc: true }, Paths)).toBe(none);
});

test("a dollar sign in an environment value or command is doubled so compose reads it literally", () => {
  const d = render([spec("alpha", "echo", { env: { P: "a$B${C}" }, command: ["run", "--x=$Y"] })], true);
  const s = d.services[serviceName("alpha", "echo")];
  expect(s?.environment).toEqual({ P: "a$$B$${C}" });
  expect(s?.command).toEqual(["run", "--x=$$Y"]);
});

test("a repeated service, an unpinned image and a mount the spec cannot say are refused", () => {
  expect(() => render([spec("alpha", "echo"), spec("alpha", "echo")], true)).toThrow("listed twice");
  expect(() => render([spec("alpha", "echo", { image: "evil:latest" })], true)).toThrow();
  expect(() => render([{ ...spec("alpha", "echo"), volumes: ["/:/h"] } as ModuleServiceSpec], true)).toThrow();
});

// The host: what a render writes, the data folder it makes, who is told, and how the kernel joins the module networks.
function host(o: { runsc: boolean | "unanswered"; services: ModuleServiceSpec[]; kernel?: string; connect?: (net: string) => { code: number; err: string }; networks?: string[] }) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-placed-"));
  const paths = { ...Paths, opt: dir, data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  mkdirSync(paths.secrets, { recursive: true });
  const calls: string[] = [];
  const told: string[] = [];
  const exec: Exec = async (argv) => {
    const line = argv.join(" ");
    calls.push(line);
    if (argv[0] === "docker" && argv[1] === "info" && o.runsc === "unanswered") return { code: 1, out: "", err: "context deadline exceeded" };
    if (argv[1] === "network" && argv[2] === "ls") return { code: 0, out: `${(o.networks ?? []).join("\n")}\n`, err: "" };
    if (argv[0] === "docker" && argv[1] === "info") return { code: 0, out: o.runsc ? '{"runc":{"path":"runc"},"runsc":{"path":"/usr/bin/runsc"}}' : '{"runc":{"path":"runc"}}', err: "" };
    if (line.endsWith("ps -q kernel")) return { code: 0, out: o.kernel ?? "k1\n", err: "" };
    if (argv[1] === "network" && argv[2] === "connect") return { out: "", ...(o.connect?.(argv[3] ?? "") ?? { code: 0, err: "" }) };
    return { code: 0, out: "", err: "" };
  };
  const h = dockerHost({ paths, exec, compose: ["docker", "compose"], state: async () => ({ exposure: local, launcher: false, moduleServices: o.services }), disabled: async (module, service, reason) => void told.push(`${module}/${service}: ${reason}`), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  // `rerender` renders the release the last `up` wrote.
  writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(m)}\n`);
  return { h, paths, calls, told, file: () => doc(readFileSync(join(paths.opt, "compose.yaml"), "utf8")) };
}

test("every render of the running release carries the stored services, so an unrelated re-render does not orphan their containers", async () => {
  const w = host({ runsc: true, services: [spec("alpha", "echo", { volume: true })] });
  await w.h.rerender({ mode: "local", lan: false });
  expect(Object.keys(w.file().services)).toContain(serviceName("alpha", "echo"));
  // The data folder exists before compose could make it root's, and is the image user's to write.
  expect(statSync(join(w.paths.data, "modules/alpha/echo")).mode & 0o777).toBe(0o777);
  // ...while the folders above it are root's alone, so no host account reaches it.
  for (const above of ["modules", "modules/alpha"]) expect(statSync(join(w.paths.data, above)).mode & 0o777).toBe(0o700);
  // Another list pushed in the same call is the one rendered.
  await w.h.rerender({ mode: "local", lan: false }, [], {}, []);
  expect(Object.keys(w.file().services)).not.toContain(serviceName("alpha", "echo"));
});

test("a third-party service on a host without runsc is reported disabled with the fix, and the render still succeeds", async () => {
  const w = host({ runsc: false, services: [spec("beta", "tool", { tier: "third-party" }), spec("alpha", "echo")] });
  await w.h.rerender({ mode: "local", lan: false });
  expect(w.told).toEqual(["beta/tool: install gVisor (runsc) to run this module's service; see the install guide"]);
  expect(Object.keys(w.file().services)).toContain(serviceName("alpha", "echo"));
});

test("the kernel joins each placed module network after up, again harmlessly, and only the networks in use", async () => {
  const w = host({ runsc: false, services: [spec("alpha", "echo"), spec("alpha", "two"), spec("beta", "tool", { tier: "third-party" })] });
  await w.h.joinModuleNetworks();
  expect(w.calls.filter((c) => c.includes("network connect"))).toEqual(["docker network connect --gw-priority -1 aidenhq-mod-alpha k1"]);
  const again = host({ runsc: true, services: [spec("alpha", "echo"), spec("beta", "tool", { tier: "third-party" })], connect: () => ({ code: 1, err: "endpoint with name aidenhq-kernel-1 already exists in network aidenhq-mod-alpha" }) });
  await again.h.joinModuleNetworks();
  expect(again.calls.filter((c) => c.includes("network connect"))).toEqual(["docker network connect --gw-priority -1 aidenhq-mod-alpha k1", "docker network connect --gw-priority -1 aidenhq-mod-beta k1"]);
  // A real failure is loud; no kernel container yet, or no services, is nothing to join.
  const broken = host({ runsc: true, services: [spec("alpha", "echo")], connect: () => ({ code: 1, err: "network not found" }) });
  await expect(broken.h.joinModuleNetworks()).rejects.toThrow("joining the kernel to aidenhq-mod-alpha");
  const down = host({ runsc: true, services: [spec("alpha", "echo")], kernel: "" });
  await down.h.joinModuleNetworks();
  expect(down.calls.some((c) => c.includes("network connect"))).toBe(false);
  const none = host({ runsc: true, services: [] });
  await none.h.joinModuleNetworks();
  expect(none.calls.some((c) => c.includes("network connect"))).toBe(false);
});

test("a retired module's network is left and removed, and only updater-owned ones of the project are looked at", async () => {
  const w = host({ runsc: true, services: [spec("alpha", "echo")], networks: ["aidenhq-mod-alpha", "aidenhq-mod-gone", "aidenhq-mod-also-gone", "other-net"] });
  await w.h.joinModuleNetworks();
  expect(w.calls.filter((c) => c.includes("network disconnect") || c.includes("network rm"))).toEqual(["docker network disconnect aidenhq-mod-gone k1", "docker network rm aidenhq-mod-gone", "docker network disconnect aidenhq-mod-also-gone k1", "docker network rm aidenhq-mod-also-gone"]);
  expect(w.calls.find((c) => c.includes("network ls"))).toContain("label=com.docker.compose.project=aidenhq");
  // Every module gone: all of them are retired.
  const empty = host({ runsc: true, services: [], networks: ["aidenhq-mod-gone"] });
  await empty.h.joinModuleNetworks();
  expect(empty.calls).toContain("docker network rm aidenhq-mod-gone");
});

test("a docker that does not answer is not a host without runsc: nothing is dropped from the render", async () => {
  const w = host({ runsc: "unanswered", services: [spec("beta", "tool", { tier: "third-party" })] });
  await expect(w.h.rerender({ mode: "local", lan: false })).rejects.toThrow("reading docker's runtimes");
  expect(w.told).toEqual([]);
  await expect(w.h.joinModuleNetworks()).rejects.toThrow("reading docker's runtimes");
});

test("services placed without runsc are placed again once the host has it, only they are started, and a failed start is tried again", async () => {
  let runsc = false;
  let upFails = false;
  let deployed = false;
  const calls: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "ahq-placed-"));
  const paths = { ...Paths, opt: dir, data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  mkdirSync(paths.secrets, { recursive: true });
  writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(m)}\n`);
  const exec: Exec = async (argv) => {
    calls.push(argv.join(" "));
    if (argv[1] === "info") return { code: 0, out: runsc ? '{"runsc":{}}' : '{"runc":{}}', err: "" };
    if (argv[1] === "ps" && argv.some((x) => x.endsWith(`service=${serviceName("beta", "tool")}`))) return { code: 0, out: deployed ? "beta-container\n" : "", err: "" };
    if (argv.includes("up") && upFails) return { code: 1, out: "", err: "pull failed" };
    if (argv.includes("up") && runsc) deployed = true;
    return { code: 0, out: "", err: "" };
  };
  const tool = spec("beta", "tool", { tier: "third-party" });
  const echo = spec("alpha", "echo");
  const h = dockerHost({ paths, exec, compose: ["docker", "compose"], state: async () => ({ exposure: local, launcher: true, moduleServices: [tool, echo] }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  const ups = () => calls.filter((c) => c.includes(" up "));
  // Nothing placed yet (an updater just started): placed once, and only the module services are started (never the launcher or the rest).
  await h.reconcilePlacement();
  expect(ups()).toEqual([`docker compose up -d ${serviceName("alpha", "echo")}`]);
  await h.reconcilePlacement();
  expect(ups()).toHaveLength(1);
  // gVisor arrives: the third-party service is placed, but the start fails: the next call tries again, then it is settled.
  runsc = true;
  upFails = true;
  await expect(h.reconcilePlacement()).rejects.toThrow("placing the module services");
  upFails = false;
  await h.reconcilePlacement();
  expect(ups().slice(1).every((c) => c === `docker compose up -d ${serviceName("alpha", "echo")} ${serviceName("beta", "tool")}`)).toBe(true);
  expect(ups()).toHaveLength(3);
  await h.reconcilePlacement();
  expect(ups()).toHaveLength(3);
  // gVisor goes again: the third-party service's container is found by its labels and removed (compose no longer knows it), and the
  // rest of the project is left alone, even when starting the enabled one fails.
  runsc = false;
  upFails = true;
  await expect(h.reconcilePlacement()).rejects.toThrow("placing the module services");
  expect(calls.filter((c) => c.startsWith("docker rm "))).toEqual(["docker rm -f beta-container"]);
  expect(calls.filter((c) => c.includes("compose rm"))).toEqual([]);
  expect(Object.keys(doc(readFileSync(join(paths.opt, "compose.yaml"), "utf8")).services)).not.toContain(serviceName("beta", "tool"));
  // gVisor is back before that failure was repaired: placed again, never skipped as already settled.
  runsc = true;
  upFails = false;
  await h.reconcilePlacement();
  expect(Object.keys(doc(readFileSync(join(paths.opt, "compose.yaml"), "utf8")).services)).toContain(serviceName("beta", "tool"));
});
