// The renderer's state mount (scripts/kube-render.ts): a module's state folder is its volume subPath, with the module's own Secret
// mounted inside it, where the kernel links each saved state file (kernel/src/kube/secrets.ts linkState).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { render } from "../kube-render.ts";
import { stateModules } from "../release-images.ts";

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

// The chart's state Secrets and the kernel's Role come from compile's `secrets.state` (an OAuth upstream implies it), one list.
test("the chart makes a state Secret and RBAC resourceName per module compile says saves state", () => {
  const modules = JSON.parse(readFileSync(new URL("../../deploy/helm/aidenhq/state-modules.json", import.meta.url), "utf8"));
  assert.deepEqual(modules, stateModules(fileURLToPath(new URL("../../modules", import.meta.url))), "regenerate: node scripts/release-images.ts state-modules > deploy/helm/aidenhq/state-modules.json");
  assert.ok(modules.includes("glean") && modules.includes("lightdash"), "an OAuth upstream's module is one");
  if (spawnSync("helm", ["version"]).status !== 0) return; // the chart's render needs helm (CI's runners have it)
  const out = execFileSync("helm", ["template", "r", fileURLToPath(new URL("../../deploy/helm/aidenhq", import.meta.url)), "--set", "image.repository=k,image.tag=t,images.board=b,images.gate=g,images.apps-mcp=a,networkPolicies.enabled=false"], { encoding: "utf8" });
  const names = [...out.matchAll(/^  name: (aidenhq-state-[a-z0-9-]+)$/gm)].map((m) => m[1]);
  const role = out.split("\n---\n").find((d) => /kind: Role\n/.test(d) && /name: aidenhq-kernel\n/.test(d))!;
  const allowed = [...role.matchAll(/^\s+- (aidenhq-state-[a-z0-9-]+)$/gm)].map((m) => m[1]);
  assert.deepEqual(names, modules.map((m: string) => `aidenhq-state-${m}`));
  assert.deepEqual(allowed, names);
  assert.throws(() => render({ services: { x: { image: `x@sha256:${"a".repeat(64)}`, labels: { "aidenhq.module": "other", "aidenhq.service": "x" }, volumes: ["${AIDENHQ_SECRETS_DIR}/modules/other:/state"] } } }, { ns: "n", instance: "i", images: {}, secrets: { static: "s", staticKeys: [], runtime: "r" }, stateModules: modules, claim: "data", env: {} }), /no state Secret for other/);
});
