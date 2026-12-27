# node_exporter v1.13.1 built from its tagged source with Go 1.27.5 and current Go modules. Upstream's v1.13.1 image is
# cut with go1.27.4, golang.org/x/net v0.62.0 and golang.org/x/crypto v0.58.0 on busybox 1.38.0, which carry high
# GO-2026-7037/-7038/-7051/-7052 and busybox CVE-2026-38753/-38754/-38755; this rebuild clears them. CGO_ENABLED=0 matches
# upstream's Linux build and keeps the binary static. Both downloads are verified by sha256 per architecture (amd64 and
# arm64); toolchain, sources and downloader are deleted in the same layer.
FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
ARG SECURITY_REFRESH=unset
RUN apk upgrade --no-cache
RUN set -eux; \
    case "$(apk --print-arch)" in \
      x86_64) goarch=amd64; gosum=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91 ;; \
      aarch64) goarch=arm64; gosum=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb ;; \
      *) echo "unsupported architecture: $(apk --print-arch)" >&2; exit 1 ;; \
    esac; \
    mkdir -p /tmp/ne-build; \
    wget -q -O /tmp/ne-build/go.tar.gz "https://go.dev/dl/go1.27.5.linux-$goarch.tar.gz"; \
    echo "$gosum  /tmp/ne-build/go.tar.gz" | sha256sum -c -; \
    wget -q -O /tmp/ne-build/node_exporter.tar.gz "https://github.com/prometheus/node_exporter/archive/refs/tags/v1.13.1.tar.gz"; \
    echo "329f02a71a0bb007e7e700f12ff724b019415730fb60bdf724bf2b28f3d5f223  /tmp/ne-build/node_exporter.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/ne-build/go.tar.gz -C /tmp/ne-build; \
    tar -xzf /tmp/ne-build/node_exporter.tar.gz -C /tmp/ne-build; \
    cd /tmp/ne-build/node_exporter-1.13.1; \
    export HOME=/tmp GOROOT=/tmp/ne-build/go GOTOOLCHAIN=local GOTELEMETRY=off GOPATH=/tmp/ne-build/gopath GOCACHE=/tmp/ne-build/cache; \
    /tmp/ne-build/go/bin/go get golang.org/x/net@v0.64.0 golang.org/x/crypto@v0.60.0; \
    CGO_ENABLED=0 /tmp/ne-build/go/bin/go build -trimpath \
      -ldflags="-s -w -X github.com/prometheus/common/version.Version=1.13.1 -X github.com/prometheus/common/version.Revision=0192dd896337e6eeb5935024cd5d8aec431caf3a" \
      -o /bin/node_exporter .; \
    cd /; \
    rm -rf /tmp/ne-build
EXPOSE 9100
USER nobody
ENTRYPOINT ["/bin/node_exporter"]
