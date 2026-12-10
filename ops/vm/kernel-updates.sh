#!/usr/bin/env bash
# Kernel packages from the distro's -updates pocket, and the superseded kernels they leave behind. aidenhq-kernel-updates.timer
# runs this daily through aidenhq-kernel-updates.service (setup installs all three). unattended-upgrades cannot express the
# decision, "admit -updates for linux* only": its Origins-Pattern/Allowed-Origins lists merge with the distro's shipped file
# and its Package-Whitelist is a single global list, so a -updates admission there would install every package from that pocket.
# This runs the one transaction instead: upgrade the installed linux* packages (their meta packages pull the new ABI image and
# modules), then prune what retired. setup writes two preference files: its 52aidenhq-kernel-updates lifts each linux*
# candidate on the host's own release (base, -updates and -security at 990 over a foreign repo's 500 and below 1000, so nothing
# is ever downgraded; a newer -security kernel still wins), and aidenhq-kernel-updates.preferences repeats those lifts and then
# excludes every other origin, which this run reads as its own view (see below). A held package is left out of the request
# rather than failing the whole transaction.
# Automatic-Reboot stays "false": the core updater reboots the host when idle (core/src/updater/reboot.ts); the legacy
# installer keeps the manual step.
# Every step runs whatever the ones before it did; any failure makes the unit fail. NEEDRESTART_SUSPEND keeps needrestart from
# restarting services (a user@<uid> manager included) mid-run, exactly as setup does for its own apt work.
set -uo pipefail
export NEEDRESTART_SUSPEND=1
export DEBIAN_FRONTEND=noninteractive
# apt-cache's "Candidate:" is parsed below: a translated locale would hide every candidate.
export LC_ALL=C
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

# The upgrade targets: the installed packages whose name starts with "linux", less the held ones. dpkg-query's
# `${db:Status-Abbrev}` is three chars (desired, status, error), and both facts come from it, so no two tools' names have to
# agree: `ii ` is installed, `hi ` is installed and held, `rc ` has only its conffiles left after `apt remove`.
#  - A `rc ` name must never reach apt-get: it fails the whole install with "has no installation candidate" before
#    --only-upgrade can skip it, so a host with a removed kernel would never take a new one.
#  - A held name must never be an explicit target: apt-get refuses the WHOLE transaction ("held packages were changed and -y
#    was used") when one requested package is held, so an operator's hold on one linux-* would stop the day's kernel too. Hold
#    stays on (--allow-change-held-packages is never passed), so a held package simply keeps its version. Matching the status,
#    not apt-mark's names, also covers a Multi-Arch hold: dpkg lists `linux-libc-dev:amd64` held, apt-mark the bare name.
targets() {
  dpkg-query -W -f='${db:Status-Abbrev}\t${binary:Package}\n' 'linux*' 2>/dev/null |
    awk -F'\t' 'substr($1, 2, 1) == "i" && substr($1, 1, 1) != "h" { print $2 }' | sort -u
}

# This run sees a narrower candidate policy than the host's own apt does. setup's aidenhq-kernel-updates.preferences carries the
# same 990 lifts as 52aidenhq-kernel-updates, then `Package: linux*` / `Pin: release *` / `Pin-Priority: -1`; read as this
# run's only preferences file (the host's preferences.d is bypassed), only the host's base, -updates and -security pockets can
# supply a linux* candidate. That is what excludes a vendor kernel the operator installed (Liquorix and the like, Origin
# LP-PPA-…): at 500 beside the 990 lifts its versions lose, but the 990 rules only rank matching versions — they never exclude
# another origin's candidate — so a package the distro does not carry would still upgrade from the vendor repo without this.
# The host's own apt is untouched: the file is read only here, so a deliberate `apt-get install` of a vendor kernel still works.
# A package with no candidate in this view must not be an explicit target either: apt-get fails the WHOLE install with
# "has no installation candidate" before --only-upgrade can skip it, exactly as for `rc ` and held names, so `candidates`
# drops it. The view is never passed to the autoremove below: pruning looks at what is installed, not at what is offered.
prefs=/etc/apt/aidenhq-kernel-updates.preferences
scoped=(-o "Dir::Etc::preferences=$prefs" -o Dir::Etc::preferencesparts=)
candidates() { # the subset of its arguments that has a linux* candidate in the scoped view, in argument order
  [ "$#" -eq 0 ] && return 0
  # apt-cache's own status, not awk's: a broken apt must not look like "no candidates". The output is small (one stanza per
  # installed linux* package), so it is captured whole and parsed in a second step.
  local listing rc=0
  listing="$(apt-cache "${scoped[@]}" policy "$@" 2>/dev/null)" || rc=$?
  [ "$rc" -eq 0 ] || return "$rc"
  # dpkg names a Multi-Arch package with its architecture (`linux-libc-dev:amd64`) while apt-cache prints it bare, so the
  # comparison strips the architecture from each requested name and prints the argument as given: taking the apt-cache name
  # would drop the architecture from the upgrade, and taking dpkg's form would never match.
  printf '%s\n' "$listing" |
    awk -v want="$*" -F': ' '
      BEGIN { n = split(want, given, " "); for (i = 1; i <= n; i++) { bare = given[i]; sub(/:[^:]*$/, "", bare); arg[i] = given[i]; name[i] = bare } }
      /^[^ ]/ { pkg = $1; sub(/:$/, "", pkg); next }
      /^  Candidate:/ && $2 != "(none)" {
        for (i = 1; i <= n; i++) if (name[i] != "" && pkg == name[i]) { print arg[i]; name[i] = ""; break }
      }'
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
    # A failing apt-cache is a broken apt, not "nothing to upgrade": report it and fail the run rather than call the day's
    # kernel up to date. The prune below still runs.
    if candidate_list="$(candidates "${pkgs[@]}")"; then
      mapfile -t upgradable < <(printf '%s\n' "$candidate_list" | sed '/^$/d')
    else
      echo "kernel-updates: apt-cache policy failed; skipping the install" >&2
      failed=1
      upgradable=()
    fi
    if [ "${#upgradable[@]}" -eq 0 ]; then
      # The message names which of the two it is: a broken apt already said so above.
      [ "$failed" -eq 0 ] && echo "kernel-updates: no linux* package has a candidate on the host's release (vendor-only kernels), skipping the install"
    else
      # `--mark-auto` keeps APT's automatic-install marks: an automatically installed kernel image or modules package named
      # here as an explicit target would otherwise flip to manual (apt clears the Auto flag of a user-requested package), and
      # the version it supersedes would then never be autoremoved once it leaves APT's protected set. An already-manual
      # package stays manual; a newly installed one is still marked auto.
      run apt_get "${scoped[@]}" -y --no-remove --mark-auto -o Dpkg::Options::=--force-confold install --only-upgrade "${upgradable[@]}"
    fi
  fi
fi
# Superseded kernels: apt protects them itself (APT::Protect-Kernels, on by default, with NeverAutoRemove::KernelCount=2:
# the running and the latest kernel are never taken), and the vendor pins are held, so `apt-mark showhold` protects them too.
run apt_get -y autoremove --purge
exit "$failed"
