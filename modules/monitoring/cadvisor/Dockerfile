# cAdvisor's binary on Alpine 3.24 (release dates in docs/design/monitoring.md): the upstream image's Alpine 3.23 base lags 3.24's patched packages.
FROM ghcr.io/google/cadvisor:v0.61.1@sha256:4929b70e82079d001d0028b85d6a4dd25ad4666b719455c9542b983489963916 AS upstream

FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

# Keyed to the version below so raising it rebuilds this layer: Docker reuses an unchanged `RUN apk upgrade` from an earlier build, which would skip the upgrade and fail the check.
RUN echo 'openssl runtime: 3.5.10-r0'
# Fail the build unless the upgrade installed the fixed versions: a stale apk index can let `apk upgrade` succeed while leaving the old
# packages. openssl's runtime is libcrypto3/libssl3. The check shares the upgrade's step so a failed check discards the upgrade's layer: in a
# later step, Docker keeps the successful `apk upgrade` cached and a retry keeps failing until the cache is busted. It runs as a script
# written in an earlier step because image-scan's `alpine` base-package exception matches one plain `&&` part (`apk upgrade --no-cache`);
# a loop inline here would hold `;` and `$()` and never match (scripts/supply-chain/image-scan.ts:184, 266).
RUN { \
      echo '#!/bin/sh'; \
      echo 'for p in libcrypto3:3.5.10-r0 libssl3:3.5.10-r0; do'; \
      echo '  pkg="${p%%:*}" want="${p#*:}"'; \
      echo '  line="$(apk info -e -v "$pkg" 2>/dev/null)"'; \
      echo '  have="${line#"${pkg}-"}"'; \
      echo '  [ -n "$line" ] && [ "$have" != "$line" ] || { echo "apk: $pkg is not installed" >&2; exit 1; }'; \
      echo '  cmp="$(apk version -t "$have" "$want" 2>/dev/null)"'; \
      echo '  case "$cmp" in'; \
      echo '    "="|">") ;;'; \
      echo '    "<") echo "apk: $pkg $have is older than the fixed $want" >&2; exit 1 ;;'; \
      echo '    *) echo "apk: cannot compare $pkg $have with $want" >&2; exit 1 ;;'; \
      echo '  esac'; \
      echo 'done'; \
    } > /usr/local/bin/check-openssl-runtime.sh
RUN apk upgrade --no-cache && sh /usr/local/bin/check-openssl-runtime.sh && rm -f /usr/local/bin/check-openssl-runtime.sh

RUN apk add --no-cache libc6-compat device-mapper findutils ndctl thin-provisioning-tools zfs && \
    echo 'hosts: files mdns4_minimal [NOTFOUND=return] dns mdns4' >> /etc/nsswitch.conf && \
    rm -rf /var/cache/apk/*

# libipmctl stays off (google/cadvisor#3482). libpfm's files are named one by one, not globbed: image-scan can only prove a
# build-stage exception while every COPY out of the stage names a path that can't hold it.
COPY --from=upstream /usr/local/lib/libpfm.so /usr/local/lib/libpfm.so
COPY --from=upstream /usr/local/lib/libpfm.so.4 /usr/local/lib/libpfm.so.4
COPY --from=upstream /usr/local/lib/libpfm.so.4.10.1 /usr/local/lib/libpfm.so.4.10.1
COPY --from=upstream /usr/bin/cadvisor /usr/bin/cadvisor
COPY --from=upstream /usr/bin/entrypoint.sh /usr/bin/entrypoint.sh
COPY --from=upstream /usr/bin/healthcheck.sh /usr/bin/healthcheck.sh

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD /usr/bin/healthcheck.sh

ENTRYPOINT ["/usr/bin/entrypoint.sh"]
