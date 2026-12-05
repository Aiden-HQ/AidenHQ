# shellcheck shell=bash
# Root's copies of the product, one exported tree per commit: /opt/aidenhq/kernel/<sha>. ops/setup.sh and
# ops/vm/host-setup-run.sh each export the commit they provision from, and a tree once installed was never removed: every
# pin that changed a lockfile left another full checkout for the host inventory to read. Both writers call
# prune_kernel_exports right after their export, and ops/vm/setup.sh calls it before it provisions, so the run that installs
# this file also clears the trees it superseded (that run still executes the runner copied to /usr/local/sbin before it).
#
# Kept: the sha(s) or trees the caller passes (the export just made, and for ops/setup.sh the tree it executes from), the
# commit /etc/default/aidenhq-host-setup records as AIDENHQ_HOST_SETUP_APPLIED (a rollback converges from root's own record,
# never from an old export), and a `.new.*` staging dir until it is a day old (a concurrent run's export in progress). A
# tree that cannot be removed is reported on stderr and never fails the caller's run. AIDENHQ_KERNEL_ROOT overrides the
# root (a test drives it without root); AIDENHQ_HOST_SETUP_ENV overrides the record's path.
#
# One run at a time: the prune takes the lock ops/setup.sh holds for its whole run, so no tree another run is executing is
# removed under it. A caller that already holds it sets AIDENHQ_SETUP_LOCKED=1; when another run has it, this prune is
# skipped and the next run does it. The lock sits directly under /run (root-owned, recreated at boot): /run/lock is
# world-writable, so an unprivileged account could claim a name there first. AIDENHQ_SETUP_LOCK overrides the lock's path
# (a test's temp file).

prune_kernel_exports() { # <sha>|<tree>...: the kernel export(s) this run needs
  local root="${AIDENHQ_KERNEL_ROOT:-/opt/aidenhq/kernel}"
  local env="${AIDENHQ_HOST_SETUP_ENV:-/etc/default/aidenhq-host-setup}"
  local keep=" " arg name applied path lock
  if [ "${AIDENHQ_SETUP_LOCKED:-0}" != 1 ]; then
    lock="${AIDENHQ_SETUP_LOCK:-/run/aidenhq-setup.lock}"
    # A redirection on `exec` applies to the caller's shell for the rest of the function, so reopening stderr this way
    # would hide every line the prune prints: check the lock file in a subshell first, and keep this run's stderr.
    ( exec 7>>"$lock" ) 2>/dev/null || return 0
    # fd 7: the callers use 8 (ops/vm/setup.sh's gitleaks lock, ops/security-sbom.sh's apply lock) and 9 (ops/setup.sh's
    # own lock), and a descriptor reopened under one of them would release the lock while the run still needs its export.
    exec 7>>"$lock" || return 0
    flock -n 7 || return 0
  fi
  for arg in "$@"; do
    name="$(basename -- "$arg")"
    [[ "$name" =~ ^[0-9a-f]{40}$ ]] && keep+="$name "
  done
  applied="$(sed -n 's/^AIDENHQ_HOST_SETUP_APPLIED=//p' "$env" 2>/dev/null | tail -1 | tr -d '[:space:]' || true)"
  [[ "$applied" =~ ^[0-9a-f]{40}$ ]] && keep+="$applied "
  [ -d "$root" ] || return 0
  for path in "$root"/* "$root"/.new.*; do
    [ -d "$path" ] && [ ! -L "$path" ] || continue
    name="$(basename -- "$path")"
    if [[ "$name" =~ ^[0-9a-f]{40}$ ]]; then
      [[ "$keep" == *" $name "* ]] && continue
    elif [[ "$name" == .new.* ]]; then
      # A concurrent run's staging dir: left alone until a day old.
      [ -n "$(find "$path" -maxdepth 0 -mmin +1440 2>/dev/null)" ] || continue
    else
      continue
    fi
    rm -rf -- "$path" 2>/dev/null && continue
    chmod -R u+rwX -- "$path" 2>/dev/null || true
    rm -rf -- "$path" 2>/dev/null || echo "kernel-exports: could not remove $path" >&2
  done
  return 0
}
