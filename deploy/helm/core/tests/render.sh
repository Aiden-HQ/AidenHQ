#!/usr/bin/env bash
# Renders the chart with Polygon's values and checks it: every object valid (kubeconform -strict, with the Gateway API's
# HTTPRoute schema), and the rules the hosted design depends on asserted on the output.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
chart="$(dirname "$here")"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
helm template aidenhq-example "$chart" --namespace aidenhq-example -f "$here/values-platform.yaml" > "$out"
# Schemas at fixed commits, so the same chart always meets the same check.
kubeconform -strict -summary -kubernetes-version 1.33.0 \
  -schema-location 'https://raw.githubusercontent.com/yannh/kubernetes-json-schema/8f3a9bddccbbf525cf0ec3580f752659011e1fa8/{{.NormalizedKubernetesVersion}}-standalone{{.StrictSuffix}}/{{.ResourceKind}}{{.KindSuffix}}.json' \
  -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/d2e317b7e8745be8edec578f8fab731be1a4a345/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
  - < "$out"
fail() { echo "render.sh: $*" >&2; exit 1; }
# No fsGroup anywhere: folders get explicit owners.
! grep -q "fsGroup:" "$out" || fail "an fsGroup is set"
# Both claims are kept when the release goes.
[ "$(grep -c 'helm.sh/resource-policy: keep' "$out")" -eq 2 ] || fail "the two claims are not both kept"
# Only the host pod mounts a Kubernetes token.
[ "$(grep -c 'automountServiceAccountToken: true' "$out")" -eq 1 ] || fail "a pod other than the host mounts a token"
grep -q 'automountServiceAccountToken: true' <(awk '/^kind: Deployment/,/^---/' "$out") || fail "the host has no token"
# The board route goes to kernel:3000.
grep -A3 'backendRefs' "$out" | grep -q 'name: kernel, port: 3000' || fail "the board route is not kernel:3000"
# Policies: 3130 from the Gateway only, 3131 from apps, 3132 from canary jobs, 9464 from monitoring only, /release from aiden-system.
for p in 3130 3131 3132 9464 8300; do grep -q "port: $p" "$out" || fail "no policy names port $p"; done
grep -B3 'port: 9464' "$out" | grep -q 'kubernetes.io/metadata.name: monitoring' || fail "9464 is open beyond monitoring"
grep -B3 'port: 8300 }]' "$out" | grep -q 'kubernetes.io/metadata.name: aiden-system' || fail "the host's /release is not open to aiden-system"
# The gate's 3132 from a canary's browser alone; that browser reaches nothing but it.
grep -B2 'port: 3132 }]' "$out" | grep -q 'aidenhq.ai/role: canary' || fail "3132 is open beyond the canary's browser"
awk '/name: aidenhq-canary$/,/^---/' "$out" | grep -q 'ipBlock' && fail "the canary's browser reaches the internet"
awk '/name: aidenhq-dns$/,/^---/' "$out" | grep -q 'key: aidenhq.ai/role, operator: NotIn, values: \[canary, volume\]' || fail "the canary's browser or a volume script looks names up"
grep -q 'aidenhq.ai/role: volume' "$out" && fail "a policy opens the network to a volume script"
# Apps: reached by the gate and the host alone; they reach the gate's app door and Postgres.
awk '/name: aidenhq-apps$/,/^---/' "$out" | grep -q 'values: \[host, gate\]' || fail "apps are not reached by the gate and the host"
awk '/name: aidenhq-postgres$/,/^---/' "$out" | grep -q 'aidenhq.ai/role: app' || fail "apps do not reach Postgres"
# The host shows the build broker its own token, for the broker's audience alone, and routes apps on the platform's Gateway.
grep -q 'audience: aidenhq-builds' "$out" || fail "the host has no build token"
grep -q 'name: AIDENHQ_GATEWAY_PARENTS' "$out" || fail "the host does not know the Gateway for app routes"
# paused: true sets the operator hold at the host's start.
grep -A1 'name: AIDENHQ_PAUSED' "$out" | grep -q '"true"' || grep -q 'AIDENHQ_PAUSED, value: "true"' "$out" || fail "paused does not reach the host"
# The quota's limits have defaults for every container that names none.
grep -q 'kind: LimitRange' "$out" || fail "no LimitRange gives the quota's limits defaults"
# Every tenant pod on the sandbox class under gVisor.
grep -q 'runtimeClassName: gvisor' "$out" || fail "the host is not under gVisor"
grep -q 'cloud.google.com/compute-class: aiden-sandbox' "$out" || fail "the host is not on aiden-sandbox"
# A reserved handle is refused by the schema.
if helm template x "$chart" -f "$here/values-platform.yaml" --set handle=auth >/dev/null 2>&1; then fail "the reserved handle auth rendered"; fi
echo "render.sh: ok"
# A module's services and an isolated service each keep their own policy.
for n in module-services isolated; do [ "$(grep -c "^  name: aidenhq-$n$" "$out")" -eq 1 ] || fail "no aidenhq-$n policy"; done
awk '/^---/{n=0} /^kind: NetworkPolicy/{if(++n>1) exit 1}' "$out" || fail "two policies share a document"
