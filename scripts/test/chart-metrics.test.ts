// The chart's metrics scrape: the kernel pod carries the prometheus.io annotations Alloy discovers by, and port 9464 is admitted
// from the monitoring namespace alone (not the ingress namespace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// CI installs Helm (.github/workflows/ci.yml): there a missing one fails the tests; elsewhere they skip.
const helm = spawnSync("helm", ["version", "--short"]).status === 0;
if (!helm && process.env.CI) throw new Error("helm is required in CI to render the chart");

test("the kernel is annotated for the scrape and its metrics port opens to the monitoring namespace only", { skip: !helm }, () => {
  const r = spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,ingress.namespaceSelector.team=platform"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const docs = r.stdout.split(/^---$/m);
  const kernel = docs.find((d) => /^kind: Deployment/m.test(d) && /^  name: kernel$/m.test(d))!;
  assert.match(kernel, /prometheus\.io\/scrape: "true"/);
  assert.match(kernel, /prometheus\.io\/port: "9464"/);
  assert.match(kernel, /prometheus\.io\/path: \/metrics/);
  const policy = docs.find((d) => /name: aidenhq-metrics$/m.test(d))!;
  assert.match(policy, /metadata\.name":"alloy"/);
  assert.doesNotMatch(policy, /platform/);
  assert.equal(policy.match(/port: "9464"/g)?.length, 2, "one allow, one deny");
  assert.equal(docs.filter((d) => /port: "9464"/.test(d) && /^  ingress:/m.test(d) && /kind: CiliumNetworkPolicy/.test(d)).length, 1, "no other policy opens the metrics port");
  assert.match(policy, /ingressDeny:\n    - fromEndpoints: \[\{ matchLabels: \{"app.kubernetes.io\/instance":"x"\} \}\]\n      toPorts: \[\{ ports: \[\{ port: "9464"/, "instance services are denied the port");
  const custom = spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,ingress.namespaceSelector.team=platform,monitoring.namespaceSelector.team=obs"], { encoding: "utf8" }).stdout;
  const customPolicy = custom.split(/^---$/m).find((d) => /name: aidenhq-metrics$/m.test(d))!;
  assert.match(customPolicy, /labels\.team":"obs"\}/);
  assert.doesNotMatch(customPolicy, /alloy/);
});

test("core placement reaches every core pod and the data PVC is protected from Argo CD", { skip: !helm }, () => {
  const base = "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,images.computer-agent-base=c,ingress.namespaceSelector.team=platform";
  const out = (...a: string[]) => spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", base, ...a], { encoding: "utf8" }).stdout;
  const on = out("--set", "core.computeClass=aiden-core", "--set", "core.tolerations[0].key=dedicated,core.tolerations[0].operator=Exists");
  const pods = on.split(/^---$/m).filter((d) => /^kind: Deployment/m.test(d));
  assert.ok(pods.length >= 5);
  for (const d of pods) assert.match(d, /nodeSelector: \{"cloud.google.com\/compute-class":"aiden-core"\}/);
  assert.doesNotMatch(out(), /compute-class/, "unset: the cluster's own scheduling");
  assert.match(on, /argocd\.argoproj\.io\/sync-options: Delete=false,Prune=false/);
});

test("without the chart's policies the kernel opens no unauthenticated metrics port unless metrics.enabled", { skip: !helm }, () => {
  const r = spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,networkPolicies.enabled=false"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const own = spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,networkPolicies.enabled=false,metrics.enabled=true"], { encoding: "utf8" }).stdout;
  const absent = spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,ingress.namespaceSelector.team=p,metrics=null"], { encoding: "utf8" });
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /AIDENHQ_METRICS_LISTEN, value: "0.0.0.0:9464"/, "a missing metrics map follows networkPolicies.enabled");
  assert.match(own, /AIDENHQ_METRICS_LISTEN, value: "0.0.0.0:9464"/);
  assert.match(own, /AIDENHQ_METRICS_NO_AUTH, value: "true"/, "the chart's own scrape carries no token");
  assert.match(own, /prometheus\.io\/port: "9464"/);
  assert.doesNotMatch(own, /aidenhq-metrics/, "the platform owns the 9464 rule");
  assert.match(r.stdout, /AIDENHQ_METRICS_LISTEN, value: ""/);
  assert.match(r.stdout, /AIDENHQ_METRICS_NO_AUTH, value: ""/, "off: the listener would still require the token");
  assert.doesNotMatch(r.stdout, /prometheus\.io/);
});

test("a release upgraded with --reuse-values (no core or monitoring maps) renders", { skip: !helm }, () => {
  const r = spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,ingress.namespaceSelector.team=p,core=null,monitoring=null"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /compute-class/);
  assert.match(r.stdout, /name: aidenhq-metrics/);
});

test("the kernel and apps-mcp write Cilium policies only when the chart owns them, and delete only off", { skip: !helm }, () => {
  const base = "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,ingress.namespaceSelector.team=p";
  const render = (extra: string) => spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--set", `${base},${extra}`], { encoding: "utf8" });
  const on = render("networkPolicies.enabled=true"), off = render("networkPolicies.enabled=false");
  assert.equal(on.status, 0, on.stderr);
  assert.equal(off.status, 0, off.stderr);
  const writable = /- apiGroups: \["cilium\.io"\]\n    resources: \[ciliumnetworkpolicies\]\n    verbs: \[get, list, watch, create, update, patch, delete\]/g;
  assert.equal((on.stdout.match(writable) ?? []).length, 2, "kernel and apps roles, full write");
  // Off: delete only, in both, so the handover still removes the policies made while the chart owned them and none can be added.
  const deletable = /- apiGroups: \["cilium\.io"\]\n    resources: \[ciliumnetworkpolicies\]\n    verbs: \[get, list, delete\]/g;
  assert.equal((on.stdout.match(deletable) ?? []).length, 0);
  assert.equal((off.stdout.match(deletable) ?? []).length, 2, "kernel and apps roles, delete only");
  const rules = [...off.stdout.matchAll(/resources: \[ciliumnetworkpolicies\]\n    verbs: (\[[^\]]*\])/g)].map((m) => m[1]);
  assert.equal(rules.length, 2);
  for (const v of rules) assert.equal(v, "[get, list, delete]");
});

test("the kernel's apps listener is bound, served and admitted from app pods alone, and apps-mcp names it", { skip: !helm }, () => {
  const r = spawnSync("helm", ["template", "x", "../deploy/helm/aidenhq", "--namespace", "acme", "--set", "image.repository=r,image.tag=t,images.gate=g,images.paperclip=p,images.board=b,images.apps-mcp=a,images.computer-browser=cb,ingress.namespaceSelector.team=platform"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const docs = r.stdout.split(/^---$/m);
  const kernel = docs.find((d) => /^kind: Deployment/m.test(d) && /^  name: kernel$/m.test(d))!;
  assert.match(kernel, /name: AIDENHQ_APPS_TOOLS_LISTEN, value: "0\.0\.0\.0:3133"/);
  assert.match(docs.find((d) => /^kind: Service/m.test(d) && /^  name: kernel$/m.test(d))!, /name: apps-tools, port: 3133/);
  assert.match(docs.find((d) => /^kind: Deployment/m.test(d) && /^  name: apps-mcp$/m.test(d))!, /name: AIDENHQ_APPS_TOOLS_URL, value: "http:\/\/kernel\.acme\.svc:3133"/);
  const policy = docs.find((d) => /name: aidenhq-kernel-apps$/m.test(d))!;
  assert.match(policy, /fromEndpoints: \[\{ matchLabels: \{ "aidenhq\.ai\/managed": apps \} \}\]\n      toPorts: \[\{ ports: \[\{ port: "3133", protocol: TCP \}\] \}\]/);
  assert.equal(docs.filter((d) => /port: "3133"/.test(d) && /kind: CiliumNetworkPolicy/.test(d)).length, 1, "no other policy names the apps listener");
});
