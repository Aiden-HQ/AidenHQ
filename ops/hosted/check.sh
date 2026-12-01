#!/usr/bin/env bash
# Manual checks of a hosted instance on a real cluster (docs/design/hosted.md, Milestone 1). Needs kubectl on the instance's
# context. NS: the instance's namespace (its services, apps and jobs); REPO: a GitHub repo the instance's GitHub sign-in reaches.
#   check.sh engineer           a TEST task for the Engineer (a one-line README change in $REPO): shows the attempt's pod while
#                               it runs (runtime class, no linkerd-proxy, no service-account token), then waits for its PR write
#   check.sh restart            a TEST task; once its Job runs, the kernel restarts; the job is reattached by UID and finishes
#                               with no duplicate event line
#   check.sh burst [n]          n TEST tasks at once (default 10): p50 and p95 of first_output_ms once they finish
#   check.sh isolation          from a pod with a job's labels and runtime class: the kernel's box port answers, the public
#                               Internet answers, and nothing else does: the kernel's other ports, Paperclip, OTHER (another
#                               instance's service, host:port), SYSTEM (a service in the platform's shared namespace, host:port)
#                               and PRIVATE (a private production address, ip:port). Run it before onboarding anyone.
#   check.sh apps <app> <good> <bad>   an app in the registry: <good> deploys healthy and its door answers through the gate
#                               (sign-in redirect), <bad> (a commit that fails its health check) is rolled back to <good>
set -euo pipefail
NS="${NS:?set NS to the instance namespace}"
k() { kubectl -n "$NS" "$@"; }
# A node program in the kernel's pod, with the kernel's own files (config, kernel.db) and keys.
kernel() { k exec -i deploy/kernel -- node --input-type=module -e "$1" "${@:2}"; }

# A TEST task assigned to the Engineer (by its key in the grants table), filed with the board key: prints its id.
file_task() {
  kernel '
    import { readFileSync } from "node:fs";
    const key = readFileSync("/run/aidenhq/vault/secrets/paperclip_board_key", "utf8").trim();
    const api = (p, b) => fetch(`http://paperclip:3100${p}`, { method: b ? "POST" : "GET", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(b ? { body: JSON.stringify(b) } : {}) }).then((r) => r.json());
    const grants = JSON.parse(readFileSync("/app/config/grants/grants.json", "utf8")).agents;
    const agent = Object.entries(grants).find(([, g]) => g.key === "engineer")?.[0];
    if (!agent) throw new Error("no engineer in the grants table");
    const [company] = await api("/api/companies");
    const t = await api(`/api/companies/${company.id}/issues`, { title: `TEST hosted check ${process.argv[1]}`, description: `TEST: in ${process.argv[2]}, add one line to README.md saying "hosted check ${process.argv[1]}", and publish it as a pull request.`, assigneeAgentId: agent, status: "todo" });
    console.log(t.id);' "$(date +%s)-$RANDOM" "${REPO:?set REPO to a GitHub repo the instance reaches}"
}
# The newest job row of a task, as JSON.
job_of() { kernel 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync("/app/data/kernel/kernel.db", { readOnly: true }); console.log(JSON.stringify(db.prepare("SELECT id, state, box, log, dir, progress FROM jobs WHERE task = ? ORDER BY at DESC LIMIT 1").get(process.argv[1]) ?? null));' "$1"; }
pr_done() { kernel 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync("/app/data/kernel/kernel.db", { readOnly: true }); const r = db.prepare("SELECT state FROM records WHERE task = ? AND kind LIKE ? ORDER BY created_at DESC LIMIT 1").get(process.argv[1], "%.pr"); console.log(r?.state ?? "");' "$1"; }
wait_for() { local what="$1" n=0; shift; until "$@"; do n=$((n + 1)); [ "$n" -lt 360 ] || { echo "timed out: $what" >&2; return 1; }; sleep 10; done; }
# Predicates on a successful read only: a read that fails is never taken as an answer.
state_of() { local j; j="$(job_of "$1")" || return 1; [ "$j" != null ] || { echo none; return 0; }; echo "$j" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).state))'; }
pr_landed() { [ "$(pr_done "$1")" = done ]; }
job_running() { [ "$(state_of "$1")" = running ]; }
job_finished() { local st; st="$(state_of "$1")" || return 1; case "$st" in none|admitted|running) return 1 ;; *) return 0 ;; esac; }

case "${1:-}" in
  engineer)
    task="$(file_task)"; echo "task $task"
    # The attempt's pod is read while it runs: the kernel deletes a job's Jobs when it releases the box.
    wait_for "a running job" job_running "$task"
    name="$(job_of "$task" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(`${JSON.parse(j.box).container}-1`)})')"
    wait_for "the attempt's pod" sh -c 'kubectl -n "$1" get pod -l "job-name=$2" -o name | grep -q .' sh "$NS" "$name"
    kubectl -n "$NS" get pod -l "job-name=$name" -o jsonpath='runtimeClassName={.items[0].spec.runtimeClassName} containers={.items[0].spec.containers[*].name} automount={.items[0].spec.automountServiceAccountToken}{"\n"}'
    wait_for "the PR write" pr_landed "$task"
    echo "job $(job_of "$task")"
    ;;
  restart)
    task="$(file_task)"; echo "task $task"
    wait_for "a running job" job_running "$task"
    k rollout restart deploy/kernel && k rollout status deploy/kernel --timeout=10m
    wait_for "the job's end" job_finished "$task"
    job_of "$task"
    kernel 'import { readFileSync } from "node:fs"; const lines = readFileSync(process.argv[1] + "/events.jsonl", "utf8").split("\n").filter(Boolean); console.log(`events ${lines.length}, duplicates ${lines.length - new Set(lines).size}`);' "$(job_of "$task" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).dir))')"
    ;;
  burst)
    n="${2:-10}"; tasks=()
    for _ in $(seq "$n"); do tasks+=("$(file_task)"); done
    for t in "${tasks[@]}"; do wait_for "task $t" job_finished "$t"; done
    for t in "${tasks[@]}"; do job_of "$t"; done | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=s.trim().split("\n").map((l)=>JSON.parse(JSON.parse(l).progress||"{}").first_output_ms).filter((x)=>x!==undefined).sort((a,b)=>a-b);const q=(p)=>v[Math.min(v.length-1,Math.floor(p*v.length))];console.log(`first_output_ms over ${v.length}: p50 ${q(0.5)} p95 ${q(0.95)}`)})'
    ;;
  isolation)
    inst="$(k get deploy kernel -o jsonpath='{.spec.template.metadata.labels.app\.kubernetes\.io/instance}')"
    rc="${RUNTIME_CLASS-$(k get deploy kernel -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="AIDENHQ_JOBS_RUNTIME_CLASS")].value}')}"
    want="kernel:8200=open ${INTERNET:-1.1.1.1:443}=open kernel:3130=blocked kernel:3120=blocked paperclip:3100=blocked board:3121=blocked ${OTHER:?set OTHER to another instance\'s host:port}=blocked ${SYSTEM:?set SYSTEM to a host:port in the platform\'s shared namespace}=blocked ${PRIVATE:?set PRIVATE to a private production ip:port}=blocked"
    # The pod waits a moment first: a new pod's traffic is dropped until the dataplane has its policy (job pods retry too).
    over="{\"spec\":{\"automountServiceAccountToken\":false${rc:+,\"runtimeClassName\":\"$rc\"}}}"
    got="$(k run "isolation-$RANDOM" --rm -i --restart=Never --quiet --image="${IMAGE:-busybox:1.37.0}" --labels="aidenhq.ai/role=job,aidenhq.ai/job=check,aidenhq.ai/jobs-of=$inst" --annotations=linkerd.io/inject=disabled --overrides="$over" -- sh -c 'sleep 5; for t in "$@"; do a="${t%=*}"; if nc -w 3 "${a%:*}" "${a##*:}" </dev/null >/dev/null 2>&1; then echo "$a=open"; else echo "$a=blocked"; fi; done' sh $want)"
    echo "$got"; bad=0
    for w in $want; do echo "$got" | grep -qx "$w" || { echo "FAIL: expected $w" >&2; bad=1; }; done
    [ "$bad" = 0 ] && echo "isolation ok"; exit "$bad"
    ;;
  apps)
    app="${2:?app}"; good="${3:?good sha}"; bad="${4:?bad sha}"
    deploy() { k exec deploy/apps-mcp -- node dist/src/cli.js deploy "$app" "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(r.status, r.previous ?? "")})'; }
    echo "deploy $good: $(deploy "$good" || true)"
    echo "doors $(k exec deploy/apps-mcp -- cat /aidenhq/data/previews/doors.json)"
    host="$(k exec deploy/kernel -- printenv AIDENHQ_APPS_HOST | sed "s/{app}/$app/")"
    k exec deploy/apps-mcp -- node -e 'require("http").get({host:"gate",port:8080,path:"/",headers:{host:process.argv[1]}},(r)=>{console.log("door", r.statusCode, r.headers.location ?? "");process.exit(r.statusCode===302?0:1)})' "$host"
    echo "deploy $bad: $(deploy "$bad" || true)"
    echo "running $(k get deploy "app-$app" -o jsonpath='{.spec.template.metadata.labels.aidenhq\.ai/app-sha}')"
    ;;
  *) sed -n '2,16p' "$0"; exit 2 ;;
esac
