#!/usr/bin/env bash
# shellcheck disable=SC2016  # the node -e bodies are meant literally
# Root's runner for the bridge's cutover request (aidenhq-cutover.service, started by aidenhq-cutover.path when the kernel's
# updater writes the request). The request is the instance user's file: only a core release name is read from it, as that
# user and bounded, never echoed. Everything else is root's: the user and the checkout from /etc/default/aidenhq-host-setup.
# It reads that release's manifest from its tag's commit, which must be on the distro's main (the file the release workflow
# cut, never a re-uploadable asset), fetches the updater binary for this CPU, checks its sha256 against that manifest and its
# selftest BEFORE running it, installs it and runs `aidenhq-updater cutover`, which verifies the release end to end before it
# changes anything. What the run ended in goes to /var/lib/aidenhq-cutover/result.json
# (world-readable, no secrets) for the legacy kernel to tell the owner once: a cutover that stops leaves legacy running.
# Once the move is good this trigger removes itself. It also runs at boot (the service is enabled): a cutover the updater
# recorded and did not settle is resumed (a reboot mid-move, when no legacy kernel is left to ask again), and a request no
# run has answered yet is run; anything else is nothing to do.
set -euo pipefail
die() { echo "aidenhq-cutover: $*" >&2; exit 2; }
user="${AIDENHQ_USER:?AIDENHQ_USER not set (the instance user)}"
checkout="${AIDENHQ_CHECKOUT:?AIDENHQ_CHECKOUT not set (the legacy checkout)}"
request="${AIDENHQ_CUTOVER_REQUEST:?AIDENHQ_CUTOVER_REQUEST not set (the request file)}"
REPO=Aiden-HQ/aidenhq-distro
BIN_DIR=/usr/local/lib/aidenhq
BIN="$BIN_DIR/aidenhq-updater"
RESULT_DIR=/var/lib/aidenhq-cutover
CORE_NAME='^core-[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}(\.[0-9]+)?$'
# A cutover the updater recorded and has not settled (its own rule, decide-cutover.ts cutoverSettled): resumed on the release it
# recorded (root's own file). A terminal one is never retried here: only a new request does that.
unsettled() { node -e 'try { const s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const done = ["failed", "failed_forward", "failed_hard"].includes(s.phase) || (["good", "rolled_back"].includes(s.phase) && s.settled); if (!done && typeof s?.to?.release === "string") console.log(s.to.release); } catch {}' /var/lib/aidenhq/updater/cutover.json; }
inflight="$(unsettled)"
if [[ "$inflight" =~ $CORE_NAME ]]; then
  release="$inflight"
else
  read -r release asked < <(runuser -u "$user" -- head -c 120 "$request" 2>/dev/null || true) || true
  [[ "${release:-}" =~ $CORE_NAME ]] || { echo "aidenhq-cutover: no request to run"; exit 0; }
  # Answered already: the last result is from after this request.
  answered="$(ASKED="${asked:-}" RELEASE="$release" node -e 'try { const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const a = Date.parse(process.env.ASKED); if (r.release === process.env.RELEASE && !Number.isNaN(a) && Date.parse(r.at) >= a) console.log("yes"); } catch {}' "$RESULT_DIR/result.json")"
  [ "$answered" != yes ] || { echo "aidenhq-cutover: the request for $release was answered already"; exit 0; }
fi

# The outcome for the legacy kernel: written whole (rename), readable by the instance user.
tell() {
  install -d -m 0755 "$RESULT_DIR"
  RELEASE="$release" PHASE="$1" WHY="$2" node -e '
    const fs = require("node:fs"), f = process.argv[1];
    fs.writeFileSync(`${f}.tmp`, `${JSON.stringify({ release: process.env.RELEASE, phase: process.env.PHASE, why: process.env.WHY, at: new Date().toISOString() })}\n`, { mode: 0o644 });
    fs.renameSync(`${f}.tmp`, f);' "$RESULT_DIR/result.json"
}
fail() { tell failed "$1"; die "$1"; }
# A fetch that failed (GitHub's rate limit, the network) changed nothing: the kernel may ask again.
soft() { tell not_started "$1"; die "$1"; }

if [[ -n "$inflight" && -x "$BIN" ]]; then
  echo "aidenhq-cutover: resuming the cutover to $release (the updater recorded it)"
else
  case "$(uname -m)" in x86_64 | amd64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) fail "this CPU ($(uname -m)) has no updater binary" ;; esac
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  fetch() { curl -fsSL --proto '=https' --retry 3 --max-time 600 -o "$2" "$1"; }
  # The tag's commit (peeled), on the distro's main, and the manifest as cut at that commit.
  tag="$(git -c protocol.allow=never -c protocol.https.allow=always ls-remote "https://github.com/$REPO.git" "refs/tags/$release" "refs/tags/$release^{}" | sort -k2 | tail -n 1 | cut -f1)" \
    || soft "the tag of $release could not be read"
  [[ "$tag" =~ ^[0-9a-f]{40}$ ]] || fail "$release has no tag on $REPO"
  fetch "https://api.github.com/repos/$REPO/compare/$tag...main" "$work/compare.json" || soft "whether $release's commit is on $REPO's main could not be read"
  on_main="$(node -e 'const c = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); console.log(["ahead", "identical"].includes(c.status) ? "yes" : "no");' "$work/compare.json")"
  [ "$on_main" = yes ] || fail "$release's commit ${tag:0:12} is not on $REPO's main"
  fetch "https://raw.githubusercontent.com/$REPO/$tag/core/releases/$release.json" "$work/manifest.json" || soft "the release file of $release could not be fetched at its tag"
  want="$(ARCH="$arch" RELEASE="$release" node -e 'const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const d = String(m?.updater?.[`linux-${process.env.ARCH}`] ?? ""); if (m?.release === process.env.RELEASE && /^sha256:[0-9a-f]{64}$/.test(d)) console.log(d.slice(7));' "$work/manifest.json")" \
    || fail "the release file of $release does not parse"
  [ -n "$want" ] || fail "$release's file names no updater binary for linux-$arch"
  asset="aidenhq-updater-linux-$arch"
  fetch "https://github.com/$REPO/releases/download/$release/$asset" "$work/$asset" || soft "the updater binary of $release could not be fetched"
  got="$(sha256sum "$work/$asset" | cut -d' ' -f1)"
  [ "$got" = "$want" ] || fail "the updater binary's sha256 is $got, not the $want its release file names"
  chmod 0755 "$work/$asset"
  "$work/$asset" selftest --dir "$work/state" >/dev/null 2>&1 || fail "the updater binary of $release failed its selftest"
  install -d -m 0755 "$BIN_DIR"
  install -m 0755 "$work/$asset" "$BIN.new"
  mv -f "$BIN.new" "$BIN"
fi
out="$(mktemp)"
trap 'rm -rf "${work:-}" "$out"' EXIT

# The verb's last line is `cutover: <phase>[ (<why>)]`. Anything else is a refusal before any phase, unless the updater's own
# record shows a cutover it has not settled (it stopped mid-way): that one is resumed, never asked for afresh.
set +e
"$BIN" cutover --legacy-root "$checkout" --release "$release" 2>&1 | tee "$out"
code="${PIPESTATUS[0]}"
set -e
last="$(grep '^cutover: ' "$out" | tail -n 1 | cut -c10- || true)"
phase="${last%% *}"
# The updater's own record decides a finished move: the same line is also a progress line before the move finishes, and a run killed
# after the record settled (its after-move checks) has still moved.
recorded="$(node -e 'try { const s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); if (s.phase === "good" && s.settled) console.log("good"); } catch {}' /var/lib/aidenhq/updater/cutover.json)"
if [ "$recorded" = good ]; then phase=good; elif [ "$phase" = good ]; then phase=unfinished; fi
case "$phase" in
  rolled_back)
    # Its rollback steps run after this line, and the record settles only once they finished: one killed during them is a stop
    # part-way (the boot unit resumes it), never a completed rollback that left legacy stopped.
    if [ -n "$(unsettled)" ]; then phase=interrupted; why="the rollback stopped before it finished"
    else why="$(printf '%s' "${last#"$phase"}" | sed -e 's/^ (//' -e 's/)$//')"; fi ;;
  good | failed | failed_forward | failed_hard) why="$(printf '%s' "${last#"$phase"}" | sed -e 's/^ (//' -e 's/)$//')" ;;
  *)
    why="${last:-the cutover exited $code without a word}"
    if [ -n "$(unsettled)" ]; then phase=interrupted; else phase=not_started; fi ;;
esac
tell "$phase" "$why"
if [ "$phase" = good ]; then
  # The new core runs: this trigger's work is done.
  # No reload from inside this run: a reload drops this service's own unit, and systemd would then time its start out at the
  # default bound and kill it (rehearsal, 2026-12-09). The next reload (any unit change, a boot) forgets it.
  systemctl disable --no-reload aidenhq-cutover.path aidenhq-cutover.service >/dev/null 2>&1 || true
  systemctl stop --no-block aidenhq-cutover.path >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/aidenhq-cutover.path /etc/systemd/system/aidenhq-cutover.service /usr/local/sbin/aidenhq-cutover
  # As the instance user: the request sits in a directory that user controls.
  runuser -u "$user" -- rm -f -- "$request" "$request.tmp" || true
fi
[ "$code" = 0 ] || exit 1
