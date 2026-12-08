#!/usr/bin/env bash
# The security module's inventory (modules/security): daily from aidenhq-security-sbom.timer (a user timer), or by hand.
# Runs pinned syft in a throwaway container (no network, as this user) over:
#   host            the VM's root filesystem, read-only: OS packages (kernel, Docker, Node...), not Docker's own storage,
#                   the homes or this instance's own checkouts (see HOST_EXCLUDES)
#   image:<ref>     every image a running container uses, plus the image config/computers.json names (a job box is
#                   ephemeral, so only the config says the fleet's current computer image is in scope). Each is saved from
#                   Docker by its immutable image id with the platform the container runs and scanned as a docker archive,
#                   so a tag another pull moves can't put a different build's packages under the target, and syft never
#                   gets the Docker socket (it could otherwise pull an image that vanished). A running container whose image record the daemon no
#                   longer holds (untagged and collected while it kept running) is inventoried from the container's own
#                   filesystem instead: `docker export`, extracted privately, scanned as a directory under the same
#                   target; its commit column names the container (a scan of the container, not proof about the image).
#                   A target starts only with 30 GB free (AIDENHQ_SBOM_MIN_FREE_GB can raise that, never lower it); below it
#                   it is a skipped line. The floor counts what this pass reclaims: the batch in current/ becomes prev/ at the
#                   end of the pass, so its size is room this pass will have, and it is reclaimed lazily, only when a target
#                   needs it, so a full disk's next pass scans instead of skipping every target and then deleting the good batch.
#                   Reclaiming really frees the room (the batch is archived at held and its current/ tree removed), not a rename
#                   on the same filesystem, which would free no blocks, and the archive write is bounded by the free space left
#                   above a 1 GB reserve, so a reclaim never fills the disk it is trying to make room on. A pass where no target
#                   scanned keeps the previous batch
#                   rather than swapping an error-only one in, even when it had to reclaim that batch's room first (it is
#                   archived, not deleted, until a target scans). An image
#                   nothing can read is a line saying so, never a silent gap. Without a readable config/computers.json the pass
#                   publishes no batch: a missing configured image must not read as complete
#   repo:product    this checkout (lockfiles; not data/, node_modules or .git)
#   repo:instance   the instance checkout
#   app:<name>      each app's deployed source (data/apps/.platform/<name>/src, what apps-mcp checked out); a checkout
#                   that resolves anywhere else is a line saying so, never a scan of another tree under the app's name
# The product's own targets (repo:product, the kernel exports under /opt/aidenhq/kernel, the images and apps of the product's
# modules and the agent computers) are scanned only when config/security-scope.json's scan_product is true (compile: security
# work may open PRs on the product repo). Otherwise each is a line with the reason in a fifth column, never a scan: only the
# product repo's owner can fix them, and this instance gets those fixes by upgrading.
# It runs here, not in the scanner, because these need the Docker socket and the host's root filesystem, which the
# long-running scanner never gets. Output: <data>/modules/security/sbom/current/targets.tsv (target, file, error, commit,
# out-of-scope reason, excluded roots) and one syft-json per target; the scanner (read-only mount) matches a new batch within the
# hour. commit is the checkout's git HEAD for repo:product, repo:instance and an app: checkout that is a repo of its own (empty
# otherwise, because an app checkout sits inside this one and git would answer with the product's HEAD). The sixth column is a
# JSON array of the syft --exclude patterns a scanned target was given (today the host target): a finding under one of them was
# never looked at, so its disappearance is coverage loss, not a fix, and the scanner settles it out of scope. One target
# failing is a line with its error, never the batch.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
set -a; [ -f .env ] && . ./.env; set +a
SYFT="anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a"
out="${AIDENHQ_DATA_DIR:-$PWD/data}/modules/security/sbom"
# Remove a tree this pass wrote. Tar restores a container's own directory modes, so a read-only dependency tree (a Go
# module cache, say) leaves directories this user cannot unlink inside; the owner can always chmod its own tree, so a failed
# removal is retried after granting owner write/search.
discard_tree() { # <dir>...
  local d
  for d in "$@"; do
    [ -e "$d" ] || continue
    rm -rf "$d" 2>/dev/null && continue
    chmod -R u+rwX "$d" 2>/dev/null || true
    rm -rf "$d" 2>/dev/null || echo "security-sbom: could not remove $d" >&2
  done
}
mkdir -p "$out"
[ -w "$out" ] || { echo "security-sbom: $out isn't writable by $(id -un) (created by Docker?): sudo chown $(id -u):$(id -g) $out" >&2; exit 1; }
# One pass at a time: a timer that fires while a manual run is going would double the bytes written and race the current/
# swap. A skipped pass keeps yesterday's batch, which the scanner reads again; it is not a failure.
exec 9>>"$out/.lock"
flock -n 9 || { echo "security-sbom: another pass holds $out/.lock; skipping this one"; exit 0; }
# Names this pass's containers: its own, so a leftover is recognisably this scanner's and never another's.
pass="$(printf '%s' "$out" | sha256sum | cut -c1-12)-$$"
next="$out/next"
work="$out/.work"
# The batch this pass replaces, when a target needed its room: archived here (its current/ tree is removed, so the blocks
# are freed) until a target scans or the pass ends without a scan, so a pass that reclaims and then fails every scan keeps it
# as the previous batch instead of deleting it.
held="$out/held.tar.gz"
# A container export can hold runtime data (a credential a process wrote into its own filesystem, say), so it is kept
# outside the directory the long-running security-scanner mounts at /sbom (modules/security/module.yaml), private to this
# user (mode 700) and removed with the pass: that service reads the finished batch only.
exportdir="$(dirname "$out")/sbom-exports"
discard_tree "$next" "$work" "$exportdir" "$held"
mkdir -p "$next" "$work"
mkdir -p -m 700 "$exportdir"
chmod 700 "$exportdir"
: > "$next/targets.tsv"
user="$(id -u):$(id -g)"
keep_previous() { # <why>: the enumeration is not trustworthy, so the batch the scanner reads stays
  echo "security-sbom: $1; keeping the previous batch" >&2
  exec 8>&-
  discard_tree "$next" "$work" "$exportdir"
  exit 0
}
# A pass that reclaimed the batch it replaces and then scanned nothing keeps it: it was archived at held, and unpacking it
# back into current/ is the previous batch, exactly as keep_previous leaves it. An archive that cannot be unpacked stays on
# disk (the only inventory there is) with a line saying so, rather than being deleted for a batch that isn't there.
restore_held() {
  [ -f "$held" ] || return 0
  discard_tree "$out/current"
  if tar -C "$out" -xzf "$held" 2>/dev/null && [ -d "$out/current" ]; then
    discard_tree "$held"
  else
    discard_tree "$out/current"
    echo "security-sbom: could not restore the batch set aside in $held; it is kept there" >&2
  fi
}
# The apply lock comes before any Docker probe: while an apply holds it, Docker may be mid-recreate and a probe that
# fails must not abort the pass instead of reporting the normal mid-apply skip. fd 9 is this pass's own .lock above.
# shellcheck source=ops/lib/apply-lock.sh
. ops/lib/apply-lock.sh
mkdir -p "$(dirname "$APPLY_LOCK")"
exec 8>>"$APPLY_LOCK"
if ! flock -n 8; then
  echo "security-sbom: an apply holds the apply lock; skipping this pass" >&2
  discard_tree "$next" "$work" "$exportdir"
  exit 0
fi
# The smallest free space a target may start with, in GB: syft saves an image through the daemon and unpacks every layer
# under $work, so a large image needs roughly twice its size. Below this the target is recorded as skipped rather than
# filling the filesystem the rest of the host runs on (2026-11-21: / on md2 hit 81% while two containers wrote ~142 GB).
# The setting may raise the floor on a roomier disk, never lower it: a typo, an empty value or a 0 can't switch the guard off.
min_free_gb=30
if [[ "${AIDENHQ_SBOM_MIN_FREE_GB:-}" =~ ^[0-9]+$ ]] && [ "$AIDENHQ_SBOM_MIN_FREE_GB" -gt "$min_free_gb" ]; then
  # Read as decimal: a leading 0 would otherwise be octal (`040` is 32 GB, `048` not a number at all).
  min_free_gb=$(( 10#$AIDENHQ_SBOM_MIN_FREE_GB ))
fi
min_free_kib=$(( min_free_gb * 1048576 ))
# Room a target may count on: what the filesystem has free now, plus the batch this pass replaces. Only current/ is counted:
# at a decision prev/ does not exist yet (it is removed and recreated at the end of the pass), and next/ is this pass's own
# output, not room to spend. The size is measured at a decision, so a target that has already used room is seen against what
# is left then.
reclaim_kib=0; reclaim_measured=0
free_kib() { df -Pk "$out" | awk 'NR == 2 { printf "%s", $4 }'; }
batch_will_reclaim() {
  [ "$reclaim_measured" = 1 ] && return 0
  reclaim_measured=1
  [ -d "$out/current" ] || return 0
  local k
  k="$(du -sk "$out/current" 2>/dev/null | awk 'NR == 1 { print $1 }')" || return 0
  [[ "$k" =~ ^[0-9]+$ ]] && reclaim_kib="$k"
  return 0
}
available_kib() { batch_will_reclaim; printf '%d' $(( $(free_kib) + reclaim_kib )); }
# Whether this pass still has the batch it replaces to reclaim (its room not used yet).
batch_was_reclaimable() { batch_will_reclaim; [ "$reclaim_kib" -gt 0 ]; }
# Reclaim the room of the batch this pass replaces, and only when a target needs it: a pass that never needs it leaves the last
# good batch in place until the end-of-pass swap. The swap copes with current/ already gone (nothing to move to prev/).
# Reclaiming has to free the blocks, not just rename the tree (a rename on the same filesystem frees nothing, so `df` would not
# grow and the target would still skip): the batch is archived at held and its current/ tree removed. The archive is a
# compressed tar written straight from current/, so it needs no scratch copy; the batch's JSON shrinks several times over, so
# the room freed is most of the batch. An archive that cannot be written leaves the batch as it was and the target a skipped
# line (the next pass can retry).
# The archive is not deleted: until some target scans it is the only inventory the scanner has, and a pass that then fails
# every scan unpacks it back rather than leaving the scanner with nothing. The swap discards it once a good batch lands.
# Writing the archive spends free space on the same filesystem before it frees any, and a reclaim runs exactly when free
# space is below the floor, so the write is bounded: `ulimit -f` in 512-byte blocks stops it at the free space above a 1 GB
# reserve the rest of the host keeps (Docker, the kernel DB). An archive that hits the bound is a failed reclaim: current/
# is left exactly as it was, no partial archive is kept, and the target is a skipped line. With free space already at or
# below the reserve, nothing is written at all.
reclaim_batch() {
  batch_will_reclaim
  [ "$reclaim_kib" -gt 0 ] || return 0
  local reserve_kib=1048576 free spare_kib
  free="$(free_kib)"
  [[ "$free" =~ ^[0-9]+$ ]] || return 1
  spare_kib=$(( free - reserve_kib ))
  [ "$spare_kib" -gt 0 ] || return 1
  discard_tree "$held"
  # `ulimit -f` counts 512-byte blocks, hence the spare KiB doubled.
  if ! ( ulimit -f $(( spare_kib * 2 )) 2>/dev/null || exit 1; tar -C "$out" -cf - current 2>/dev/null | gzip -c > "$held" ); then
    discard_tree "$held"; return 1
  fi
  [ -s "$held" ] || { discard_tree "$held"; return 1; }
  discard_tree "$out/current"
  if [ -d "$out/current" ]; then
    # The source could not be removed: current/ is still the inventory, and the archive would only take room.
    discard_tree "$held"
    return 1
  fi
  reclaim_kib=0; reclaim_measured=1
}
# Whether this target has the floor plus <extra> KiB. If only the batch this pass replaces supplies it, that batch is
# reclaimed now and the free space is read again, so the write this decision allows really has the room (reclaiming removes
# the tree, so `df` grows; a file still open elsewhere keeps its blocks for as long as its reader does, which `du` counted
# but `df` then can't, and a reclaim that could not free the room is the same: no room).
has_room() { # <extra_kib>
  local need=$(( min_free_kib + ${1:-0} ))
  [ "$(available_kib)" -ge "$need" ] || return 1
  [ "$(free_kib)" -ge "$need" ] || reclaim_batch || return 1
  [ "$(free_kib)" -ge "$need" ]
}
# A container is this scanner's own only by its label: a name is not proof of ownership, so nothing else's is ever removed.
scanner_container() { [ "$(docker inspect -f '{{index .Config.Labels "aidenhq.oneoff"}}' "$1" 2>/dev/null || true)" = 1 ]; }
n=0
# scan <target> <commit> [docker mount args...] -- <syft source> [syft args...]
# With want_plat set (os/arch), the image syft read must be that platform: a daemon that resolved another variant is a line.
# scan_excluded names the syft --exclude patterns the target's clean row carries in its sixth column (empty: none).
want_plat=""
scan_excluded=""
scan() {
  local target="$1" commit="$2"; shift 2
  local mounts=()
  while [ "$1" != "--" ]; do mounts+=("$1"); shift; done
  shift
  n=$((n + 1))
  local f err name got
  f="$(printf '%03d.json' "$n")"
  if ! has_room 0; then
    printf '%s\t-\t%s\t%s\n' "$target" "skipped: $(( $(available_kib) / 1048576 )) GB free on $out (counting the batch this pass replaces), under the ${min_free_gb} GB floor" "$commit" >> "$next/targets.tsv"
    return 0
  fi
  # syft's image has no writable /tmp for a non-root user: image layers unpack into $work (on disk, not RAM).
  # `aidenhq.oneoff`: the scan's own container is running for as long as the batch takes, and containers.prom names none.
  # A name and a forced removal: `timeout` ends the docker CLI, and a container that ignores the forwarded signal would
  # otherwise keep unpacking into $work after the next target started, unseen.
  name="aidenhq-sbom-$pass-$n"
  scanner_container "$name" && docker rm -f "$name" >/dev/null 2>&1 || true # a leftover of this pass, before `run`
  if err="$(timeout 1800 docker run --rm --name "$name" --label aidenhq.oneoff=1 --network none --user "$user" -e SYFT_CHECK_FOR_APP_UPDATE=false \
      -e TMPDIR=/work -e XDG_CACHE_HOME=/work -v "$work:/work" -v "$next:/out" "${mounts[@]}" \
      "$SYFT" scan "$@" --source-name "$target" -o "syft-json=/out/$f" 2>&1 >/dev/null)"; then
    got="$(jq -r '.source.metadata | "\(.os)/\(.architecture)"' "$next/$f" 2>/dev/null || true)"
    if [ -n "$want_plat" ] && [ "$got" != "$want_plat" ]; then
      rm -f "$next/$f"
      printf '%s\t-\t%s\t%s\n' "$target" "syft read ${got:-an unknown platform}, not the running $want_plat" "$commit" >> "$next/targets.tsv"
    else
      printf '%s\t%s\t\t%s\t\t%s\n' "$target" "$f" "$commit" "$scan_excluded" >> "$next/targets.tsv"
    fi
  else
    scanner_container "$name" && docker rm -f "$name" >/dev/null 2>&1 || true
    printf '%s\t-\t%s\t%s\n' "$target" "$(printf '%s' "${err:-failed}" | tr '\t\n' '  ' | tail -c 300)" "$commit" >> "$next/targets.tsv"
  fi
  # Everything the target wrote: stereoscope leaves its `stereoscope-*` and `syft-*` temp dirs behind when a scan fails, and
  # `*` alone would keep a dotfile (an XDG cache) for the next target to grow. A cleanup that fails is said out loud.
  find "$work" -mindepth 1 -delete 2>/dev/null || echo "security-sbom: could not empty $work after $target" >&2
}
fail() { # <target> <error>: a target that never reached syft is a line with its error, like a failed scan
  printf '%s\t-\t%s\t\n' "$1" "$(printf '%s' "$2" | tr '\t\n' '  ' | tail -c 300)" >> "$next/targets.tsv"
}

inst="${AIDENHQ_INSTANCE_DIR:-}"
scope="${AIDENHQ_CONFIG_DIR:-config}/security-scope.json"
jq -e '(.scan_product | type) == "boolean" and (.own_services | type) == "array" and (.product_apps | type) == "array"' "$scope" >/dev/null 2>&1 \
  || keep_previous "config/security-scope.json is missing or unreadable"
scan_product="$(jq -r .scan_product "$scope")"
declare -A own_service=() product_app=()
while IFS= read -r x; do [ -n "$x" ] && own_service[$x]=1; done < <(jq -r '.own_services[]' "$scope")
while IFS= read -r x; do [ -n "$x" ] && product_app[$x]=1; done < <(jq -r '.product_apps[]' "$scope")
stack="${COMPOSE_PROJECT_NAME:-aidenhq}" # as ops/compose-recreate.sh names the stack
out_of_scope() { # <target>: a product target this instance does not scan
  printf '%s\t-\t\t\t%s\n' "$1" "product: shipped by the product, whose fixes this instance gets by upgrading (it opens no security PRs on the product repo)" >> "$next/targets.tsv"
}
# Whether a container runs the product's own code: an agent computer (the launcher's label: the product's computer images), a
# product module's service in the stack, or a product module's app. Anything else is the host's own.
product_container() { # <compose project> <compose service> <aidenhq.computer label>
  [ "$3" = 1 ] && return 0
  case "$1" in
    "$stack") [ -z "${own_service[$2]:-}" ] ;;
    app-*) [ -n "${product_app[${1#app-}]:-}" ] ;;
    *) return 1 ;;
  esac
}
# What the host target leaves out. The scan root is /, and syft resolves a directory scan's patterns against it: a
# pattern is relative (`./home/**`), never `/home/**`. The homes hold checkouts, task worktrees and tool caches, whose
# lockfiles and binaries belong to other projects' dependency trees rather than to this host, and no apt upgrade or
# ops/vm/pins.json clears one: the host target is what the operator remediates. /usr, /opt, /etc and /var/lib/dpkg stay
# in it. A checkout that should be watched later gets its own target, not a place back in here. The kernel exports under
# /opt/aidenhq/kernel are the product's own copies: the writers prune them, and they are excluded only with the product out of
# scope.
HOST_EXCLUDES=(
  './home/**' './root/**'
  './proc/**' './sys/**' './dev/**' './run/**' './tmp/**'
  './var/lib/docker/**' './var/lib/containerd/**'
  # Cached .deb archives were installed once, not now: syft's deb-archive-cataloger would catalogue them as packages.
  './var/cache/apt/archives/**'
)
# The pass's export directory is a sibling of $out, not below it, so excluding $out's own tree does not cover it: when
# AIDENHQ_DATA_DIR sits on another disk (/srv/aidenhq-data, say) the host scan can reach it, and a staged container root
# there would be attributed to the host. Both roots are excluded when they are under /.
host_excludes=("${HOST_EXCLUDES[@]}" "./${PWD#/}/**" "./${out#/}/**" '**/node_modules/**')
case "$exportdir" in "$PWD"/*) : ;; /*) host_excludes+=("./${exportdir#/}/**") ;; esac
[ -n "$inst" ] && host_excludes+=("./${inst#/}/**")
[ "$scan_product" = true ] || host_excludes+=('./opt/aidenhq/kernel/**')
host_args=()
for p in "${host_excludes[@]}"; do host_args+=(--exclude "$p"); done
# The host row publishes what its scan left out (the sixth column), so the scanner tells a finding under an excluded root from
# one the host no longer has: syft cannot report what it never looked at.
scan_excluded="$(jq -nc --args '$ARGS.positional' "${host_excludes[@]}")"
# --- The image survey, under the apply lock ---
# Between an apply's `docker compose build` and its recreate every rebuilt tag names the new image while its container
# still runs the old one, so the targets are enumerated and every image id resolved here, with the lock held, and the
# scans later go by those immutable ids with the lock released: a tag another pull moves cannot change what is read, and an
# apply never waits on a scan. Each Docker call has its own deadline and the survey one overall, so a daemon that stops
# answering can't hold an apply. A pass that cannot enumerate keeps the previous batch rather than publish a short one.
survey_deadline=$((SECONDS + 600))
dk() { [ "$SECONDS" -lt "$survey_deadline" ] || return 124; timeout 30 docker "$@"; }
if ! platform="$(dk version -f '{{.Server.Os}}/{{.Server.Arch}}')" || [ -z "$platform" ]; then
  keep_previous "could not read the Docker server platform"
fi
# `docker image save --platform` needs API 1.48. An older daemon is on the classic store, where an image id names one
# platform, so a plain save is that image; the platform syft read is checked against the container's after every scan.
save_plat=1
api="$(dk version -f '{{.Server.APIVersion}}' 2>/dev/null || true)"
if [[ "$api" =~ ^1\.([0-9]+) ]] && [ "${BASH_REMATCH[1]}" -lt 48 ]; then save_plat=0; fi
# The fleet's configured computer image (config/computers.json, written by compile): a job box is ephemeral, so the
# configured image often runs in no container at snapshot time and only this file says it is in scope. It must be a
# reference `docker image inspect` can resolve: an invalid one is refused rather than skipped, because the inventory would
# then be missing an image it cannot show is out of scope, and an absent target would read as retired.
computers="${AIDENHQ_CONFIG_DIR:-config}/computers.json"
if ! jq -e '.image | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9._/:@-]*$")' "$computers" >/dev/null 2>"$work/configured.err" \
   || ! jq -r '.image' "$computers" > "$work/configured" 2>>"$work/configured.err"; then
  keep_previous "config/computers.json is missing, unreadable or names an image that is not a tag ($(tr '\t\n' '  ' < "$work/configured.err" | tail -c 200))"
fi
# A reference's platform manifest id on <platform> (its top-level id on a daemon without platform resolution): what the
# container's own descriptor names, so it says whether a tag still names what runs.
pin_of() { # <ref> [platform]
  local id plat="${2:-$platform}"
  id="$(dk image inspect --platform "$plat" -f '{{.Id}}' "$1" 2>/dev/null || true)"
  [ -n "$id" ] || id="$(dk image inspect -f '{{.Id}}' "$1" 2>/dev/null || true)"
  printf '%s' "$id"
}
# Whether a failed `docker image inspect` says the daemon has no image record for the reference, rather than that it could
# not answer. "invalid reference format" counts: it is how the daemon refuses an id it cannot parse once the image is gone.
# A deadline or a transport error is a retryable read and is not proof of anything: a container export under that image's
# target would inventory something other than the target it names.
image_absent() { # <inspect output>
  case "$1" in *"No such image"*|*"No such object"*|*"no such image"*|*"invalid reference format"*) return 0 ;; esac
  return 1
}
listing="$(dk ps -q 2>&1)" || keep_previous "could not enumerate containers (${listing:-docker ps failed})"
# The platform manifest descriptor is read with the container: on the containerd image store `.Image` is the top-level
# index, and the descriptor names the platform manifest (os/arch[/variant] and digest) this container was created from.
# It is the last field, because a label is optional (`-` when absent) and a compact JSON value holds no space. A daemon
# that predates the field fails the template, and its containers are read without one (the server platform then).
fmt_old='{{.Id}} {{.Image}} {{.Config.Image}} {{with index .Config.Labels "com.docker.compose.image"}}{{.}}{{else}}-{{end}} {{with index .Config.Labels "com.docker.compose.project"}}{{.}}{{else}}-{{end}} {{with index .Config.Labels "com.docker.compose.service"}}{{.}}{{else}}-{{end}} {{with index .Config.Labels "aidenhq.computer"}}{{.}}{{else}}-{{end}}'
fmt_full="$fmt_old {{json .ImageManifestDescriptor}}"
rows=""; missing=()
for cid in $listing; do
  if row="$(dk inspect -f "$fmt_full" "$cid" 2>/dev/null)"; then rows+="$row"$'\n'
  elif row="$(dk inspect -f "$fmt_old" "$cid" 2>/dev/null)"; then rows+="$row null"$'\n'
  else missing+=("$cid"); fi
done
# A container that exited between `ps` and the inspect is gone, not an error; one still listed is the daemon not answering.
if [ "${#missing[@]}" -gt 0 ]; then
  still="$(dk ps -q 2>/dev/null)" || keep_previous "could not re-list containers after a failed inspect"
  for cid in "${missing[@]}"; do
    ! printf '%s\n' "$still" | grep -qxF -- "$cid" || keep_previous "docker inspect failed for running container $cid"
  done
fi
# One unit per image *variant*: two containers can run one multi-platform index on different platforms (an amd64 service and
# an emulated arm64 one), and they are different packages. A unit is its image plus the platform manifest it runs.
units=(); nodesc=0
declare -A u_image=() u_plat=() u_label=() u_tag=() u_pin=() u_cid=() u_scan=() u_conf=() u_product=() unit_seen=()
while read -r cid image config label project service computer desc; do
  [ -n "$cid" ] || continue
  [ "$label" = - ] && label=""
  case "$config" in *anchore/syft*) continue ;; esac
  plat="$(printf '%s' "$desc" | jq -r 'select(.platform) | .platform | "\(.os)/\(.architecture)" + (if .variant then "/\(.variant)" else "" end)' 2>/dev/null || true)"
  if [ -z "$plat" ]; then plat="$platform"; nodesc=$((nodesc + 1)); fi
  man="$(printf '%s' "$desc" | jq -r '.digest // empty' 2>/dev/null || true)"
  unit="$image|$plat|${man:--}"
  if [ -z "${unit_seen[$unit]:-}" ]; then
    unit_seen[$unit]=1; units+=("$unit")
    u_image[$unit]="$image"; u_plat[$unit]="$plat"; u_label[$unit]="$label"; u_tag[$unit]=""; u_pin[$unit]="$man"
    u_cid[$unit]="$cid"; u_scan[$unit]="$image"; u_product[$unit]=1
  else
    # Two replicas of one image variant: if the image is gone, both filesystems are in production and each is scanned.
    [[ " ${u_cid[$unit]} " == *" $cid "* ]] || u_cid[$unit]+=" $cid"
  fi
  # A variant is the product's only while every container running it is.
  product_container "$project" "$service" "$computer" || u_product[$unit]=0
  # The configured tag counts as this variant's name only while it names what runs, read once on the variant's platform. The
  # container's descriptor is the authority; the compose label and then the container's own id answer for a daemon that
  # reports none. A tag that matches none must not take the running variant's findings under the tag's target.
  [ "${config#sha256:}" = "$config" ] || continue
  [ -n "${u_tag[$unit]}" ] && [[ "${u_tag[$unit]}" < "$config" ]] && continue
  now="$(dk image inspect --platform "$plat" -f '{{.Id}}' "$config" 2>/dev/null || true)"
  if [ -n "$man" ]; then [ "$now" = "$man" ] || continue
  elif [ -n "$label" ] && [ "$now" = "$label" ]; then :
  elif [ "$(dk image inspect -f '{{.Id}}' "$config" 2>/dev/null || true)" = "$image" ]; then :
  else continue; fi
  u_tag[$unit]="$config"
  [ -n "${u_pin[$unit]}" ] || u_pin[$unit]="$now"
done <<< "$rows"
[ "$nodesc" -eq 0 ] || echo "security-sbom: $nodesc container(s) report no platform manifest descriptor; read on the Docker server platform $platform" >&2
# Every configured computer image is a unit of its own, so one that no container runs is still inventoried. It is read on
# the server platform (no container says which variant is in play), by the id its tag names now.
declare -A tag_seen=()
while IFS= read -r tag; do
  [ -n "$tag" ] && [ -z "${tag_seen[$tag]:-}" ] || continue
  tag_seen[$tag]=1
  unit="$tag|$platform|-"
  units+=("$unit")
  u_image[$unit]=""; u_plat[$unit]="$platform"; u_label[$unit]=""; u_tag[$unit]="$tag"; u_conf[$unit]=1; u_product[$unit]=1
  u_cid[$unit]=""
  # Resolved once: the id is what is scanned, and the pin that dedupes is read from that same id, so a pull retagging the
  # image in between cannot leave the pin and the scan naming different images.
  u_scan[$unit]="$(dk image inspect -f '{{.Id}}' "$tag" 2>/dev/null || true)"
  u_pin[$unit]=""; [ -z "${u_scan[$unit]}" ] || u_pin[$unit]="$(pin_of "${u_scan[$unit]}" "$platform")"
done < "$work/configured"
for unit in "${units[@]}"; do
  [ -z "${u_conf[$unit]:-}" ] && [ -z "${u_pin[$unit]}" ] || continue
  u_pin[$unit]="$(pin_of "${u_tag[$unit]:-${u_label[$unit]:-${u_image[$unit]}}}" "${u_plat[$unit]}")"
  [ -n "${u_pin[$unit]}" ] || u_pin[$unit]="${u_image[$unit]}"
done
# The tag that names each image on each platform is its target's key: a configured tag first (it does not depend on a
# render running, so the key does not flip as one starts and stops), then a container's own tag. Findings reconcile by exact
# target name, so a name that moved would leave the old name's findings unverified.
declare -A u_alias=()
for unit in "${units[@]}"; do
  [ -n "${u_conf[$unit]:-}" ] && [ -n "${u_pin[$unit]}" ] && [ -z "${u_alias["${u_plat[$unit]}|${u_pin[$unit]}"]:-}" ] && u_alias["${u_plat[$unit]}|${u_pin[$unit]}"]="${u_tag[$unit]}"
done
for unit in "${units[@]}"; do
  [ -n "${u_tag[$unit]}" ] && [ -n "${u_pin[$unit]}" ] && [ -z "${u_alias["${u_plat[$unit]}|${u_pin[$unit]}"]:-}" ] && u_alias["${u_plat[$unit]}|${u_pin[$unit]}"]="${u_tag[$unit]}"
done
# The plan: one row per image variant (the same image on the same platform is inventoried once, container units first so a
# configured tag naming what a container runs is that container's row), each either scanned by id or recorded as a line.
planned_keys=(); q_key=(); q_mode=(); q_ref=(); q_plat=()
# A platform manifest any in-scope unit runs stays scanned, whichever unit the dedupe below keeps.
declare -A in_scope=()
for unit in "${units[@]}"; do [ -z "${u_pin[$unit]}" ] || [ "${u_product[$unit]}" = 1 ] || in_scope["${u_plat[$unit]}|${u_pin[$unit]}"]=1; done
declare -A unit_done=()
for unit in "${units[@]}"; do
  plat="${u_plat[$unit]}"; pin="${u_pin[$unit]}"; image="${u_image[$unit]}"
  if [ -n "$pin" ]; then
    if [ -n "${unit_done["$plat|$pin"]:-}" ]; then
      # Another index over the same platform manifest: its containers run that image too, so if the first unit fell back to
      # the containers' filesystems, these are scanned with them.
      qi="${unit_done["$plat|$pin"]}"
      [ "$qi" = x ] || [ "${q_mode[$qi]}" != container ] || q_ref[qi]+=" ${u_cid[$unit]}"
      continue
    fi
    unit_done["$plat|$pin"]=x
  fi
  # The key is a function of the variant alone, never of which other variants run: the daemon's own platform keeps the plain
  # key (the tag, or the image id) and any other platform is always suffixed, so a target's name does not move when a
  # variant comes or goes.
  alias="${u_alias["$plat|$pin"]:-}"
  if [ "$plat" = "$platform" ]; then key="${alias:-${u_tag[$unit]:-$image}}"
  else key="${alias:-${u_tag[$unit]:-${pin:-$image}}}@$plat"; fi
  planned_keys+=("image:$key")
  if [ "$scan_product" != true ] && [ "${u_product[$unit]}" = 1 ] && [ -z "${in_scope["$plat|$pin"]:-}" ]; then out_of_scope "image:$key"; continue; fi
  if [ -n "${u_conf[$unit]:-}" ] && { [ -z "$pin" ] || [ -z "${u_scan[$unit]}" ]; }; then
    fail "image:$key" "no local image is tagged ${u_tag[$unit]}"; continue
  fi
  if [ -n "${u_cid[$unit]}" ]; then
    # The container's own image id, else the platform manifest it runs (on the containerd store the index record can be gone
    # while a tag still holds the manifest, which then is that tag's image id), else a tagged index holding it.
    ref=""; unsure=""
    for cand in "$image" "$pin"; do
      [ -n "$cand" ] || continue
      if raw="$(dk image inspect -f '{{.Id}}' "$cand" 2>&1)"; then ref="$cand"; break; fi
      image_absent "$raw" || unsure="${raw:-failed}"
    done
    if [ -z "$ref" ] && [ -n "$pin" ]; then
      # A tagged index that still holds the exact platform manifest: its top-level id is immutable and `save --platform`
      # exports the running variant from it.
      while IFS= read -r cand; do
        [ -n "$cand" ] && [ "$cand" != "<none>:<none>" ] && [ "$(pin_of "$cand" "$plat")" = "$pin" ] || continue
        ref="$(dk image inspect -f '{{.Id}}' "$cand" 2>/dev/null || true)"
        [ -z "$ref" ] || break
      done < <(dk image ls -a --no-trunc --format '{{.Repository}}:{{.Tag}}' 2>/dev/null || true)
    fi
    u_scan[$unit]="$ref"
    if [ -z "$ref" ]; then
      # Neither is an image record (untagged and collected while the container kept running): the container's filesystem is
      # the only copy of what runs, so it is inventoried instead. Only the daemon's own "no such image" is that shape; an
      # answer that never came leaves the image in place, and a scan of the container's filesystem under its target would
      # be the wrong inventory, so that stays an error line and the next pass retries.
      if [ -n "$unsure" ]; then fail "image:$key" "docker image inspect: $unsure"
      else
        q_key+=("$key"); q_mode+=(container); q_ref+=("${u_cid[$unit]}"); q_plat+=("$plat")
        [ -z "$pin" ] || unit_done["$plat|$pin"]=$(( ${#q_key[@]} - 1 ))
      fi
      continue
    fi
  fi
  q_key+=("$key"); q_mode+=(image); q_ref+=("${u_scan[$unit]}"); q_plat+=("$plat")
done
exec 8>&-

# --- The scans, with the apply lock released ---
# A container whose image is gone: `docker export` into the private directory, extracted there, scanned as a directory under
# the image's target with `container:<id>` as provenance. A container export can hold runtime data, so the tar and the tree
# are removed as soon as the scan ends. Each replica of a gone image is its own SBOM under the one target, which the scanner
# reads together, so a finding only one replica has is not settled by another's scan.
scan_container() { # <key> <container id>
  local key="$1" cid="$2" size tolerated rc bad
  local errf="$exportdir/$cid.err" root="$exportdir/$cid"
  tolerated='Cannot mknod|Cannot create socket|Cannot create fifo|Cannot utime|Cannot change ownership|Operation not permitted|Exiting with failure status|Error exit delayed'
  # The export and the tree it unpacks to are each about the container's size, so both must fit above the floor.
  size="$(timeout 30 docker inspect --size -f '{{.SizeRootFs}}' "$cid" 2>/dev/null | tail -1 || true)"
  if [[ "$size" =~ ^[0-9]+$ ]] && ! has_room $(( 2 * size / 1024 + 1048576 )); then
    fail "image:$key" "skipped: the container's $(( (size + 1073741823) / 1073741824 )) GB root filesystem does not fit above the ${min_free_gb} GB floor"; return 0
  fi
  if ! timeout 900 docker export -o "$exportdir/$cid.tar" "$cid" 2>"$errf"; then
    fail "image:$key" "docker export: $(tr '\t\n' '  ' < "$errf" | tail -c 250)"; discard_tree "$exportdir/$cid.tar" "$errf"; return 0
  fi
  mkdir -m 700 "$root"
  # The export holds the container's device nodes, which this unprivileged pass cannot recreate and which are not package
  # evidence; the exclusion is anchored so a nested /opt/app/dev tree stays. `--mode` keeps directories owner-writable, so a
  # read-only dependency tree (a Go module cache) can still be removed. A truncated or unreadable archive is not tolerated.
  # An entry beneath a symlink the export itself created would be written through it, outside the tree; a real filesystem
  # never holds one, so any such entry fails the container.
  if ! timeout 900 tar -tvf "$exportdir/$cid.tar" > "$errf.list" 2>"$errf"; then
    fail "image:$key" "could not list the container export: $(tr '\t\n' '  ' < "$errf" | tail -c 200)"
    discard_tree "$exportdir/$cid.tar" "$errf" "$errf.list" "$root"; return 0
  fi
  bad="$(awk '
    { s = $0; for (i = 0; i < 5; i++) sub(/^[^ ]+ +/, "", s); n = s; if (substr($0, 1, 1) == "l") sub(/ -> .*$/, "", n)
      sub(/^\.\//, "", n); sub(/\/$/, "", n); p = n
      while (sub(/\/[^\/]*$/, "", p)) if (p in L) { print n; exit }
      if (substr($0, 1, 1) == "l") L[n] = 1 }' "$errf.list")"
  if [ -n "$bad" ]; then
    fail "image:$key" "the container export writes beneath a symlink it created: ${bad:0:200}"
    discard_tree "$exportdir/$cid.tar" "$errf" "$errf.list" "$root"; return 0
  fi
  rm -f "$errf.list"
  rc=0
  timeout 900 tar --anchored --no-same-owner --mode='u+rwX' --exclude='dev' --exclude='./dev' --exclude='dev/*' --exclude='./dev/*' \
    -C "$root" -xf "$exportdir/$cid.tar" 2>"$errf" || rc=$?
  # tar exits 2 for the device nodes it could not create, so only a deadline or kill (124 and up) or an error outside the
  # tolerated list is a failed extraction; a tree cut short must not read as a complete scan.
  if [ "$rc" -ge 124 ] || { [ "$rc" -ne 0 ] && grep -qvE "$tolerated" "$errf"; }; then
    fail "image:$key" "could not extract the container root: $(tr '\t\n' '  ' < "$errf" | tail -c 200)"
    discard_tree "$root" "$exportdir/$cid.tar" "$errf"; return 0
  fi
  discard_tree "$exportdir/$cid.tar" "$errf"
  scan "image:$key" "container:$cid" -v "$root:/src:ro" -- dir:/src
  discard_tree "$root"
}
scan host "" -v /:/host:ro -- dir:/host "${host_args[@]}"
scan_excluded=""
for i in "${!q_key[@]}"; do
  if [ "${q_mode[$i]}" = container ]; then
    for cid in ${q_ref[$i]}; do scan_container "${q_key[$i]}" "$cid"; done
    continue
  fi
  # The image by id, on the platform the container runs, saved to a private archive and scanned as one: a local read, so a
  # vanished image is an error row, never a pull through the daemon. The save is capped at half the room above the floor
  # (the scan unpacks about as much again beside it), and the unpack must fit again once the archive's size is known.
  # What syft read is checked against the running platform after the scan.
  archive="$exportdir/image-$i.tar"
  if ! has_room 0; then
    fail "image:${q_key[$i]}" "skipped: $(( $(available_kib) / 1048576 )) GB free on $out (counting the batch this pass replaces), under the ${min_free_gb} GB floor"; continue
  fi
  save_args=(); [ "$save_plat" = 0 ] || save_args=(--platform "${q_plat[$i]}")
  # The cap is against free space, not the batch this pass replaces: the save writes now, and counting the reclaimable batch
  # would let a save of up to half that batch take the disk below the floor. A save that the cap stops is tried once more
  # after the batch this pass replaces is reclaimed, so an archive that only didn't fit before the reclaim still lands.
  # The retry is keyed on the cap itself, not on an error message: `ulimit -f` stops the write at cap_kib by whichever text
  # the writer prints (docker's Go CLI gets EFBIG and says "file too large", the shell says "File size limit exceeded"), so
  # an archive that reached the cap and still got stopped is the one more room can help. A save that failed for another
  # reason (the image vanished after an apply released the lock, say) is far below the cap and is not retried.
  saved=0
  for attempt in 1 2; do
    cap_kib=$(( ($(free_kib) - min_free_kib) / 2 ))
    capped=0
    err="$( ( ulimit -f "$cap_kib" 2>/dev/null || exit 1; exec timeout 900 docker image save "${save_args[@]}" -o "$archive" "${q_ref[$i]}" ) 2>&1 )" || capped=1
    if [ "$capped" = 0 ]; then saved=1; break; fi
    # Only a save the cap stopped is retried, once, with the batch this pass replaces reclaimed. The cap is `ulimit -f`
    # blocks of 512 bytes, and the writer's text differs by writer: the shell's SIGXFSZ says "File size limit exceeded",
    # docker's Go CLI gets EFBIG and says "file too large". An archive that reached the cap and still stopped, or whose error
    # says so, is the one more room can help; one that stopped short failed for another reason.
    if [ "$attempt" != 1 ] || ! batch_was_reclaimable \
        || { [ "$(stat -c %s "$archive" 2>/dev/null || echo 0)" -lt "$(( cap_kib * 512 ))" ] \
             && ! grep -qE 'File size limit exceeded|file too large' <<< "$err"; }; then break; fi
    discard_tree "$archive"
    reclaim_batch || break
  done
  if [ "$saved" != 1 ]; then
    fail "image:${q_key[$i]}" "docker image save: ${err:-failed, or the archive outgrew the room above the ${min_free_gb} GB floor}"
    discard_tree "$archive"; continue
  fi
  # The unpack is the image's own size, which a compressed archive understates; unknown, it is taken as four archives.
  size="$(timeout 30 docker image inspect "${save_args[@]}" -f '{{.Size}}' "${q_ref[$i]}" 2>/dev/null | tail -1 || true)"
  [[ "$size" =~ ^[0-9]+$ ]] || size=$(( 4 * $(stat -c %s "$archive" 2>/dev/null || echo 0) ))
  size_gb=$(( (size + 1073741823) / 1073741824 ))
  if ! has_room $(( size_gb * 1048576 )); then
    fail "image:${q_key[$i]}" "skipped: the ${size_gb} GB image does not leave room to unpack above the ${min_free_gb} GB floor"
    discard_tree "$archive"; continue
  fi
  IFS=/ read -r os arch _ <<< "${q_plat[$i]}"
  want_plat="$os/$arch"
  scan "image:${q_key[$i]}" "" -v "$archive:/image.tar:ro" -- docker-archive:/image.tar
  discard_tree "$archive"
  want_plat=""
done
discard_tree "$exportdir"
if [ "$scan_product" = true ]; then
  scan repo:product "$(git -C "$PWD" rev-parse HEAD 2>/dev/null || true)" -v "$PWD:/src:ro" -- dir:/src --exclude './data/**' --exclude './.git/**' --exclude '**/node_modules/**'
else
  out_of_scope repo:product
fi
if [ -n "$inst" ]; then scan repo:instance "$(git -C "$inst" rev-parse HEAD 2>/dev/null || true)" -v "$inst:/src:ro" -- dir:/src --exclude './.git/**' --exclude '**/node_modules/**'; fi
apps="$PWD/data/apps/.platform"
# The expected checkout is anchored above data/apps, at this checkout: resolving data/apps too would make a redirected
# apps tree compare equal to itself, and its apps would be scanned under their own names exactly as before.
checkout_real="$(realpath -e "$PWD" 2>/dev/null || printf '%s' "$PWD")"
apps_expected="$checkout_real/data/apps/.platform"
for src in "$apps"/*/src; do
  # A checkout that is gone is nothing to report; a link whose target is gone is a checkout this pass cannot scan, and
  # realpath below is what says so.
  [ -e "$src" ] || [ -L "$src" ] || continue
  app="$(basename "$(dirname "$src")")"
  if [ "$scan_product" != true ] && [ -n "${product_app[$app]:-}" ]; then out_of_scope "app:$app"; continue; fi
  # Docker resolves symlinks in a bind source, so a checkout that is (or holds) a link into another tree would scan that
  # tree while its rows still name this app, and the findings would read as the app's. The scan root has to be the app's
  # own checkout: one that resolves anywhere else is a line naming both paths, and no syft run that could misread it.
  if ! real="$(realpath -e "$src" 2>/dev/null)"; then
    fail "app:$app" "checkout $src does not resolve (a broken link?); it should be the app's own checkout $apps_expected/$app/src"
    continue
  fi
  # The expected path is lexical below this checkout, so a redirected `data/apps` or `.platform` cannot compare equal to
  # itself: its apps are refused, not published under their own names.
  if [ "$real" != "$apps_expected/$app/src" ]; then
    fail "app:$app" "checkout $src resolves to $real; it should be the app's own checkout $apps_expected/$app/src"
    continue
  fi
  # The commit names the tree the rows came from, as for repo: targets. An app checkout that is not a git repo of its
  # own (data/ sits inside the product checkout, so git would otherwise answer with the product's HEAD) records none.
  commit=""
  if [ "$(git -C "$real" rev-parse --show-toplevel 2>/dev/null || true)" = "$real" ]; then
    commit="$(git -C "$real" rev-parse --verify HEAD 2>/dev/null || true)"
  fi
  scan "app:$app" "$commit" -v "$real:/src:ro" -- dir:/src --exclude '**/node_modules/**'
done

# Swap the finished batch in (the scanner reads current/; a scan that overlaps the swap holds its own handle on every SBOM
# file it opened, so the delete below frees the room without taking a target the pass has not scanned yet). A pass where no
# target scanned is not an inventory: swapping it would retire the last good batch for an error-only one, so it keeps the
# previous batch (as keep_previous does). A target that needed room may already have moved current/ aside; that batch is put
# back first, so the pass that scanned nothing still leaves the last good batch the scanner read in place.
if ! awk -F '\t' '$2 != "-" { found = 1 } END { exit !found }' "$next/targets.tsv"; then
  restore_held
  keep_previous "no target scanned"
fi
rm -rf "$out/prev"
[ -d "$out/current" ] && mv "$out/current" "$out/prev"
# The marker the scanner needs before it may retire an image target absent from this batch: every image the survey made a
# unit (running or configured) has a row, so nothing was silently dropped. A unit the inventory could not size or export
# still has its own error line. Written into the batch before it is swapped in, so the marker and the targets it describes
# land together; without it the scanner treats the batch as incomplete and keeps absent targets unverified.
# Coverage is asked per planned key, not by counting rows: two units can share one key (two containers on one image index,
# or a configured tag and the container running it) and are then inventoried once, under that one row. Counting rows would
# read the shared unit as missing and never write the marker; asking that each planned key has a row is the same proof
# without that false shortfall, and a unit with no row of its own still withholds the marker.
declare -A batch_keys=()
while IFS=$'\t' read -r key _; do [ -n "$key" ] && batch_keys["$key"]=1; done < "$next/targets.tsv"
images_complete=1
if [ "${#planned_keys[@]}" -gt 0 ]; then
  for key in "${planned_keys[@]}"; do
    [ -n "${batch_keys["$key"]:-}" ] || { images_complete=0; break; }
  done
else
  images_complete=0
fi
[ "$images_complete" = 1 ] && : > "$next/images.complete"
mv "$next" "$out/current"
discard_tree "$out/prev" "$held"; discard_tree "$work" "$exportdir"
echo "security-sbom: $(wc -l < "$out/current/targets.tsv") targets, $(awk -F '\t' '$2 == "-" && $5 == ""' "$out/current/targets.tsv" | wc -l) failed"
