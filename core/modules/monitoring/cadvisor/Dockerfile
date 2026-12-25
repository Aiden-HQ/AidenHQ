# cAdvisor's binary on Alpine 3.24: the upstream image's Alpine 3.23 base lags 3.24's patched packages.
FROM ghcr.io/google/cadvisor:v0.61.1@sha256:4929b70e82079d001d0028b85d6a4dd25ad4666b719455c9542b983489963916 AS upstream

FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
ARG SECURITY_REFRESH=unset
# Keyed to the version the apk layers must install: Docker reuses an unchanged `RUN apk upgrade` (and the `apk add` below it) from an earlier build.
RUN echo 'krb5-libs runtime: 1.22.4-r0'
# Its own plain RUN step: image-scan's alpine exception matches the leading words of one step.
RUN apk upgrade --no-cache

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
