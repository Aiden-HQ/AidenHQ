#!/usr/bin/env bash
# Provision software on the agents host, from the product checkout: sudo AIDENHQ_USER=<user> bash ops/vm/setup.sh
# (A new person's host: ops/setup.sh runs this with AIDENHQ_USER set.) AIDENHQ_NO_TAILSCALE=1 leaves Tailscale out (a
# host reached over an SSH tunnel instead). Idempotent. Does NOT run `tailscale up` (interactive login, done by the owner).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
# With DEBIAN_FRONTEND=noninteractive, Ubuntu's needrestart restarts every service using an upgraded library without asking:
# on a host whose setup runs under the user's systemd manager, that includes user@<uid>.service, which takes the installer
# (and every job under it) down mid-run. SUSPEND stops the apt hook from running needrestart at all (24.04.0's hook ignores
# list mode, LP #2068543); setup prints the pending restarts itself at the end.
export NEEDRESTART_SUSPEND=1
die() { echo "ops/vm/setup.sh: $*" >&2; exit 2; }
USER_NAME="${AIDENHQ_USER:-${SUDO_USER:-}}"   # the host user AidenHQ runs as (ops/setup.sh sets it; else the sudo caller)
[ -n "$USER_NAME" ] && [ "$USER_NAME" != root ] || die "set AIDENHQ_USER to the user AidenHQ runs as"
NO_TS="${AIDENHQ_NO_TAILSCALE:-0}"
# Root's EnvironmentFile and provisioning record (the unit's inputs, the resolved public interface, the done hash). One
# path, so the interface read below and the record write further down can never disagree; a test points it at a temp file.
unit_env="${AIDENHQ_HOST_SETUP_ENV:-/etc/default/aidenhq-host-setup}"
# The host pins (vendor key fingerprints, repositories, package versions per release) are data in pins.json beside this
# script, shared with the installer; a run piped over ssh has none, so it runs from the checkout.
src="$(cd "$(dirname "${BASH_SOURCE[0]:-/nonexistent}")" 2>/dev/null && pwd || true)"
pins="$src/pins.json"
[ -f "$pins" ] || die "run it from the product checkout: sudo AIDENHQ_USER=<user> bash ops/vm/setup.sh (no ops/vm/pins.json beside it)"
# Generated files are read from the user's checkout (AIDENHQ_CHECKOUT, ops/setup.sh): this script itself may run from root's
# verified copy of the kernel (/opt/aidenhq/kernel/<sha>), which has none of them. Data only: nothing there runs.
# Normalized: systemd refuses a path unit whose path holds `..` (aidenhq-public-fw.path, aidenhq-host-setup.path).
checkout="$(cd -P "${AIDENHQ_CHECKOUT:-$src/../..}" && pwd -P)"
# It lands in root's unit files: checked before anything changes, so a symlinked checkout can't bring config syntax.
[[ "$checkout" =~ ^/[A-Za-z0-9._/+-]+$ ]] || die "the checkout resolves to $checkout: use a path of letters, digits and . _ / + -"

# The run that installs a version still executes the runner the generation before it installed, so the prune lives on the
# provisioning path every runner invokes: superseded exports are full checkouts, and left alone they stay in the host
# inventory forever. Keep the tree this script runs from and root's applied record; an older tree without the helper is left.
tree="$(cd "$src/../.." && pwd)"
if [ -f "$tree/ops/lib/kernel-exports.sh" ]; then
  # shellcheck disable=SC1090,SC1091
  . "$tree/ops/lib/kernel-exports.sh"
  AIDENHQ_SETUP_LOCKED="${AIDENHQ_SETUP_LOCKED:-0}" prune_kernel_exports "$tree"
fi

# The release, read from the host (a derivative names its Ubuntu base in UBUNTU_CODENAME): each has its own pins. Only
# apt hosts: a dnf, pacman, zypper or apk host is refused before anything changes.
supported="Ubuntu 22.04 (jammy), 24.04 (noble) or 26.04 (resolute); Debian 12 (bookworm) or 13 (trixie)"
if ! command -v apt-get >/dev/null; then
  for pm in dnf yum pacman zypper apk; do command -v "$pm" >/dev/null && die "this host uses $pm; AidenHQ's host setup supports $supported"; done
  die "no apt-get here; AidenHQ's host setup supports $supported"
fi
# shellcheck disable=SC1091 # the host's, read at run time
codename="$( . /etc/os-release && echo "${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}")"
case "$codename" in
  jammy|noble|resolute|bookworm|trixie) ;;
  *) die "'${codename:-unknown}' is not supported; AidenHQ's host setup supports $supported (a new release: an entry in ops/vm/pins.json and this case)" ;;
esac

# A mirror's transient error (a 503) retries instead of failing the install; one setting, written before the first apt call.
echo 'Acquire::Retries "5";' > /etc/apt/apt.conf.d/80-aidenhq-retries
# needrestart (Ubuntu) restarts services after a library upgrade. The vault's gocryptfs links OpenSSL, and Docker Requires the
# vault (ops/vault/docker-requires-vault.conf), so an OpenSSL update would restart Docker and end every running agent job.
# Docker itself is already on needrestart's own skip list. Written before the first apt call. The user manager (user@<uid>,
# the systemd instance the installer itself runs under) is never restarted either: a needrestart run outside setup's apt
# work (an unattended-upgrades run, a later apt) must not take it down (Aiden-HQ/AidenHQ#2574).
install -d -m 0755 /etc/needrestart/conf.d
cat >/etc/needrestart/conf.d/50-aidenhq.conf <<'CONF'
$nrconf{override_rc}{qr(^aidenhq-vault)} = 0;
# Never restart a user's systemd manager (Aiden-HQ/AidenHQ#2574): it takes the installer and every job under it down.
$nrconf{override_rc}{qr(^user@)} = 0;
CONF
# A fresh cloud VM's first boot runs cloud-init's own apt for a few minutes: wait for its lock instead of failing.
apt-get() { command apt-get -o DPkg::Lock::Timeout=600 "$@"; }
apt-get update
apt-get -y install ca-certificates curl gnupg git openssl jq unattended-upgrades nftables python3-systemd iproute2 file binutils sqlite3 unzip
# pins.json, checked before any value reaches apt or a URL: fingerprints are 40 hex digits, package names and versions
# Debian's characters only, and this release has an entry.
jq -e --arg c "$codename" '
  def ok(re): type == "string" and test(re);
  ([.keys.docker, .keys.nodesource, .keys.tailscale, .keys.gvisor] | all(ok("^[0-9A-F]{40}$")))
  and ([.repos.docker, .repos.nodesource, .repos.tailscale, .repos.gvisor] | all(ok("^https://[A-Za-z0-9._/{}-]+ [A-Za-z0-9._{}-]+ [a-z]+$")))
  and (.releases[$c].distro | ok("^(ubuntu|debian)$"))
  and (.go | (.version | ok("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and (.url | ok("^https://[A-Za-z0-9._/{}-]+$")) and ([.sha256.amd64, .sha256.arm64] | all(ok("^[0-9a-f]{64}$"))))
  and ((.apt + .releases[$c].apt) | to_entries | length > 0 and all(.key | test("^[a-z0-9][a-z0-9.+-]*$")) and all(.value | ok("^[A-Za-z0-9.+~:-]+$")))
' "$pins" >/dev/null || die "ops/vm/pins.json is malformed or has no entry for $codename"
distro="$(jq -r --arg c "$codename" '.releases[$c].distro' "$pins")"
# A repository line for this release: {distro} and {codename} filled in.
repo() { jq -r --arg k "$1" --arg d "$distro" --arg c "$codename" '.repos[$k] | split("{distro}") | join($d) | split("{codename}") | join($c)' "$pins"; }

# The QEMU guest agent only on a VM: on bare metal its unit waits on a virtio port that doesn't exist.
vm=; if systemd-detect-virt --vm --quiet 2>/dev/null; then vm=1; apt-get -y install qemu-guest-agent; fi
# Library names: releases since the 64-bit time_t transition (24.04, 26.04, Debian 13) carry a t64 suffix.
t64=; if apt-cache show libasound2t64 >/dev/null 2>&1; then t64=t64; fi
# The libraries and a font set Chrome needs headless (the browser Engineer jobs use, below), and unzip for its archive.
apt-get -y install "libatk1.0-0$t64" "libatk-bridge2.0-0$t64" "libatspi2.0-0$t64" libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 libgbm1 "libasound2$t64" libnss3 libxkbcommon0 "libcups2$t64" libpango-1.0-0 libcairo2 fonts-liberation unzip
# Secret vault (ops/vault): gocryptfs with fuse3 (fusermount and /etc/fuse.conf; gocryptfs doesn't depend on it), and the
# TPM2 libraries systemd-creds loads to seal its password.
if [ -n "$t64" ]; then apt-get -y install gocryptfs fuse3 libtss2-esys-3.0.2-0t64 libtss2-rc0t64 libtss2-mu-4.0.1-0t64
else apt-get -y install gocryptfs fuse3 libtss2-esys-3.0.2-0 libtss2-rc0 libtss2-mu0; fi
# The vault view is mounted by the AidenHQ user with allow_other so the Docker daemon can bind-mount secrets from it.
sed -i 's/^#user_allow_other/user_allow_other/' /etc/fuse.conf

install -m 0755 -d /etc/apt/keyrings
arch="$(dpkg --print-architecture)"

# Third-party packages, from their vendors' apt repos, at exact versions at least 7 days old unless a security fix
# (CONTRIBUTING.md, "Supply chain"; .github/supply-chain-exceptions.yaml). The versions are in pins.json: `apt` for the
# builds every release shares, `releases.<codename>.apt` for the rest (Docker's builds carry the release in their
# version; fail2ban is the distro's, pinned the same way). Choose one with
#   node modules/ci/template/.github/supply-chain/best-version.ts apt <package> --source "<repo url> <suite> <component>"
# pins.ts dates every pin in pins.json from its repository (the distro's pockets for a distro package). Distro packages
# go in the installs above, before any repo is added (CI rejects an unpinned install after one). Held, so `apt-get
# upgrade` leaves them; changing a version up- or downgrades it on the next run.
#
# Each vendor's signing key is trusted only when the downloaded file holds exactly one primary key, the fingerprint
# pinned in pins.json: a different or an added key stops the run before the key file is written.
keytmp="$(mktemp -d)"
trap 'rm -rf "$keytmp"' EXIT
vendor_key() { # name url dest [dearmor]
  local want got
  want="$(jq -r --arg k "$1" '.keys[$k]' "$pins")"
  curl -fsSL "$2" -o "$keytmp/$1"
  got="$(GNUPGHOME="$keytmp" gpg --batch --show-keys --with-colons "$keytmp/$1" 2>/dev/null \
    | awk -F: '$1 == "pub" { p = 1; next } p && $1 == "fpr" { print $10; p = 0 }' || true)"
  [ "$got" = "$want" ] || die "the $1 signing key at $2 isn't exactly the pinned key $want (found: $(echo "$got" | tr '\n' ' ')); refusing to trust it"
  if [ "${4:-}" = dearmor ]; then GNUPGHOME="$keytmp" gpg --batch --yes --dearmor -o "$keytmp/$1.key" "$keytmp/$1"
  else cp "$keytmp/$1" "$keytmp/$1.key"; fi
  install -m 0644 "$keytmp/$1.key" "$3"
}
# Docker Engine + compose plugin
vendor_key docker "https://download.docker.com/linux/$distro/gpg" /etc/apt/keyrings/docker.asc
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/docker.asc] $(repo docker)" >/etc/apt/sources.list.d/docker.list
# Node 24 (NodeSource's repo, without its curl | bash setup script)
vendor_key nodesource https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key /etc/apt/keyrings/nodesource.gpg dearmor
rm -f /etc/apt/sources.list.d/nodesource.sources
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/nodesource.gpg] $(repo nodesource)" >/etc/apt/sources.list.d/nodesource.list
# Tailscale; login is manual: sudo tailscale up
if [ "$NO_TS" != 1 ]; then
  vendor_key tailscale "https://pkgs.tailscale.com/stable/$distro/$codename.noarmor.gpg" /usr/share/keyrings/tailscale-archive-keyring.gpg
  echo "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] $(repo tailscale)" >/etc/apt/sources.list.d/tailscale.list
fi
# gVisor (runsc): the Docker runtime for untrusted apps (`runtime: runsc`, set by apps-mcp's sandbox). Its `release`
# suite holds only the newest build; each release has its own suite, named by its date (repos.gvisor). runsc: gVisor's,
# never resolute's own (universe carries a 2024 build).
vendor_key gvisor https://gvisor.dev/archive.key /usr/share/keyrings/gvisor-archive-keyring.gpg dearmor
echo "deb [arch=$arch signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] $(repo gvisor)" >/etc/apt/sources.list.d/gvisor.list
rm -f /etc/apt/sources.list.d/github-cli.list # gh: the checksummed release .deb below
apt-get update
# shellcheck disable=SC2016 # jq's variables, not the shell's
pinned='.apt + .releases[$c].apt | to_entries[] | select(.key != "tailscale" or $ts != "1")'
mapfile -t held < <(jq -r --arg c "$codename" --arg ts "$NO_TS" "$pinned | .key" "$pins")
mapfile -t apt_pins < <(jq -r --arg c "$codename" --arg ts "$NO_TS" "$pinned"' | "\(.key)=\(.value)"' "$pins")
# Docker's daemon.json, merged key by key and applied without stopping a container. `live-restore` is written HERE, before
# the pinned install that follows: that install includes docker-ce, so its postinst can restart dockerd, and a live-restore
# written after that restart cannot bring back what it already stopped. The runsc runtime entry is written right after that
# install, once /usr/bin/runsc exists. A changed file is reloaded (docker's Reload table carries both keys), a restart only
# as the fallback a host with no container alive can take, and a converged host is left alone.
daemon_merge() { # jq args (filter last), the merge into /etc/docker/daemon.json
  local f=/etc/docker/daemon.json
  install -d -m 0755 "$(dirname "$f")"
  [ -s "$f" ] || echo '{}' >"$f"
  if ! jq "$@" "$f" >"$f.new"; then rm -f "$f.new"; return 1; fi
  if cmp -s "$f" "$f.new"; then rm -f "$f.new"; return 0; fi
  mv "$f.new" "$f"
  if systemctl is-active --quiet docker; then
    # SIGHUP reloads `live-restore` and `runtimes` (docker's Reload table); the docs' own advice for enabling live-restore is
    # `systemctl reload docker`, not a restart. A stopped daemon (first install) needs nothing: its first start below reads
    # the file.
    systemctl reload docker || systemctl restart docker
  fi
}
daemon_merge '.["live-restore"] = true'
apt-get -y install --allow-downgrades --allow-change-held-packages "${apt_pins[@]}"
# runsc is installed now (the `runsc` pin above): register it with Docker. live-restore was already written, before the
# pinned install restarted the daemon. A missing binary is refused rather than registered as an empty path.
runsc_bin="$(command -v runsc)" || die "runsc is missing after the pinned install; Docker's sandbox runtime cannot be registered"
# shellcheck disable=SC2016 # jq's $p, not the shell's
daemon_merge --arg p "$runsc_bin" '.runtimes.runsc.path = $p'
# GitHub CLI: its apt repo keeps only the newest build, so the release .deb for this architecture (v2.105.0, released
# 2026-11-18; sha256s from the release's gh_2.105.0_checksums.txt), checksummed.
case "$arch" in
  amd64) gh_sum=1dac939af3e84fb3861927c984b357531341be9403b889e4aa86e8822145a09d ;;
  arm64) gh_sum=d17e9b089ce0356679c9fa1898f3a7d38dccf943d529acaa94c24e8a4584e0ae ;;
  *) die "'$arch' is not supported; AidenHQ's host setup supports amd64 and arm64" ;;
esac
if [ "$(dpkg-query -W -f='${Version}' gh 2>/dev/null)" != 2.105.0 ]; then
  curl -fsSLo /tmp/gh.deb "https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_$arch.deb"
  echo "$gh_sum  /tmp/gh.deb" | sha256sum -c -
  apt-get -y install --allow-downgrades --allow-change-held-packages /tmp/gh.deb
  rm -f /tmp/gh.deb
fi
apt-mark hold "${held[@]}" gh
# gitleaks, the `secrets` check of change requests on this server (codehost-local: the runner runs it in the job jail): the
# CI template's version, v8.30.1, built from source with the computer image's recipe (services/computer/image/
# gitleaks/go.mod: go 1.26.11, brotli 1.3.0, klauspost/compress 1.20.4, x/crypto 0.59.0, x/text 0.44.0). The release tarballs
# are cut with go1.24.11 and carry brotli 1.1.2-pre, compress 1.17.11 and x/text 0.22.0, all with fixable advisories, so a
# binary is up to date only when it says 8.30.1 AND its build metadata shows the fixed deps. The host has no Go: the
# official go.dev archive pinned in pins.json (version, URL template, per-arch sha256) is fetched and checked, then extracted
# into the temp build dir only, so GOROOT never stays on disk (its own go.mod files carry the advisories the binary does not).
# The install dir keeps the binary and a stamp of its sha256, the recipe and the toolchain: the stamp is written only after
# the floors pass, so a matching stamp is the assertion and a skip needs no Go at all. GOTOOLCHAIN=local keeps a too-old
# toolchain a failed build, never a download of another.
gl_dir="${AIDENHQ_GITLEAKS_DIR:-/opt/aidenhq/gitleaks}" # a test points it at a temp dir
gl_version=8.30.1
go_version="$(jq -r '.go.version' "$pins")"
go_url="$(jq -r --arg v "$go_version" --arg a "$arch" '.go.url | split("{version}") | join($v) | split("{arch}") | join($a)' "$pins")"
go_sum="$(jq -r --arg a "$arch" '.go.sha256[$a] // ""' "$pins")"
[ -n "$go_sum" ] || die "'$arch' has no Go toolchain sha256 in ops/vm/pins.json; AidenHQ's host setup supports amd64 and arm64"
# The Go that reads a binary's build info: the toolchain inside the temp build dir, else one on PATH (a test's stub). Never
# the install dir: the toolchain is not kept there.
gl_go() { if [ -n "${gl_tmp:-}" ] && [ -x "$gl_tmp/go/bin/go" ]; then echo "$gl_tmp/go/bin/go"; else command -v go || true; fi; }
# The recipe as installed: the shared go.mod/go.sum and the toolchain, so a dependency bump inside the floors rebuilds too.
gl_recipe() { cat "$src/../../services/computer/image/gitleaks/go.mod" "$src/../../services/computer/image/gitleaks/go.sum" | sha256sum | cut -d' ' -f1; }
# A version at or above a floor, by its first three numeric components (1.2.7 <= 1.3.0, 1.20.2 <= 1.20.4).
gl_at_least() { # version floor
  local i h w
  for i in 0 1 2; do
    # The leading digits of each component (a pre-release suffix, as brotli's v1.1.2-pre, is not a number).
    h="$(printf '%s' "$1" | sed 's/^v//' | cut -d. -f$((i + 1)) | sed -n 's/^\([0-9][0-9]*\).*/\1/p')"
    w="$(printf '%s' "$2" | cut -d. -f$((i + 1)) | sed -n 's/^\([0-9][0-9]*\).*/\1/p')"
    [ "${h:-0}" -gt "${w:-0}" ] && return 0
    [ "${h:-0}" -lt "${w:-0}" ] && return 1
  done
  return 0
}
# Whether a binary is a compliant 8.30.1 build: the version string, go >= 1.26.9, and the four dep floors the Dockerfile
# asserts. Missing or unreadable `go version -m` output is not compliant, so it rebuilds.
gl_compliant() { # binary
  local go meta dep ver
  [ "$("$1" version 2>/dev/null)" = "$gl_version" ] || return 1
  go="$(gl_go)"; [ -n "$go" ] || return 1
  # local: the probe never switches or downloads a toolchain, whatever workspace it is run in.
  meta="$(GOTOOLCHAIN=local "$go" version -m "$1" 2>/dev/null)" || return 1
  [ -n "$meta" ] || return 1
  # `go version -m` names the toolchain on its first line: `<path>: go1.26.11`.
  ver="$(printf '%s\n' "$meta" | sed -n '1s/.*: go\([0-9][0-9.]*\).*/\1/p')"
  [ -n "$ver" ] && gl_at_least "$ver" 1.26.9 || return 1
  for dep in github.com/andybalholm/brotli:1.2.7 github.com/klauspost/compress:1.20.2 golang.org/x/text:0.41.0 golang.org/x/crypto:0.56.0; do
    ver="$(printf '%s\n' "$meta" | sed -n "s|^[[:space:]]*dep[[:space:]]*${dep%%:*}[[:space:]]*\\(v[0-9][^[:space:]]*\\).*|\\1|p" | head -1)"
    [ -n "$ver" ] && gl_at_least "$ver" "${dep##*:}" || return 1
  done
}
# The shared recipe, read from this checkout (root's copy carries it), never re-derived here.
gl_src="$src/../../services/computer/image/gitleaks"
[ -f "$gl_src/go.mod" ] && [ -f "$gl_src/go.sum" ] || die "the gitleaks recipe ($gl_src/go.mod, go.sum) is missing from the checkout"
# The install dir holds the binary and this stamp: the binary's sha256, the recipe and the toolchain. The stamp is written
# only after the built binary passed every floor, so an equal stamp proves the installed binary was asserted then; a skip
# therefore needs no Go on disk. A different binary (a rebuild, a replaced file) or stamp (a recipe or toolchain bump, say
# compress 1.20.5 for a new advisory) does not match, so it rebuilds instead of trusting the old minimums.
gl_stamp="$gl_dir/.recipe"
gl_stamp_now() { echo "$(sha256sum "$gl_dir/gitleaks" | cut -d' ' -f1) go$go_version $(gl_recipe)"; }
# Remove what the previous version kept under the install dir: the GOROOT source tree (its go.mod files carry the advisories)
# and the module/build cache. Done on every run, converged or not, so this host drops them on its next setup.
rm -rf "$gl_dir/go" "$gl_dir/cache"
# The installer and the boot-time unit are not serialized, so one run at a time: a run holds flock on a lock file beside the
# install dir (not inside it: that holds the binary and stamp only) for the whole block. A second run waits for the holder
# and then finds the install converged instead of sweeping a live build's dir.
install -d -m 0755 "$gl_dir"
exec 8>>"$gl_dir.build.lock"
flock -w 1800 8 || die "another gitleaks build has held $gl_dir.build.lock for 30 minutes"
# An abandoned temp build dir is removed too: a host that reboots mid-build never runs the EXIT trap, and its toolchain would
# otherwise stay under the install dir for the scanner to inventory. Only the lock holder sweeps, so no live build is taken,
# and a rebooted host holds no lock, so its leftovers go.
for gl_stale in "$gl_dir"/.build.*; do
  [ -d "$gl_stale" ] && rm -rf "$gl_stale"
done
if ! { [ -f "$gl_dir/gitleaks" ] && [ "$("$gl_dir/gitleaks" version 2>/dev/null)" = "$gl_version" ] &&
  [ "$(cat "$gl_stamp" 2>/dev/null)" = "$(gl_stamp_now)" ]; }; then
  gl_tmp="$(mktemp -d "$gl_dir/.build.XXXXXX")"
  trap 'rm -rf "$keytmp" "${gl_tmp:-}"' EXIT
  echo "gitleaks $gl_version: building from source with Go $go_version"
  curl -fsSLo "$gl_tmp/go.tgz" "$go_url"
  echo "$go_sum  $gl_tmp/go.tgz" | sha256sum -c - || die "the Go $go_version archive for $arch does not match its pinned sha256"
  tar -xzf "$gl_tmp/go.tgz" -C "$gl_tmp" || die "the Go $go_version archive could not be extracted"
  [ -x "$gl_tmp/go/bin/go" ] || die "the Go $go_version archive has no go/bin/go"
  [ "$(GOTOOLCHAIN=local "$gl_tmp/go/bin/go" version 2>/dev/null)" = "go version go$go_version linux/$arch" ] ||
    die "the Go $go_version archive for $arch is not a $go_version linux/$arch toolchain"
  cp "$gl_src/go.mod" "$gl_src/go.sum" "$gl_tmp/"
  (
    cd "$gl_tmp"
    # GOROOT, GOPATH and GOCACHE all live inside $gl_tmp: a failed download or build leaves nothing under /opt, and the EXIT
    # trap removes the toolchain after success and failure alike.
    export GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPATH="$gl_tmp/cache" GOCACHE="$gl_tmp/cache/build" PATH="$gl_tmp/go/bin:$PATH"
    go mod download all
    go build -trimpath -ldflags "-s -w -X=github.com/zricethezav/gitleaks/v8/version.Version=$gl_version" -o "$gl_tmp/gitleaks" github.com/zricethezav/gitleaks/v8
  ) || die "the gitleaks $gl_version build failed"
  # Assert the temp build before it replaces the installed one: version, go floor and dep floors (gl_compliant is exactly that).
  gl_compliant "$gl_tmp/gitleaks" || die "the built gitleaks is not a compliant $gl_version (its version or go version -m is below the floors)"
  install -m 0755 "$gl_tmp/gitleaks" "$gl_dir/gitleaks"
  chown root:root "$gl_dir/gitleaks"
  gl_stamp_now >"$gl_stamp"
  chown root:root "$gl_stamp"
  rm -rf "$gl_tmp"
  trap 'rm -rf "$keytmp"' EXIT
fi

# Distro updates, after the holds so they never move a pinned package.
apt-get -y upgrade

# Security updates install by themselves (unattended-upgrades, the distro's own security origins; the held vendor packages
# above stay held, so the pins keep moving them). The host never reboots on its own: the owner reboots when
# /var/run/reboot-required exists.
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
cat >/etc/apt/apt.conf.d/52aidenhq-unattended <<'CONF'
Unattended-Upgrade::Automatic-Reboot "false";
CONF
# Kernel packages published to the distro's -updates pocket install without a manual apt run, and the kernels a new one
# supersedes are pruned: unattended-upgrades cannot scope a -updates admission to linux* only (its origin lists merge with the
# distro's and its package whitelist is global), so a root timer runs that one transaction (ops/vm/kernel-updates.sh). This pin
# is what keeps each linux* candidate on the host's own release: its base, -updates and -security pockets (500 each) outrank
# another repo's linux-* at 990, below 1000, so a newer installed kernel is never downgraded and the newest of the three wins
# (a kernel published only to -security still installs). Every other package stays on the default policy. The pockets are named
# per distro because only one identifier tells them apart from -backports/-proposed and from another release of the same
# Origin (a testing repo a Debian host opts into): Ubuntu's pockets share the base Codename (n=jammy) and differ by Suite
# (a=jammy, a=jammy-updates, a=jammy-security); Debian's differ by Codename (n=bookworm, n=bookworm-updates,
# n=bookworm-security) while its Suite is the moving stable/oldstable. The unit is root's. Reboots stay manual:
# 52aidenhq-unattended keeps Automatic-Reboot "false".
case "$distro" in
  ubuntu) kernel_pockets="a=${codename} a=${codename}-updates a=${codename}-security" ;;
  *) kernel_pockets="n=${codename} n=${codename}-updates n=${codename}-security" ;;
esac
{
  for pocket in $kernel_pockets; do
    printf 'Package: linux*\nPin: release o=%s,%s\nPin-Priority: 990\n\n' "$distro" "$pocket"
  done
} >/etc/apt/preferences.d/52aidenhq-kernel-updates
# The timer's own view (ops/vm/kernel-updates.sh reads it as its only preferences file): the same 990 lifts, then every origin
# at -1, so a linux* candidate can only come from the host's own pockets. The 990 rules rank versions but never exclude one, so
# without the last block a vendor kernel the host does not carry (Liquorix and the like) would still upgrade from its repo at
# 500. The negative pin is in this file only: the host's own apt keeps 52aidenhq-kernel-updates, so a deliberate
# `apt-get install` of a vendor kernel is unaffected. The -1 block must stay after the 990 blocks: apt applies the first
# matching rule, so a catch-all written first would take every version, the host's own included.
{
  for pocket in $kernel_pockets; do
    printf 'Package: linux*\nPin: release o=%s,%s\nPin-Priority: 990\n\n' "$distro" "$pocket"
  done
  printf 'Package: linux*\nPin: release *\nPin-Priority: -1\n'
} >/etc/apt/aidenhq-kernel-updates.preferences
install -m 0755 "$src/kernel-updates.sh" /usr/local/sbin/aidenhq-kernel-updates
install -m 0644 "$src/../units/aidenhq-kernel-updates.service" /etc/systemd/system/aidenhq-kernel-updates.service
install -m 0644 "$src/../units/aidenhq-kernel-updates.timer" /etc/systemd/system/aidenhq-kernel-updates.timer
systemctl daemon-reload
# Started as well as enabled: `enable` alone only wires the boot, and the timer's first activation is what runs the catch-up
# (Persistent=true with no stamp fires it immediately), so a host picks up the day's kernel without waiting for a reboot.
# The service is a root oneshot; setup does not wait on it.
systemctl enable --now aidenhq-kernel-updates.timer

# The bridge to the new core (ops/units/aidenhq-cutover.*): the kernel's updater writes a request naming the core release that
# imports this host's product, and this root trigger runs ops/vm/cutover-run.sh with it. Its inputs are root's
# /etc/default/aidenhq-host-setup (written below); only a release name is read from the user's request.
cutover_request="$(getent passwd "$USER_NAME" | cut -d: -f6)/.config/aidenhq-cutover.request"
install -m 0755 "$src/cutover-run.sh" /usr/local/sbin/aidenhq-cutover
sed -e "s|@REQUEST_FILE@|$cutover_request|g" "$src/../units/aidenhq-cutover.service" >/etc/systemd/system/aidenhq-cutover.service
sed -e "s|@REQUEST_FILE@|$cutover_request|g" "$src/../units/aidenhq-cutover.path" >/etc/systemd/system/aidenhq-cutover.path
systemctl daemon-reload
# The service as well: at boot it resumes a cutover a reboot interrupted (the runner decides; nothing recorded is nothing to do).
systemctl enable aidenhq-cutover.path aidenhq-cutover.service
systemctl restart aidenhq-cutover.path

# systemd-journal: the owner reads the runner's and the kernel's logs (user units) without sudo wherever journald keeps
# them. After a full disk journald falls back to /run, which has no per-user file, and stays there until a flush; the
# flush moves it back to /var/log/journal, where `journalctl --user` reads the owner's own file again.
usermod -aG docker,systemd-journal "$USER_NAME"
journalctl --flush
loginctl enable-linger "$USER_NAME"
systemctl enable --now docker unattended-upgrades
if [ -n "$vm" ]; then systemctl enable --now qemu-guest-agent; fi

# The owner runs `tailscale serve` for Paperclip and the board without sudo (apps have their own node, apps-edge).
if [ "$NO_TS" != 1 ]; then tailscale set --operator="$USER_NAME"; fi

# Journald: cap the journals (the system journal reached 3.2 GB, the user journal 1.3 GB). A drop-in, so the distro file stays.
mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=1G\nRuntimeMaxUse=256M\nMaxRetentionSec=2week\n' >/etc/systemd/journald.conf.d/aidenhq.conf
systemctl restart systemd-journald
journalctl --vacuum-size=1G >/dev/null 2>&1 || true

# Kernel writeback and THP. Dirty limits in bytes (the 10% default of a 64 GB host is 6 GB of dirty pages flushed in one
# burst); THP defrag=defer (madvise stalled on compaction, 62% failures) set at every boot by a unit, as sysfs is not persistent.
printf 'vm.dirty_background_bytes = 268435456\nvm.dirty_bytes = 1073741824\n' >/etc/sysctl.d/90-aidenhq.conf
sysctl -q -p /etc/sysctl.d/90-aidenhq.conf
install -m 0644 "$src/../units/aidenhq-thp.service" /etc/systemd/system/aidenhq-thp.service
systemctl daemon-reload
systemctl enable --now aidenhq-thp

# Agent computers: the boxes' Docker network and the host rule keeping them off the LAN, the tailnet and the
# host (ops/vm/computer-net.sh), re-applied whenever Docker starts.
install -m 0755 "$src/computer-net.sh" /usr/local/sbin/aidenhq-computer-net
install -m 0644 "$src/../units/aidenhq-computer-net.service" /etc/systemd/system/aidenhq-computer-net.service
# The CI runners' network (modules/ci): the same rule with no host port open.
install -m 0644 "$src/../units/aidenhq-ci-net.service" /etc/systemd/system/aidenhq-ci-net.service
# The test-user canary's browser network (modules/apps-platform, app_page_canary): only the gate's test listener (10.231.6.1:3132).
install -m 0755 "$src/canary-net.sh" /usr/local/sbin/aidenhq-canary-net
install -m 0644 "$src/../units/aidenhq-canary-net.service" /etc/systemd/system/aidenhq-canary-net.service
# The apps' tools network (apps with `calls:`): the same rule, its one way in the kernel's apps listener (10.231.7.1:3133).
install -m 0644 "$src/../units/aidenhq-apps-tools-net.service" /etc/systemd/system/aidenhq-apps-tools-net.service
systemctl daemon-reload
systemctl enable aidenhq-computer-net aidenhq-ci-net aidenhq-canary-net aidenhq-apps-tools-net
systemctl restart aidenhq-computer-net aidenhq-ci-net aidenhq-canary-net aidenhq-apps-tools-net

# The public interface's firewall (ops/vm/public-fw.sh): on a host with a public address, only SSH and what the exposure
# mode needs get in on that interface; loopback, the tailnet and Docker's bridges are untouched. Fail closed: the public
# interface is AIDENHQ_PUBLIC_IF (in the environment, else in the checkout's .env), else the default-route interface (IPv4,
# else IPv6), whatever its addresses. `AIDENHQ_PUBLIC_IF=none` is the explicit opt-out for a LAN-only VM whose
# compose.override.yaml publishes on the LAN (a rerun then removes the rule). SSH stays open in every mode, so applying it
# can't lock the owner out. Decided here, not at boot: the unit runs before the network is up.
# The mode (settings.exposure): AIDENHQ_EXPOSURE (ops/setup.sh passes the mode it is setting up, so a switch away from
# public closes 443 and 8446 before its apply removes Caddy), else the compiled config/exposure (this script run by hand),
# else tailscale (local without Tailscale). Public opens 443 and 8446 only once a Caddy front door is compiled (a `caddy`
# service in compose.modules.yaml): until then nothing safe listens there.
exposure="${AIDENHQ_EXPOSURE:-}"
[ -n "$exposure" ] || exposure="$(head -c 32 "$checkout/config/exposure" 2>/dev/null | tr -d '[:space:]' || true)"
if [ -z "$exposure" ]; then if [ "$NO_TS" = 1 ]; then exposure=local; else exposure=tailscale; fi; fi
case "$exposure" in public|tailscale|cloudflare|local) ;; *) die "exposure '$exposure' is not public, tailscale, cloudflare or local" ;; esac
# Whether this generation compiles the HTTPS front door, read once: the automatic run's caller passes the value it hashed
# (AIDENHQ_CADDY), so a later apply moving the checkout cannot make the firewall and the done hash disagree; a run by hand
# reads the tree here, once, for the same reason. Setup never re-reads it below.
caddy="${AIDENHQ_CADDY:-}"
case "$caddy" in 0|1) ;; *) caddy=0; grep -qx '  caddy:' "$checkout/compose.modules.yaml" 2>/dev/null && caddy=1 ;; esac
fw_mode="$exposure"
if [ "$exposure" = public ] && [ "$caddy" != 1 ]; then
  fw_mode=local
  echo "exposure public: no HTTPS front door (Caddy) is compiled yet, so 443 and 8446 stay closed until setup runs again after an apply"
fi
env_setting() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*[\"']\{0,1\}\([A-Za-z0-9_.@-]*\).*/\1/p" "$checkout/.env" 2>/dev/null | tail -1 || true; } # no .env yet on a fresh host
default_route_if() {
  local fam dev
  for fam in -4 -6; do
    dev="$(ip "$fam" route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')"
    [ -n "$dev" ] && { echo "$dev"; return 0; }
  done
}
# AIDENHQ_PUBLIC_IF comes from the environment: the owner's shell on a run by hand, or (on the root unit's automatic run,
# AIDENHQ_AUTOMATIC=1) root's EnvironmentFile /etc/default/aidenhq-host-setup, which is root's own record. The owner's .env
# in the user's checkout is read once per host, not on every automatic run: it is the instance user's to write, and a name in
# it could move the public firewall to another interface. Until the record carries AIDENHQ_PUBLIC_IF_MIGRATED=1, the owner's
# .env value — `none`, the opt-out, included — replaces the record, because a record written before the migration is only the
# route setup guessed; after the flag, the record alone decides. With none of these, it uses the default-route interface.
recorded_if() { sed -n 's/^AIDENHQ_PUBLIC_IF=//p' "$unit_env" 2>/dev/null | tail -1 | tr -d '[:space:]' || true; }
migrated_if() { sed -n 's/^AIDENHQ_PUBLIC_IF_MIGRATED=//p' "$unit_env" 2>/dev/null | tail -1 | tr -d '[:space:]' || true; }
# The .env read as the instance user, bounded to an interface name: root never follows a symlink in that tree or runs it.
env_if_as_user() {
  runuser -u "$USER_NAME" -- sed -n 's/^[[:space:]]*AIDENHQ_PUBLIC_IF[[:space:]]*=[[:space:]]*["'"'"']\{0,1\}\([A-Za-z0-9_.@-]*\).*/\1/p' \
    "$checkout/.env" 2>/dev/null | tail -1 || true
}
if [ "${AIDENHQ_AUTOMATIC:-0}" = 1 ]; then
  # Automatic runs decide from root's record first. The unit's EnvironmentFile puts that record into the environment too, so
  # reading the file here (and the environment as its fallback) is the same value, never a second source.
  public_if="$(recorded_if)"
  [ -n "$public_if" ] || public_if="${AIDENHQ_PUBLIC_IF:-}"
  if [ "$(migrated_if)" != 1 ]; then
    # Never migrated: the owner's .env value, if one is set, replaces a record that was only the route (or nothing).
    from_env="$(env_if_as_user)"
    [ -z "$from_env" ] || public_if="$from_env"
  fi
elif [ -n "${AIDENHQ_PUBLIC_IF:-}" ]; then public_if="$AIDENHQ_PUBLIC_IF"
else public_if="$(env_setting AIDENHQ_PUBLIC_IF)"; fi
[ -n "$public_if" ] || public_if="$(default_route_if)"
if [ -z "$public_if" ]; then
  echo "WARNING: no default route, so no public firewall installed; set AIDENHQ_PUBLIC_IF and rerun setup" >&2
elif [ "$public_if" != none ]; then
  PUBLIC_IF="$public_if" EXPOSURE="$fw_mode" DOOR_FILE="$checkout/config/module-door" bash "$src/public-fw.sh" --check
  install -m 0755 "$src/public-fw.sh" /usr/local/sbin/aidenhq-public-fw
  install -m 0644 "$src/../units/aidenhq-public-fw.service" /etc/systemd/system/aidenhq-public-fw.service
  # Apply compiles 8447's flag as the service user; this path unit reruns the root-owned firewall when it changes.
  door_file="$checkout/config/module-door"
  install -m 0644 "$src/../units/aidenhq-public-fw-reload.service" /etc/systemd/system/aidenhq-public-fw-reload.service
  sed "s|@DOOR_FILE@|$door_file|" "$src/../units/aidenhq-public-fw.path" >/etc/systemd/system/aidenhq-public-fw.path
  printf 'PUBLIC_IF=%s\nEXPOSURE=%s\nDOOR_FILE=%s\n' "$public_if" "$fw_mode" "$door_file" >/etc/default/aidenhq-public-fw
  systemctl daemon-reload
  systemctl enable aidenhq-public-fw aidenhq-public-fw.path
  systemctl restart aidenhq-public-fw
  systemctl restart aidenhq-public-fw.path
  echo "public interface $public_if: inbound limited to what exposure $fw_mode needs (aidenhq-public-fw)"
else
  # `none` copied along with a LAN VM's .env onto a public host must not drop the rule: refuse it while the
  # default-route interface carries a public IPv4 address.
  route_if="$(default_route_if)"
  for addr in $( [ -n "$route_if" ] && ip -4 -o addr show dev "$route_if" scope global | awk '{ split($4, a, "/"); print a[1] }'); do
    case "$addr" in
      10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) ;;
      *) echo "refusing AIDENHQ_PUBLIC_IF=none: $route_if has the public address $addr; unset it or name the interface" >&2; exit 1 ;;
    esac
  done
  if [ -e /etc/systemd/system/aidenhq-public-fw.service ]; then
    systemctl disable --now aidenhq-public-fw aidenhq-public-fw.path
    rm -f /etc/systemd/system/aidenhq-public-fw.service /etc/systemd/system/aidenhq-public-fw.path /etc/systemd/system/aidenhq-public-fw-reload.service /etc/default/aidenhq-public-fw /usr/local/sbin/aidenhq-public-fw
    systemctl daemon-reload
  fi
  echo "WARNING: AIDENHQ_PUBLIC_IF=none: no public firewall installed; only right on a host with no public address" >&2
fi
# An active ufw (never installed here) drops everything by default. Public mode with its front door opens 443, 8446 and
# 8447; in every mode the containers must reach the kernel's host listeners (10.231.0.1 and the computers' gateway), or the
# board can't exchange its sign-in code and sign-in loops. Nothing on the public interface opens.
bash "$src/ufw-rules.sh" "$fw_mode"

# SSH: keys only, from a drop-in that sorts before 50-cloud-init.conf (sshd keeps the first value it reads). Root login is
# left as the host has it, so whoever installed as root (a person or their agent) keeps that login. Skipped while the user
# has no authorized key, so a run can't lock the owner out; sudo is left as it is.
# fail2ban bans only a real brute force (30 failures in 10 min, for 5 min): one ssh attempt that offers several agent keys
# logs a failure per key, so a strict jail locks real owners out. Journal backend (24.04 may have no auth.log); never bans
# the tailnet or loopback.
home_dir="$(getent passwd "$USER_NAME" | cut -d: -f6)"
dropin=/etc/ssh/sshd_config.d/00-aidenhq.conf
if [ ! -d /etc/ssh/sshd_config.d ]; then
  echo "warning: no sshd here; SSH hardening skipped" >&2
elif ! grep -qE '(ssh|ecdsa|sk)-[a-z0-9@.-]+ AAAA' "$home_dir/.ssh/authorized_keys" 2>/dev/null; then
  echo "warning: $USER_NAME has no key in $home_dir/.ssh/authorized_keys; password logins stay on until one is added and setup reruns" >&2
else
  # Ubuntu 24.04 starts sshd on demand (ssh.socket), so /run/sshd, which sshd -t needs, exists only after a first login.
  # shellcheck disable=SC2174 # 0755 for the new leaf; the parents' modes are not this script's
  mkdir -p -m 0755 /run/sshd
  printf '%s\n' "# AidenHQ (ops/vm/setup.sh): keys only." "PasswordAuthentication no" "KbdInteractiveAuthentication no" >"$dropin"
  sshd -t || { rm -f "$dropin"; echo "sshd -t failed; SSH hardening not applied" >&2; exit 1; }
  systemctl try-reload-or-restart ssh
  [ "$(sshd -T | grep -cEx '(passwordauthentication|kbdinteractiveauthentication) no')" = 2 ] \
    || { echo "sshd -T does not show the hardening (another sshd_config.d file wins?)" >&2; exit 1; }
  cat >/etc/fail2ban/jail.d/aidenhq.local <<'EOF'
# AidenHQ (ops/vm/setup.sh)
[DEFAULT]
ignoreip = 127.0.0.1/8 ::1 100.64.0.0/10 fd7a:115c:a1e0::/48
banaction = nftables-multiport
banaction_allports = nftables-allports

[sshd]
enabled = true
backend = systemd
maxretry = 30
findtime = 10m
bantime = 5m
EOF
  systemctl enable fail2ban
  systemctl restart fail2ban
  echo "sshd: keys only; fail2ban watching sshd"
fi

# The host-setup trigger (ops/units/aidenhq-host-setup.*): apply runs as the instance user and cannot reprovision root-owned
# state, so on a good generation whose provisioning inputs changed it replaces a marker this path unit watches, and this
# script runs again, as root, from root's copy of that generation. Installed here, after the last root-only step and the last
# place the script can die: a run that failed above must not leave a unit claiming these inputs are provisioned.
# The marker and the request hash are the instance user's to write (apply does); everything the root run reads is root's, in
# /etc/default, so a trigger never feeds an argument to a root command. The checkout is the verified copy below, never the
# user's: setup refuses to run code from a tree the instance user can write.
marker="$(getent passwd "$USER_NAME" | cut -d: -f6)/.config/aidenhq-host-setup.hash"
# The desired mode and whether the HTTPS front door is compiled now, not the firewall mode derived from them: a public host
# whose Caddy is not compiled yet runs a temporary `local` firewall, and the caddy flag is what makes the apply that compiles
# it re-run setup to open 443 and 8446. Apply computes the same hash (provisionHost, required to move with this one).
hash="$(bash "$src/host-setup-hash.sh" "$USER_NAME" "$exposure" "$NO_TS" "$caddy")"
# The unit runs a root-owned runner (installed just below) that exports the applied commit into root's copy and runs setup
# from there, never the user's checkout; AIDENHQ_CHECKOUT names the user's checkout for the generated files only.
install -m 0755 "$src/host-setup-run.sh" /usr/local/sbin/aidenhq-host-setup
# The done line is what the service compares the user's marker against, so the apply that added the unit does not
# reprovision for inputs this run just installed. The applied line is the commit this run provisioned: the runner trusts it
# as a known-good apply record, so a rollback to a commit this host already provisioned converges after a reboot.
# The commit the runner executed and verified (it passes AIDENHQ_HOST_SETUP_SHA), never a fresh read of the checkout: a later
# apply can have moved it past what root ran, and recording that would whitelist a commit root never executed. A run by hand
# from the installer has no runner to vouch for a sha, so the record is left empty (the runner then checks product main).
applied="${AIDENHQ_HOST_SETUP_SHA:-}"
[[ "$applied" =~ ^[0-9a-f]{40}$ ]] || applied=""
printf 'AIDENHQ_USER=%s\nAIDENHQ_NO_TAILSCALE=%s\nAIDENHQ_EXPOSURE=%s\nAIDENHQ_CHECKOUT=%s\nAIDENHQ_HOST_SETUP_DONE=%s\nAIDENHQ_HOST_SETUP_APPLIED=%s\nAIDENHQ_PUBLIC_IF_MIGRATED=1\n' \
  "$USER_NAME" "$NO_TS" "$exposure" "$checkout" "$hash" "$applied" >"$unit_env"
# Now that the record holds the commit this run provisioned, prune against it: the earlier prune spared whatever the
# old record named, and a host whose provisioning inputs stay the same does not run setup again to clear it.
if [ -f "$tree/ops/lib/kernel-exports.sh" ]; then
  # shellcheck disable=SC1090,SC1091
  . "$tree/ops/lib/kernel-exports.sh"
  AIDENHQ_SETUP_LOCKED="${AIDENHQ_SETUP_LOCKED:-0}" prune_kernel_exports "$tree"
fi
# AIDENHQ_PUBLIC_IF is an explicit interface choice the owner made on a multi-interface host; an automatic run must keep it,
# or it would move the firewall to the default-route interface. Only root's file carries it (setup's EnvironmentFile).
# Root records the resolved interface too (not just an explicit name), so every automatic run keeps filtering the same
# interface even if the default route later points elsewhere. `none` is the owner's explicit opt-out, kept as it is: record
# it whatever its source, so an automatic run after this upgrade cannot drop the opt-out and firewall the LAN interface. The
# MIGRATED flag written above says the owner's .env was read once: from then on the record alone decides.
if [ -n "$public_if" ]; then
  printf 'AIDENHQ_PUBLIC_IF=%s\n' "$public_if" >>"$unit_env"
fi
sed -e "s|@MARKER_FILE@|$marker|g" "$src/../units/aidenhq-host-setup.service" >/etc/systemd/system/aidenhq-host-setup.service
sed -e "s|@MARKER_FILE@|$marker|g" "$src/../units/aidenhq-host-setup.path" >/etc/systemd/system/aidenhq-host-setup.path
systemctl daemon-reload
# The service as well as the path unit: enable starts the service once, so a request an earlier run left unfinished is
# retried at boot (a path unit does not fire for a file that already exists when its watch starts).
systemctl enable aidenhq-host-setup.path aidenhq-host-setup.service
systemctl restart aidenhq-host-setup.path
# A newer request written while this run was installing: the path watch is re-armed above, but a marker that already held the
# newer hash at that moment is not a change it sees (a PathChanged= unit does not fire for a file that exists when its watch
# starts). Restart the service for that request; systemd queues it after this oneshot exits, and its ExecCondition skips the
# run when the marker already holds what this run finished. Read as the user, bounded, as in the runner.
newer="$(runuser -u "$USER_NAME" -- head -c 65 "$marker" 2>/dev/null | tr -d '[:space:]' || true)"
[ -z "$newer" ] || [ "$newer" = "$hash" ] || systemctl --no-block restart aidenhq-host-setup.service
# This run provisioned exactly these inputs: AIDENHQ_HOST_SETUP_DONE above is what the service compares the user's marker
# against, so the apply that added the unit does not reprovision for inputs this run just installed. A run that fails
# earlier leaves an older DONE, and the next trigger (or boot) retries. The user's marker is never written here.

# needrestart restarted nothing during setup's apt work (NEEDRESTART_SUSPEND), so say what is still using an upgraded
# library: the operator decides what to restart, or whether to reboot for a kernel. Setup's own deliberate restarts (docker,
# journald, the networks, fail2ban, its path unit) are not this list. Read-only, and a host without needrestart (or one
# whose needrestart exits non-zero) still finishes.
if command -v needrestart >/dev/null; then
  echo "services still using upgraded libraries (needrestart restarted none; user@ managers are never restarted):"
  needrestart -b || true
fi

echo "setup done"
