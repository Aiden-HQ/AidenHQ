#!/usr/bin/env bash
# A legacy backup directory (format 3) plus Paperclip's own dump, as the legacy service user on a legacy host (the restored rehearsal VM;
# it writes ~25-35 GB under ~/aidenhq/backups and loads the host for ~20-30 min). Read-only towards the live stores: scripts/backup.sh (the product's own), plus a pg_dump -Fc of Paperclip by the
# same command the cutover uses (core/src/updater/legacy-host.ts dumpPaperclip), because backup.sh carries a running Paperclip
# only as Paperclip's own dump, whose restore is a manual, undocumented step. Prints the backup dir as its last line.
#   ssh <service user>@<host> 'bash -s' < legacy-backup.sh
set -euo pipefail
# Fed through `bash -s`: the body is one function called on the last line, and every child gets </dev/null, so nothing
# (docker compose exec reads stdin) can eat the rest of the script.
main() {
cd ~/aidenhq
PG18=pgvector/pgvector:0.8.7-pg18-trixie@sha256:ab49524d18df7200b74ac9a475e1db6297fc1eb57da4c214c63d10ecc4b754fa
out=~/aidenhq/backups/rehearsal
mkdir -p "$out"
echo "pin: $(cat data/applied-product)  instance: $(sed -n 's/^product: *//p' ~/aidenhq-instance/instance.yaml)"
[ "$(cat data/applied-product)" = "$(sed -n 's/^product: *//p' ~/aidenhq-instance/instance.yaml)" ] || { echo "the applied product differs from the pin: an apply is pending; stop" >&2; exit 1; }
df -h ~/aidenhq | tail -1
# No production OpenRouter key may ride along in restored state (the VM allows openrouter.ai): names of files that hold one.
echo "files holding an OpenRouter key outside the vault (must be none):"
# A real key's shape (the prefix alone is in docs and tests): one match stops the backup, and so does a scan that cannot run.
# Read through a container, as backup.sh reads them: agent boxes leave root-owned files in the runner state the service user cannot open.
# --mount (unlike -v) refuses a missing source instead of creating it as root; an absent runner state is simply not scanned.
# The runner state backup.sh archives: config/runner.yaml's state_dir, else the default.
runner=; [ ! -f config/runner.yaml ] || runner="$(sed -n 's/^state_dir:[[:space:]]*//p' config/runner.yaml | tr -d "\"'" | head -1)"
runner="${runner:-~/.local/state/aidenhq-runner}"; runner="${runner/#\~/$HOME}"; mounts=(--mount "type=bind,src=$PWD/data,dst=/scan/data,readonly"); dirs=(/scan/data)
[ ! -d "$runner" ] || { mounts+=(--mount "type=bind,src=$runner,dst=/scan/runner,readonly"); dirs+=(/scan/runner); }
hits="$(docker run --rm --network none "${mounts[@]}" --entrypoint grep "$PG18" \
  -rIlE 'sk-or-v1-[0-9a-f]{32,}' "${dirs[@]}" --exclude-dir=node_modules --exclude-dir=.git </dev/null 2>"$out/.scan.err")" && rc=0 || rc=$?
# The fleet runs while this scans, so a file can vanish between listing and reading: that error alone is not a failed scan.
[ "$rc" = 2 ] && ! grep -qv 'No such file or directory$' "$out/.scan.err" && rc=1
[ "$rc" -le 1 ] || { echo "the key scan could not run (grep exit $rc): $(head -c 300 "$out/.scan.err" | sed -E 's/sk-or[^ ]*/<redacted>/g')" >&2; exit 1; }
# The host's own paths, for the operator to remove.
hits="$(while IFS= read -r l; do case "$l" in /scan/data/*) echo "$PWD/data${l#/scan/data}" ;; /scan/runner/*) echo "$runner${l#/scan/runner}" ;; ?*) echo "$l" ;; esac; done <<<"$hits")"
rm -f "$out/.scan.err"
if [ -n "$hits" ]; then printf '%s\n' "$hits" | head -20; echo "stop: a file outside the vault holds an OpenRouter key; remove it (shred -u), then back up again" >&2; exit 1; fi
start=$(date +%s)
# backup.sh exits 1 for an INCOMPLETE backup (a live Postgres without a fresh dump): that stops here.
bash scripts/backup.sh "$out" </dev/null | tee "$out/.last-run.log"
dir="$(sed -n 's/^Done: \(\/[^ ]*\).*/\1/p' "$out/.last-run.log" | tail -1)"
[ -d "$dir" ] || { echo "no backup dir found in backup.sh's output" >&2; exit 1; }
pc="$(docker ps -q --filter label=com.docker.compose.project=aidenhq --filter label=com.docker.compose.service=paperclip)"
[ -n "$pc" ] || { echo "Paperclip is not running" >&2; exit 1; }
# Every Paperclip table's exact row count, taken BEFORE the dump: a row written in between is in the dump but not the counts, so a complete
# restore has at least these counts (the restore compares with >=).
docker run --rm --network "container:$pc" -e PGPASSWORD=paperclip "$PG18" psql -h 127.0.0.1 -p 54329 -U paperclip -d paperclip -At -F ' ' -v ON_ERROR_STOP=1 </dev/null -c \
  "select table_schema || '.' || table_name, (xpath('/row/c/text()', query_to_xml('select count(*) c from ' || quote_ident(table_schema) || '.' || quote_ident(table_name), false, true, '')))[1]::text from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog','information_schema') order by 1" >"$dir/paperclip.counts"
[ -s "$dir/paperclip.counts" ] || { echo "no Paperclip row counts were written" >&2; exit 1; }
docker run --rm --network "container:$pc" -e PGPASSWORD=paperclip "$PG18" \
  pg_dump -h 127.0.0.1 -p 54329 -U paperclip -d paperclip -Fc --no-owner --no-privileges </dev/null >"$dir/paperclip.dump.partial"
[ -s "$dir/paperclip.dump.partial" ] && mv "$dir/paperclip.dump.partial" "$dir/paperclip.dump"
chmod 0700 "$dir"
echo "took $(( $(date +%s) - start )) s; size $(du -sh "$dir" | cut -f1)"
ls -la "$dir"
echo "$dir"
}
main </dev/null
