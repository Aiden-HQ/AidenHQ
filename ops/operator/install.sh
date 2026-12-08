#!/bin/sh
# Installs the operator scripts of the new core into the folder the operator runs them from.
#   ops/operator/install.sh vm    ~/aiden-msg.sh, tick.sh, approvals.sh, forms.sh, owner-alerts.sh, attach.sh and aidenhq-ops.mjs, in ~
#   ops/operator/install.sh mac   ~/.aidenhq-watch/verdict.sh, maintainer-tick.sh and aidenhq-ops.mjs (merge-sweep.sh and repos-tick.sh need no change)
# A second argument names another folder. Then sign in once: node <folder>/aidenhq-ops.mjs login --url <the board's address>.
set -e
here=$(cd "$(dirname "$0")" && pwd)
case "$1" in
  vm) dest=${2:-$HOME}; files="aiden-msg.sh tick.sh approvals.sh forms.sh owner-alerts.sh attach.sh" ;;
  mac) dest=${2:-$HOME/.aidenhq-watch}; files="verdict.sh maintainer-tick.sh" ;;
  *) echo "usage: install.sh vm|mac [folder]" >&2; exit 2 ;;
esac
mkdir -p "$dest"
for f in $files aidenhq-ops.mjs; do cp "$here/$f" "$dest/$f"; done
chmod +x "$dest/aidenhq-ops.mjs"
for f in $files; do chmod +x "$dest/$f"; done
echo "installed in $dest: $files aidenhq-ops.mjs"
