import { expect, test } from "bun:test";
import { serviceName } from "../../src/kinds/index.ts";
import { Paths, foreignServiceEntries, verifyForeignServices, type Exec } from "../../src/updater/index.ts";
import { h, manifest } from "./world.ts";

const release = manifest({
  images: { ...manifest().images, prom: `ghcr.io/acme/prom@sha256:${h("9")}` },
  foreign: { monitor: { services: { prom: { image: "prom", limits: { memory: "128m", cpus: 1 } } } } },
});
const expected = () => foreignServiceEntries(release, ["monitor"], {}, Paths);

test("an enabled module's compose service is expected under its release name and kernel address", () => {
  expect(expected()).toEqual([{ compose: "monitor-prom", address: serviceName("monitor", "prom"), network: "module-monitor" }]);
});

test("verification accepts a present, running service on its module network and rejects each missing fact", async () => {
  const ps = (service: string, state = "running", networks: string | undefined = "aidenhq_module-monitor") => JSON.stringify([{ Service: service, State: state, ...(networks === undefined ? {} : { Networks: networks }) }]);
  const run = (configured: string, running: string): Exec => async (argv) => {
    if (argv.includes("config") && argv.includes("--services")) return { code: 0, out: configured, err: "" };
    if (argv.includes("ps")) return { code: 0, out: running, err: "" };
    return { code: 0, out: "", err: "" };
  };
  await verifyForeignServices({ exec: run("kernel\nmonitor-prom\n", ps("monitor-prom")), compose: ["docker", "compose"], expected: expected() });
  await expect(verifyForeignServices({ exec: run("kernel\n", ps("monitor-prom")), compose: ["docker", "compose"], expected: expected() })).rejects.toThrow("missing monitor-prom");
  await expect(verifyForeignServices({ exec: run("monitor-prom\n", ps("monitor-prom", "exited")), compose: ["docker", "compose"], expected: expected() })).rejects.toThrow("not running: monitor-prom");
  await expect(verifyForeignServices({ exec: run("monitor-prom\n", ps("monitor-prom", "running", "aidenhq_internal")), compose: ["docker", "compose"], expected: expected() })).rejects.toThrow("not attached");
  // Older compose output without a Networks field is not guessed at.
  await verifyForeignServices({ exec: run("monitor-prom\n", ps("monitor-prom", "running", undefined)), compose: ["docker", "compose"], expected: expected() });
});

test("a service already down before the push is still required in the render, but does not veto the change", async () => {
  const ps = JSON.stringify([{ Service: "monitor-prom", State: "exited", Networks: "aidenhq_module-monitor" }]);
  const run = (configured: string): Exec => async (argv) => {
    if (argv.includes("config") && argv.includes("--services")) return { code: 0, out: configured, err: "" };
    if (argv.includes("ps")) return { code: 0, out: ps, err: "" };
    return { code: 0, out: "", err: "" };
  };
  await verifyForeignServices({ exec: run("monitor-prom\n"), compose: ["docker", "compose"], expected: expected(), tolerate: ["monitor-prom"] });
  // Tolerating its runtime state never tolerates dropping it from the render.
  await expect(verifyForeignServices({ exec: run("kernel\n"), compose: ["docker", "compose"], expected: expected(), tolerate: ["monitor-prom"] })).rejects.toThrow("missing monitor-prom");
});
