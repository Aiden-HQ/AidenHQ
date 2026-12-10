// The release's module services through the one plan: the same settings give the same services on compose and on Kubernetes
// (names, aliases, vault files), the node's own mounts are refused by name, and no secret value is in any workload object.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { serviceName } from "../../src/kinds/index.ts";
import { planCompose, type CoreManifest } from "../../src/updater/index.ts";
import { HOSTED_PATHS, renderServices } from "../../src/kube/index.ts";
import { manifest } from "../updater/world.ts";

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { images: Record<string, string>; foreign: Record<string, unknown> };
const DIGEST = `sha256:${"9".repeat(64)}`;
const built = ["gate", "computer", "monitoring-prometheus", "monitoring-alertmanager", "monitoring-grafana", "primer-server", "primer-db", "server-manager-ssh", "voice-whisper"];
const release: CoreManifest = manifest({ images: { ...manifest().images, ...pins.images, ...Object.fromEntries(built.map((b) => [b, `ghcr.io/aiden-hq/${b}@${DIGEST}`])) }, foreign: pins.foreign });
const placement = { class: "aiden-sandbox", runtimeClass: "gvisor", tolerations: [], node: "node-a" };
const opts = { launcher: true, foreignEnabled: ["monitoring", "primer"], foreignEnv: { primer: { primer_mode: "self-host" } }, runsc: true };

test("the same settings give the same services on both hosts; node mounts are refused by name; no secret value in a workload", () => {
  const doc = planCompose(release, { mode: "cloudflare", domain: "example.aidenhq.example.com" }, opts, HOSTED_PATHS);
  const rendered0 = renderServices(doc, { placement, gen: 4, registry: "", env: {}, read: (f) => `SECRET-${f}` });
  const r: ReturnType<typeof JSON.parse> = JSON.parse(JSON.stringify(rendered0));
  const rendered = r.deployments.map((d: { metadata: { name: string } }) => d.metadata.name).sort();
  const composed = Object.keys(doc.services).filter((n) => !["caddy", "cloudflared", "front", "launcher"].includes(n));
  expect(r.disabled.map((d: { service: string }) => d.service).sort()).toEqual(["monitoring-cadvisor", "monitoring-node-exporter"]);
  expect(r.disabled[0]?.reason).toContain("a node path is not mounted on this host");
  expect(rendered).toEqual(composed.filter((n) => !n.endsWith("cadvisor") && !n.endsWith("node-exporter")).sort());
  // A module service answers to its compose name and to the address the kernel derives.
  const services = r.services.map((s: { metadata: { name: string } }) => s.metadata.name);
  expect(services).toEqual(expect.arrayContaining(["primer-primer-server", "primer-server", serviceName("primer", "primer-server"), "postgres", "kernel", "gate"]));
  // Vault files are each service's own Secret; the workloads carry only their names.
  const server = r.secrets.find((s: { metadata: { name: string } }) => s.metadata.name === "primer-primer-server-files");
  expect(Object.keys(server?.stringData ?? {}).sort()).toEqual(["identity_keys.json", "primer_connector_token", "primer_db_password"]);
  expect(JSON.stringify([...r.deployments, ...r.services])).not.toContain("SECRET-");
  // Postgres's data is its own claim; the kernel reads the master key from the platform's Secret.
  const pg = r.deployments.find((d: { metadata: { name: string } }) => d.metadata.name === "postgres");
  expect(pg?.spec.template.spec.volumes).toEqual(expect.arrayContaining([{ name: "pg", persistentVolumeClaim: { claimName: "pg" } }]));
  const kernel = r.deployments.find((d: { metadata: { name: string } }) => d.metadata.name === "kernel");
  expect(kernel?.spec.template.spec.volumes).toEqual(expect.arrayContaining([{ name: "master-key", secret: { secretName: "aidenhq-master-key", defaultMode: 0o444 } }]));
  // The kernel's run folder is its own (it runs as 10001): an init container sets the owner compose's tmpfs option names.
  expect(kernel?.spec.template.spec.initContainers?.[0]?.command).toEqual(["sh", "-c", "chmod 0700 /run/kernel && chown 10001:10001 /run/kernel"]);
  for (const d of r.deployments) {
    expect(d.metadata.labels?.["aidenhq.ai/gen"]).toBe("4");
    expect(d.spec.template.metadata.labels["aidenhq.ai/gen"]).toBeUndefined();
    expect(d.spec.template.spec.runtimeClassName).toBe("gvisor");
    expect(d.spec.strategy).toEqual({ type: "Recreate" });
  }
});

test("rendering twice is the same: a replay after a restart converges to the same objects", () => {
  const doc = () => planCompose(release, { mode: "cloudflare", domain: "example.aidenhq.example.com" }, opts, HOSTED_PATHS);
  const ctx = { placement, gen: 2, registry: "europe-docker.pkg.dev/p/aidenhq", env: {}, read: (f: string) => `v-${f}` };
  expect(renderServices(doc(), ctx)).toEqual(renderServices(doc(), ctx));
});
