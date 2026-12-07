#!/usr/bin/env bash
# Kernel packages from the distro's -updates pocket, and the superseded kernels they leave behind. aidenhq-kernel-updates.timer
# runs this daily through aidenhq-kernel-updates.service (setup installs all three). unattended-upgrades cannot express the
# decision, "admit -updates for linux* only": its Origins-Pattern/Allowed-Origins lists merge with the distro's shipped file
# and its Package-Whitelist is a single global list, so a -updates admission there would install every package from that pocket.
# This runs the one transaction instead: upgrade the installed linux* packages (their meta packages pull the new ABI image and
# modules), then prune what retired. setup's 52aidenhq-kernel-updates preference is what keeps each linux* candidate on the
# host's own release (990 over a foreign repo's 500 and below 1000, so nothing is ever downgraded; a newer -security kernel
# still wins). A held package is left out of the request rather than failing the whole transaction.
# Automatic-Reboot stays "false": the operator reboots when /var/run/reboot-required says so.
# Every step runs whatever the ones before it did; any failure makes the unit fail. NEEDRESTART_SUSPEND keeps needrestart from
# restarting services (a user@<uid> manager included) mid-run, exactly as setup does for its own apt work.
set -uo pipefail
export NEEDRESTART_SUSPEND=1
export DEBIAN_FRONTEND=noninteractive
failed=0
run() {
  local rc=0
  "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "kernel-updates: $* exited $rc" >&2
    failed=1
  fi
  return "$rc"
}
# A mirror's transient error or another apt run's lock is waited out instead of failing the day's run.
apt_get() { apt-get -o DPkg::Lock::Timeout=600 "$@"; }

# The installed packages whose name starts with "linux": apt-get's `^linux` regex, the same release-independent form apt has
# always read. `--only-upgrade` then upgrades these installed matches only; a kernel image not installed yet is never added on
# its own, while the new image and modules an upgraded meta package depends on are pulled in.
linux_pkgs() { dpkg-query -W -f='${binary:Package}\n' 'linux*' 2>/dev/null | sort -u; }
# A held package is taken out of the explicit targets: apt-get refuses the WHOLE transaction (`held packages were changed and -y
# was used`) when one requested package is on hold, so an operator's `apt-mark hold linux-firmware` would stop that day's
# kernel too. Hold stays on (`--allow-change-held-packages` is never passed), so a held package simply keeps its version.
targets() {
  local held; held="$(apt-mark showhold 2>/dev/null || true)"
  local p
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    grep -qxF -- "$p" <<<"$held" || printf '%s\n' "$p"
  done < <(linux_pkgs)
}

# Fresh package lists, or there is nothing to upgrade: a failed refresh skips the install (stale lists are no basis for one)
# and the prune below still runs. `--error-on=any` makes a source that failed to refresh exit non-zero: without it apt warns
# and exits 0, and the install would run against a stale list that may not have the kernel it is meant to deliver.
if run apt_get update --error-on=any; then
  # `--no-remove` aborts the transaction rather than let an upgrade remove a package: pruning is the step below, not a
  # side effect of the install. A conffile prompt is never waited on, so a held vendor package keeps its configuration.
  mapfile -t pkgs < <(targets)
  if [ "${#pkgs[@]}" -eq 0 ]; then
    echo "kernel-updates: no linux* packages to upgrade (all held or none installed), skipping the install"
  else
    run apt_get -y --no-remove -o Dpkg::Options::=--force-confold install --only-upgrade "${pkgs[@]}"
  fi
fi
# Superseded kernels: apt protects them itself (APT::Protect-Kernels, on by default, with NeverAutoRemove::KernelCount=2:
# the running and the latest kernel are never taken), and the vendor pins are held, so `apt-mark showhold` protects them too.
run apt_get -y autoremove --purge
exit "$failed"
