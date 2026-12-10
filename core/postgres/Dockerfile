# The core release builds this image from core/postgres (release-core.yml `postgres`) into the public
# ghcr.io/aiden-hq/aidenhq-postgres; until that workflow change lands, core/release-pins.json names the upstream pgvector image
# this derives from. PostgreSQL 18.7 and pgvector 1.0.0 stay as upstream ships them, and the existing data volume needs no upgrade.
# The base is the digest core/release-pins.json images.postgres names, so a built image tracks the server it replaces.
# The distro's security upgrade runs at build time (no per-package pins or floors): the base's glibc, zlib and openssl follow
# trixie-security. It may also take a newer PostgreSQL 18 or pgvector build of the same major from the base's own repository.
FROM pgvector/pgvector:1.0.0-pg18-trixie@sha256:63e9cea029fb69c2afb405eadc3e39e40d0619028d7745d203c04fd3352d3f2d
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && rm -rf /var/lib/apt/lists
