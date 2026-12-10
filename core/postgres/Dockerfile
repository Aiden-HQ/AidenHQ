# The core release builds this image from core/postgres (release-core.yml `postgres`) into the public
# ghcr.io/aiden-hq/aidenhq-postgres; until that workflow change lands, core/release-pins.json names the upstream pgvector image
# this derives from. PostgreSQL 18.7 and pgvector 1.0.0 stay as upstream ships them, and the existing data volume needs no upgrade.
# The base is the digest core/release-pins.json images.postgres names, so a built image tracks the server it replaces.
# DSA-6693-1 (CVE-2026-84243): glibc 2.41-12+deb13u6 in trixie-security is the fix; the base carries +deb13u5, so naming the
# four packages upgrades them and the floor fails the build below it rather than ship a stale mirror's copy.
# DSA-6613-1 (CVE-2026-85091, CVE-2026-27171): zlib1g 1:1.3.dfsg+really1.3.1-1+deb13u1 in trixie is the fix; the base may
# carry the pre-fix build, so the same install upgrades it and the second floor fails below the fix.
FROM pgvector/pgvector:1.0.0-pg18-trixie@sha256:63e9cea029fb69c2afb405eadc3e39e40d0619028d7745d203c04fd3352d3f2d
RUN apt-get update && apt-get install -y --no-install-recommends libc6 libc-bin libc-l10n locales zlib1g \
 && for p in libc6 libc-bin libc-l10n locales; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.41-12+deb13u6 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.41-12+deb13u6" >&2; exit 1; }; \
    done \
 && { v="$(dpkg-query -W -f='${Version}' zlib1g)" && dpkg --compare-versions "${v:-0}" ge '1:1.3.dfsg+really1.3.1-1+deb13u1' \
        || { echo "zlib1g: is ${v:-not installed}, need >= 1:1.3.dfsg+really1.3.1-1+deb13u1" >&2; exit 1; }; } \
 && rm -rf /var/lib/apt/lists/*
