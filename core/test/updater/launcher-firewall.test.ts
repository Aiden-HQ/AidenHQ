// The ufw rules that let the launcher's listeners be reached from Docker's bridges, against a fake ufw that keeps its rules.
import { expect, test } from "bun:test";
import { launcherRules, syncLauncherRules } from "../../src/updater/index.ts";

type Exec = Parameters<typeof syncLauncherRules>[0];

/** A host with ufw (or none): `ufw show added` lists what it holds; allow and delete change it, as ufw does. */
function ufwHost(o: { ufw?: boolean; kernelNetwork?: string | null; own?: string[]; noValue?: string; dockerDown?: boolean } = {}) {
  const rules = new Set<string>(o.own ?? ["ufw allow OpenSSH"]);
  const calls: string[] = [];
  const run: Exec = async (argv) => {
    calls.push(argv.join(" "));
    if (argv[0] === "docker" && o.dockerDown) return { code: 1, out: "", err: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" };
    if (argv[0] === "docker") return o.kernelNetwork === null ? { code: 1, out: "", err: "Error response from daemon: network aidenhq_internal not found" } : { code: 0, out: `${o.kernelNetwork ?? "caf3cc5c3fcb0a7b7442eff7"}|${o.noValue ?? "<no value>"}\n`, err: "" };
    if (o.ufw === false) return { code: 127, out: "", err: "ufw: not found" };
    const [, verb, ...rest] = argv;
    if (verb === "show") return { code: 0, out: `Added user rules (see 'ufw status' for running firewall):\n${[...rules].join("\n")}\n`, err: "" };
    const i = rest.indexOf("comment");
    const rule = i < 0 ? rest.join(" ") : `${rest.slice(0, i).join(" ")} comment '${rest[i + 1]}'`;
    if (verb === "delete") {
      rules.delete(`ufw ${rule}`);
    } else rules.add(`ufw ${verb} ${rule}`);
    return { code: 0, out: "", err: "" };
  };
  return { run, calls, rules };
}

const BOX = "ufw allow in on ahq-core-boxes to 10.231.10.1 port 8200 proto tcp comment 'aidenhq-launcher'";
const CONTROL = "ufw allow in on br-caf3cc5c3fcb to 10.231.10.1 port 8201 proto tcp comment 'aidenhq-launcher'";

test("the launcher's listeners are allowed from their own bridges once, and a second sync changes nothing", async () => {
  const h = ufwHost();
  await syncLauncherRules(h.run, await launcherRules(h.run));
  expect([...h.rules]).toEqual(["ufw allow OpenSSH", BOX, CONTROL]);
  const before = h.calls.length;
  await syncLauncherRules(h.run, await launcherRules(h.run));
  expect(h.calls.slice(before).filter((c) => / (allow|delete) /.test(c))).toEqual([]);
});

test("a recreated kernel network moves the control rule to its new bridge; the operator's rules stay, and an uninstall takes ours back", async () => {
  const theirs = "ufw allow in on eth1 to 10.231.10.1 port 8201 proto tcp";
  const h = ufwHost({ own: ["ufw allow OpenSSH", theirs, BOX, CONTROL], kernelNetwork: "0123456789abcdef" });
  await syncLauncherRules(h.run, await launcherRules(h.run));
  expect([...h.rules]).toEqual(["ufw allow OpenSSH", theirs, BOX, "ufw allow in on br-0123456789ab to 10.231.10.1 port 8201 proto tcp comment 'aidenhq-launcher'"]);
  await syncLauncherRules(h.run, []);
  expect([...h.rules]).toEqual(["ufw allow OpenSSH", theirs]);
});

test("a bridge rule the operator already has stays theirs: never re-added under our marker, never removed; Docker's empty option reads as none", async () => {
  const theirs = "ufw allow in on br-caf3cc5c3fcb to 10.231.10.1 port 8201 proto tcp";
  const h = ufwHost({ own: ["ufw allow OpenSSH", theirs], noValue: "" });
  await syncLauncherRules(h.run, await launcherRules(h.run));
  expect([...h.rules]).toEqual(["ufw allow OpenSSH", theirs, BOX]);
  await syncLauncherRules(h.run, []);
  expect([...h.rules]).toEqual(["ufw allow OpenSSH", theirs]);
});

test("before the kernel's network exists only the box listener is allowed, and a host without ufw needs nothing", async () => {
  const h = ufwHost({ kernelNetwork: null });
  await syncLauncherRules(h.run, await launcherRules(h.run));
  expect([...h.rules]).toEqual(["ufw allow OpenSSH", BOX]);
  const none = ufwHost({ ufw: false });
  await syncLauncherRules(none.run, await launcherRules(none.run));
  expect(none.calls.filter((c) => c.startsWith("ufw"))).toEqual(["ufw show added"]);
});

test("Docker that can't answer keeps the rules as they are: the sync throws before it changes anything", async () => {
  const h = ufwHost({ own: ["ufw allow OpenSSH", BOX, CONTROL], dockerDown: true });
  await expect(launcherRules(h.run).then((want) => syncLauncherRules(h.run, want))).rejects.toThrow("reading the aidenhq_internal network failed");
  expect([...h.rules]).toEqual(["ufw allow OpenSSH", BOX, CONTROL]);
});
