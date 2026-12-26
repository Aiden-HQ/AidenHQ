# cAdvisor v0.61.1 built from its tagged source with Go 1.27.5 and current Go modules. Upstream's prebuilt binary (and
# v0.62.0's) is cut with go1.25.14 and golang.org/x/net v0.57.0, which carry critical GO-2026-6612 and other High
# findings (x/crypto, x/text, klauspost/compress, grpc, otel); this rebuild clears them. CGO_ENABLED=0 keeps the binary static
# and needs no libpfm: the monitoring command never sets --perf_events_config, so cAdvisor disables perf events. Both
# downloads are verified by sha256 per architecture (amd64 and arm64); toolchain, sources and downloader are deleted in
# the same layer.
FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
ARG SECURITY_REFRESH=unset
# Keyed to the version the apk layers must install: Docker reuses an unchanged `RUN apk upgrade` (and the `apk add` below it) from an earlier build.
RUN echo 'krb5-libs runtime: 1.22.4-r0'
# Its own plain RUN step: image-scan's alpine exception matches the leading words of one step.
RUN apk upgrade --no-cache

RUN apk add --no-cache libc6-compat device-mapper findutils ndctl thin-provisioning-tools zfs && \
    echo 'hosts: files mdns4_minimal [NOTFOUND=return] dns mdns4' >> /etc/nsswitch.conf && \
    rm -rf /var/cache/apk/*

RUN set -eux; \
    case "$(apk --print-arch)" in \
      x86_64) goarch=amd64; gosum=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91 ;; \
      aarch64) goarch=arm64; gosum=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb ;; \
      *) echo "unsupported architecture: $(apk --print-arch)" >&2; exit 1 ;; \
    esac; \
    mkdir -p /tmp/cad-build; \
    wget -q -O /tmp/cad-build/go.tar.gz "https://go.dev/dl/go1.27.5.linux-$goarch.tar.gz"; \
    echo "$gosum  /tmp/cad-build/go.tar.gz" | sha256sum -c -; \
    wget -q -O /tmp/cad-build/cadvisor.tar.gz "https://github.com/google/cadvisor/archive/refs/tags/v0.61.1.tar.gz"; \
    echo "fbb23e259c3939dcf7ed9aaff2bdc217356f4aaf578541d2d46fbc12a9789ce2  /tmp/cad-build/cadvisor.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/cad-build/go.tar.gz -C /tmp/cad-build; \
    tar -xzf /tmp/cad-build/cadvisor.tar.gz -C /tmp/cad-build; \
    cd /tmp/cad-build/cadvisor-0.61.1/cmd; \
    export HOME=/tmp GOROOT=/tmp/cad-build/go GOTOOLCHAIN=local GOTELEMETRY=off GOPATH=/tmp/cad-build/gopath GOCACHE=/tmp/cad-build/cache; \
    /tmp/cad-build/go/bin/go get \
      golang.org/x/net@v0.64.0 \
      golang.org/x/crypto@v0.60.0 \
      golang.org/x/text@v0.44.0 \
      github.com/klauspost/compress@v1.20.2 \
      google.golang.org/grpc@v1.83.2 \
      go.opentelemetry.io/otel@v1.48.0 \
      go.opentelemetry.io/otel/metric@v1.48.0 \
      go.opentelemetry.io/otel/trace@v1.48.0; \
    CGO_ENABLED=0 /tmp/cad-build/go/bin/go build -tags=netgo -trimpath \
      -ldflags="-s -w -X github.com/google/cadvisor/lib/version.Version=v0.61.1 -X github.com/google/cadvisor/lib/version.Revision=ddc2d54" \
      -o /usr/bin/cadvisor .; \
    install -m 0755 /tmp/cad-build/cadvisor-0.61.1/deploy/entrypoint.sh /usr/bin/entrypoint.sh; \
    install -m 0755 /tmp/cad-build/cadvisor-0.61.1/deploy/healthcheck.sh /usr/bin/healthcheck.sh; \
    cd /; \
    rm -rf /tmp/cad-build

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD /usr/bin/healthcheck.sh

ENTRYPOINT ["/usr/bin/entrypoint.sh"]
