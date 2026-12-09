#!/usr/bin/env bash
# shellcheck disable=SC2016  # the node -e bodies are meant literally
# Root's runner for the bridge's cutover request (aidenhq-cutover.service, started by aidenhq-cutover.path when the kernel's
# updater writes the request). The request is the instance user's file: only a core release name is read from it, as that
# user and bounded, never echoed. Everything else is root's: the user and the checkout from /etc/default/aidenhq-host-setup.
# It fetches that release's manifest and the updater binary for this CPU, checks the binary's sha256 against the manifest and
# its selftest BEFORE running it (as the new core's installer does), installs it and runs `aidenhq-updater cutover`, which
# verifies the release end to end before it changes anything. What the run ended in goes to /var/lib/aidenhq-cutover/result.json
# (world-readable, no secrets) for the legacy kernel to tell the owner once: a cutover that stops leaves legacy running.
# Once the move is good this trigger removes itself.
set -euo pipefail
die() { echo "aidenhq-cutover: $*" >&2; exit 2; }
user="${AIDENHQ_USER:?AIDENHQ_USER not set (the instance user)}"
checkout="${AIDENHQ_CHECKOUT:?AIDENHQ_CHECKOUT not set (the legacy checkout)}"
request="${AIDENHQ_CUTOVER_REQUEST:?AIDENHQ_CUTOVER_REQUEST not set (the request file)}"
REPO=Aiden-HQ/aidenhq-distro
BIN_DIR=/usr/local/lib/aidenhq
BIN="$BIN_DIR/aidenhq-updater"
RESULT_DIR=/var/lib/aidenhq-cutover
release="$(runuser -u "$user" -- head -c 80 "$request" 2>/dev/null | awk '{ print $1; exit }' || true)"
[[ "$release" =~ ^core-[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}(\.[0-9]+)?$ ]] || die "the request names no core release"

# The outcome for the legacy kernel: written whole (rename), readable by the instance user.
tell() {
  install -d -m 0755 "$RESULT_DIR"
  RELEASE="$release" PHASE="$1" WHY="$2" node -e '
    const fs = require("node:fs"), f = process.argv[1];
    fs.writeFileSync(`${f}.tmp`, `${JSON.stringify({ release: process.env.RELEASE, phase: process.env.PHASE, why: process.env.WHY, at: new Date().toISOString() })}\n`, { mode: 0o644 });
    fs.renameSync(`${f}.tmp`, f);' "$RESULT_DIR/result.json"
}
fail() { tell failed "$1"; die "$1"; }

case "$(uname -m)" in x86_64 | amd64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) fail "this CPU ($(uname -m)) has no updater binary" ;; esac
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fetch() { curl -fsSL --proto '=https' --retry 3 --max-time 600 -o "$2" "$1"; }
fetch "https://github.com/$REPO/releases/download/$release/$release.json" "$work/manifest.json" || fail "the release file of $release could not be fetched"
want="$(ARCH="$arch" node -e 'const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const d = String(m?.updater?.[`linux-${process.env.ARCH}`] ?? ""); if (/^sha256:[0-9a-f]{64}$/.test(d)) console.log(d.slice(7));' "$work/manifest.json")" \
  || fail "the release file of $release does not parse"
[ -n "$want" ] || fail "$release names no updater binary for linux-$arch"
asset="aidenhq-updater-linux-$arch"
fetch "https://github.com/$REPO/releases/download/$release/$asset" "$work/$asset" || fail "the updater binary of $release could not be fetched"
got="$(sha256sum "$work/$asset" | cut -d' ' -f1)"
[ "$got" = "$want" ] || fail "the updater binary's sha256 is $got, not the $want its release names"
chmod 0755 "$work/$asset"
"$work/$asset" selftest --dir "$work/state" >/dev/null 2>&1 || fail "the updater binary of $release failed its selftest"
install -d -m 0755 "$BIN_DIR"
install -m 0755 "$work/$asset" "$BIN.new"
mv -f "$BIN.new" "$BIN"

# The verb's last line is `cutover: <phase>[ (<why>)]`; anything else it printed last is a refusal before any phase.
set +e
"$BIN" cutover --legacy-root "$checkout" --release "$release" 2>&1 | tee "$work/out"
code="${PIPESTATUS[0]}"
set -e
last="$(grep '^cutover: ' "$work/out" | tail -n 1 | cut -c10- || true)"
phase="${last%% *}"
case "$phase" in
  good | rolled_back | failed | failed_forward | failed_hard) why="$(printf '%s' "${last#"$phase"}" | sed -e 's/^ (//' -e 's/)$//')" ;;
  *) phase=failed why="${last:-the cutover exited $code without a word}" ;;
esac
tell "$phase" "$why"
if [ "$phase" = good ]; then
  # The new core runs: this trigger's work is done.
  systemctl disable aidenhq-cutover.path >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/aidenhq-cutover.path /etc/systemd/system/aidenhq-cutover.service /usr/local/sbin/aidenhq-cutover
  systemctl daemon-reload || true
fi
[ "$code" = 0 ] || exit 1
