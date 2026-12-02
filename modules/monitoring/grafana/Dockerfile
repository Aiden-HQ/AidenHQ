# Grafana with its provisioning and dashboards baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
FROM grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101

# Upgrade every package from the v3.24 repositories (the base predates the zlib and openssl rebuilds). Its own command: image-scan's apk exception matches this RUN's leading words exactly.
USER root
# Keyed to the version below so raising it rebuilds this layer: Docker reuses an unchanged `RUN apk upgrade` from an earlier build, which would skip the upgrade and fail the check.
RUN echo 'openssl runtime: 3.5.10-r0'
RUN apk upgrade --no-cache
# Fail the build unless the upgrade installed the fixed versions: a stale apk index can let `apk upgrade` succeed while leaving the old
# packages. openssl's runtime is libcrypto3/libssl3. `apk info -e -v` prints `<pkg>-<version>` on apk-tools 2 and 3.
RUN for p in zlib:1.4-r0 libcrypto3:3.5.10-r0 libssl3:3.5.10-r0; do \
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
USER 472
COPY provisioning /etc/grafana/provisioning
COPY dashboards /var/lib/grafana-dashboards
