# The core release builds this image from core/postgres (release-core.yml `postgres`) into the public
# ghcr.io/aiden-hq/aidenhq-postgres; until that workflow change lands, core/release-pins.json names the upstream pgvector image
# this derives from. PostgreSQL 18.7 and pgvector 0.8.7 stay as upstream ships them, and the existing data volume needs no upgrade.
# DSA-6693-1 (CVE-2026-84243): glibc 2.41-12+deb13u6 in trixie-security is the fix; the base carries +deb13u4, so naming the
# four packages upgrades them and the floor fails the build below it rather than ship a stale mirror's copy.
FROM pgvector/pgvector:0.8.7-pg18-trixie@sha256:ab49524d18df7200b74ac9a475e1db6297fc1eb57da4c214c63d10ecc4b754fa
RUN apt-get update && apt-get install -y --no-install-recommends libc6 libc-bin libc-l10n locales \
 && for p in libc6 libc-bin libc-l10n locales; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.41-12+deb13u6 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.41-12+deb13u6" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
