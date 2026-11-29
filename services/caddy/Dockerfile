# The public HTTPS front door (scripts/front-door.mjs): Caddy, unchanged, built here so the image-scan check sees it (it
# parses requests from the Internet). caddy 2.11.9 (released 2026-11-05; this digest pushed to Docker Hub 2026-11-16),
# pinned by digest: 2.11.8 carries a high go-jose advisory (GHSA-mgcc-cww5-fp2q) that 2.11.9 fixes.
FROM caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b
# Alpine v3.24 publishes zlib 1.4-r0 and openssl 3.5.9-r1 (the base ships 1.3.2-r1 and 3.5.9-r0): upgrade the installed
# packages so the image carries the fixed ones. Caddy is a static Go binary and never links them, but the scan reads the
# base's package database.
# The exception (image-scan-exceptions.yaml) matches the leading words of a plain RUN step only, and this
# step's words must stay plain: `apk upgrade --no-cache` alone, so the loop below lives in its own RUN.
USER root
RUN apk upgrade --no-cache
# Fail the build if one of the upgraded packages is missing, rather than shipping an image the scan cannot clear.
# `apk info -e` is the presence check (exit 0 when installed, non-zero when not): plain `apk info -v` prints the
# description on apk-tools 3, so it reads non-empty even for a missing package. No version is required here.
RUN for p in zlib libcrypto3 libssl3; do \
      apk info -e "$p" >/dev/null 2>&1 \
        || { echo "apk: $p is not installed" >&2; exit 1; }; \
    done
# The image names no user; the runtime (services/caddy in the compose file) runs it as 1000:100. End non-root anyway.
USER 1000:100
