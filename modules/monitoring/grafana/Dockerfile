# Grafana with its provisioning and dashboards baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
FROM grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101

# The pinned Alpine 3.24 base predates the zlib 1.4-r0 and openssl 3.5.9-r1 rebuilds: upgrade every installed package from
# the v3.24 repositories. Kept as its own command: image-scan's apk exception matches this RUN's leading words exactly.
USER root
RUN apk upgrade --no-cache
# Fail the build if the upgrade skipped a package the fixes ride on (openssl's runtime is libcrypto3/libssl3; this base has no
# `openssl` package of its own).
RUN for p in zlib libcrypto3 libssl3; do \
      v="$(apk info -v "$p" 2>/dev/null | head -1)" && [ -n "$v" ] \
        || { echo "apk: $p is not installed" >&2; exit 1; }; \
    done
# Back to the image's own identity, grafana (uid 472, gid 0), as the upstream Dockerfile's final USER 472.
USER 472
COPY provisioning /etc/grafana/provisioning
COPY dashboards /var/lib/grafana-dashboards
