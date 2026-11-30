# The public HTTPS front door (scripts/front-door.mjs): Caddy, unchanged, built here so the image-scan check sees it. Pinned by digest to 2.11.9: 2.11.8 carries a high go-jose advisory (GHSA-mgcc-cww5-fp2q).
FROM caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b
# Upgrade the installed alpine packages (zlib, openssl) so the image carries the fixed ones: Caddy never links them, but the scan reads the base's package database.
# The scan exception (image-scan-exceptions.yaml) matches the leading words of a plain RUN step only: keep `apk upgrade --no-cache` alone, with the loop below in its own RUN.
USER root
RUN apk upgrade --no-cache
# Fail the build if an upgraded package is missing. `apk info -e` is the presence check (plain `apk info -v` prints a description on apk-tools 3, so it reads non-empty even when missing).
RUN for p in zlib libcrypto3 libssl3; do \
      apk info -e "$p" >/dev/null 2>&1 \
        || { echo "apk: $p is not installed" >&2; exit 1; }; \
    done
# The image names no user; the runtime runs it as 1000:100. End non-root anyway.
USER 1000:100
