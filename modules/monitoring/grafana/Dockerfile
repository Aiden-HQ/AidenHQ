# Grafana with its provisioning and dashboards baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
FROM grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101

# The pinned Alpine 3.24 base predates the zlib 1.4-r0 and openssl 3.5.9-r1 rebuilds: upgrade every installed package from
# the v3.24 repositories. Kept as its own command: image-scan's apk exception matches this RUN's leading words exactly.
USER root
RUN apk upgrade --no-cache
# Fail the build unless the upgrade actually installed the fixed versions (openssl's runtime is libcrypto3/libssl3; this base
# has no `openssl` package of its own): a stale apk index can let `apk upgrade` succeed while leaving the old packages, and the
# base image's package DB is what the image-scan exception suppresses. `apk version -t` is apk's own version comparison.
# `apk info -e -v` prints `<pkg>-<version>` on apk-tools 2 and 3 (3 prints the description for plain `-v`).
RUN for p in zlib:1.4-r0 libcrypto3:3.5.9-r1 libssl3:3.5.9-r1; do \
      pkg="${p%%:*}" want="${p#*:}"; \
      line="$(apk info -e -v "$pkg" 2>/dev/null)"; \
      have="${line#"${pkg}-"}"; \
      [ -n "$line" ] && [ "$have" != "$line" ] \
        || { echo "apk: $pkg is not installed" >&2; exit 1; }; \
      cmp="$(apk version -t "$have" "$want" 2>/dev/null)"; \
      case "$cmp" in \
        "="|">") ;; \
        "<") echo "apk: $pkg $have is older than the fixed $want" >&2; exit 1 ;; \
        *) echo "apk: cannot compare $pkg $have with $want" >&2; exit 1 ;; \
      esac; \
    done
# Back to the image's own identity, grafana (uid 472, gid 0), as the upstream Dockerfile's final USER 472.
USER 472
COPY provisioning /etc/grafana/provisioning
COPY dashboards /var/lib/grafana-dashboards
