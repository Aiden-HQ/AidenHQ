// The renderer's state mount (scripts/kube-render.ts): a module's state folder is its volume subPath, with the module's own Secret
// mounted inside it, where the kernel links each saved state file (kernel/src/kube/secrets.ts linkState).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { render, stateModulesOf } from "../kube-render.ts";

test("a module's state folder mounts its Secret inside it", async () => {
  const objects = render({
    services: { "slack-live": { image: `x@sha256:${"a".repeat(64)}`, labels: { "aidenhq.module": "slack", "aidenhq.service": "slack-live" }, volumes: ["${AIDENHQ_SECRETS_DIR}/modules/slack:/state:ro"] } },
  }, { ns: "ns", instance: "i", images: {}, secrets: { static: "static", staticKeys: [], runtime: "runtime" }, stateModules: ["slack"], claim: "data", env: {} });
  const pod = (objects.find((o) => o.kind === "Deployment") as any).spec.template.spec;
  assert.deepEqual(pod.volumes.find((v: any) => v.name === "state-secret"), { name: "state-secret", secret: { secretName: "aidenhq-state-slack", optional: true } });
  const mounts = pod.containers[0].volumeMounts;
  assert.deepEqual(mounts.find((m: any) => m.name === "data"), { name: "data", mountPath: "/state", subPath: "state/modules/slack", readOnly: true });
  assert.deepEqual(mounts.find((m: any) => m.name === "state-secret"), { name: "state-secret", mountPath: "/state/.secret", readOnly: true });

});

// Compile says which installed modules (official or local) save state; the apply makes each one's Secret and the renderer accepts its mount.
test("a local module declaring secrets.state gets its state Secret, and an unlisted state mount is refused", () => {
  const inst = mkdtempSync(join(tmpdir(), "kube-state-")), image = `x@sha256:${"a".repeat(64)}`;
  mkdirSync(join(inst, "modules/mine"), { recursive: true });
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["glean"], settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com" } }));
  writeFileSync(join(inst, "modules/mine/module.yaml"), YAML.stringify({ name: "mine", description: "A local module that keeps state.", secrets: { state: true }, services: { run: { srv: { image, state: "/state" } } } }));
  const r = compile(join(import.meta.dirname, "../.."), inst);
  const modules = stateModulesOf(r.kernelModules.modules);
  assert.deepEqual(modules, ["connections", "mine"]); // the connector keeps the upstream sign-ins' state
  const opts = { ns: "ns", instance: "i", images: { "remote-mcp": image }, secrets: { static: "s", staticKeys: [], runtime: "r" }, stateModules: modules, claim: "data", env: {} };
  const objects = render(r.compose, { ...opts, built: {} });
  const secrets = objects.filter((o) => o.kind === "Secret");
  assert.deepEqual(secrets.map((o) => o.metadata.name), ["aidenhq-state-connections", "aidenhq-state-mine"]);
  assert.equal(secrets[0]!.metadata.labels!["aidenhq.ai/state"], "true");
  assert.ok(objects.findIndex((o) => o.kind === "Secret") < objects.findIndex((o) => o.kind === "Deployment"), "Secrets come before the pods that mount them");
  assert.throws(() => render(r.compose, { ...opts, built: {}, stateModules: ["connections"] }), /no state Secret for mine/);
});

test("slack-live's Service declares 8089, which a gateway backendRef needs", () => {
  const inst = mkdtempSync(join(tmpdir(), "kube-ports-"));
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["slack"], settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com", product_repo: "Aiden-HQ/AidenHQ" } }));
  const r = compile(join(import.meta.dirname, "../.."), inst);
  const objects = render(r.compose, { ns: "ns", instance: "i", images: new Proxy({}, { get: () => `x@sha256:${"a".repeat(64)}` }), built: {}, secrets: { static: "s", staticKeys: [], runtime: "r" }, stateModules: stateModulesOf(r.kernelModules.modules), claim: "data", env: {} });
  const svc = objects.find((o) => o.kind === "Service" && o.metadata.name === "slack-live") as any;
  assert.deepEqual(svc.spec.ports, [{ name: "p8089", port: 8089, targetPort: 8089, protocol: "TCP" }]);
});
