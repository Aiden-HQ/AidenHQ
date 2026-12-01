// The renderer's state mount (scripts/kube-render.ts): a module's state folder is its volume subPath, with the module's own Secret
// mounted inside it, where the kernel links each saved state file (kernel/src/kube/secrets.ts linkState).
import { test } from "node:test";
import assert from "node:assert/strict";
import { render } from "../kube-render.ts";

test("a module's state folder mounts its Secret inside it", async () => {
  const objects = render({
    services: { "slack-live": { image: `x@sha256:${"a".repeat(64)}`, labels: { "aidenhq.module": "slack", "aidenhq.service": "slack-live" }, volumes: ["${AIDENHQ_SECRETS_DIR}/modules/slack:/state:ro"] } },
  }, { ns: "ns", instance: "i", images: {}, secrets: { static: "static", staticKeys: [], runtime: "runtime" }, claim: "data", env: {} });
  const pod = (objects.find((o) => o.kind === "Deployment") as any).spec.template.spec;
  assert.deepEqual(pod.volumes.find((v: any) => v.name === "state-secret"), { name: "state-secret", secret: { secretName: "aidenhq-state-slack", optional: true } });
  const mounts = pod.containers[0].volumeMounts;
  assert.deepEqual(mounts.find((m: any) => m.name === "data"), { name: "data", mountPath: "/state", subPath: "state/modules/slack", readOnly: true });
  assert.deepEqual(mounts.find((m: any) => m.name === "state-secret"), { name: "state-secret", mountPath: "/state/.secret", readOnly: true });

});
