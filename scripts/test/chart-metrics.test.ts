// The chart's metrics scrape: the kernel pod carries the prometheus.io annotations Alloy discovers by, and port 9464 is admitted
// from the monitoring namespace alone (not the ingress namespace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const helm = spawnSync("helm", ["version", "--short"]).status === 0;

test("the kernel is annotated for the scrape and its metrics port opens to the monitoring namespace only", { skip: !helm }, () => {
  const r = spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", "image.repository=r,image.tag=t,images.gate=g,images.board=b,images.apps-mcp=a,ingress.namespaceSelector.team=platform"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const docs = r.stdout.split(/^---$/m);
  const kernel = docs.find((d) => /^kind: Deployment/m.test(d) && /^  name: kernel$/m.test(d))!;
  assert.match(kernel, /prometheus\.io\/scrape: "true"/);
  assert.match(kernel, /prometheus\.io\/port: "9464"/);
  assert.match(kernel, /prometheus\.io\/path: \/metrics/);
  const policy = docs.find((d) => /name: aidenhq-metrics$/m.test(d))!;
  assert.match(policy, /metadata\.name":"alloy"/);
  assert.doesNotMatch(policy, /platform/);
  assert.equal(policy.match(/port: "9464"/g)?.length, 1);
  assert.equal(docs.filter((d) => /port: "9464"/.test(d) && /kind: CiliumNetworkPolicy/.test(d)).length, 1, "no other policy opens the metrics port");
});
