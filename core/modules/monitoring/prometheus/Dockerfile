# Prometheus v3.17.0 with its config baked in (modules ship no bind mounts); release date in docs/design/monitoring.md.
# Built from its tagged source with Go 1.27.5 and golang.org/x/net v0.64.0, on Alpine 3.25 (busybox 1.38.0-r13).
# Upstream's prom/prometheus:v3.17.0 image ships a binary cut with go1.27.4 and x/net v0.63.0 on busybox 1.38.0, which
# carry high GO-2026-7037/-7038/-7051/-7052 and CVE-2026-38753/-38754/-38755; this rebuild clears them. Downloads are
# verified by sha256 per architecture; the toolchain, sources and downloader are deleted in the same layer.
FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
ARG SECURITY_REFRESH=unset
RUN apk upgrade --no-cache

RUN set -eux; \
    case "$(apk --print-arch)" in \
      x86_64) goarch=amd64; gosum=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91 ;; \
      aarch64) goarch=arm64; gosum=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb ;; \
      *) echo "unsupported architecture: $(apk --print-arch)" >&2; exit 1 ;; \
    esac; \
    mkdir -p /tmp/prom-build; \
    wget -q -O /tmp/prom-build/go.tar.gz "https://go.dev/dl/go1.27.5.linux-$goarch.tar.gz"; \
    echo "$gosum  /tmp/prom-build/go.tar.gz" | sha256sum -c -; \
    wget -q -O /tmp/prom-build/prometheus.tar.gz "https://github.com/prometheus/prometheus/archive/refs/tags/v3.17.0.tar.gz"; \
    echo "a55fa2e4434299eea144768fa77a6eef0d3bda52db35927e5b2d48d9bf2383d1  /tmp/prom-build/prometheus.tar.gz" | sha256sum -c -; \
    wget -q -O /tmp/prom-build/web-ui.tar.gz "https://github.com/prometheus/prometheus/releases/download/v3.17.0/prometheus-web-ui-3.17.0.tar.gz"; \
    echo "7ccce00ce1179e1b9efb28c82b63b6bed11b6503be9a371cb364f6be9cb84d01  /tmp/prom-build/web-ui.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/prom-build/go.tar.gz -C /tmp/prom-build; \
    tar -xzf /tmp/prom-build/prometheus.tar.gz -C /tmp/prom-build; \
    mkdir -p /tmp/prom-build/ui; \
    tar -xzf /tmp/prom-build/web-ui.tar.gz -C /tmp/prom-build/ui; \
    cd /tmp/prom-build/prometheus-3.17.0; \
    export HOME=/tmp GOROOT=/tmp/prom-build/go GOTOOLCHAIN=local GOTELEMETRY=off GOPATH=/tmp/prom-build/gopath GOCACHE=/tmp/prom-build/cache GOPROXY=https://proxy.golang.org; \
    /tmp/prom-build/go/bin/go get golang.org/x/net@v0.64.0; \
    cd web/ui; \
    cp embed.go.tmpl embed.go; \
    find /tmp/prom-build/ui/static -type f ! -name '*.gz' | while read -r file; do \
      dest="${file#/tmp/prom-build/ui/static}"; \
      mkdir -p "static$(dirname "$dest")"; \
      gzip -c "$file" > "static${dest}.gz"; \
    done; \
    find static -type f -name '*.gz' | LC_ALL=C sort | while read -r f; do echo "//go:embed $f" >> embed.go; done; \
    echo "var EmbedFS embed.FS" >> embed.go; \
    cd /tmp/prom-build/prometheus-3.17.0; \
    LDFLAGS="-s -w -X github.com/prometheus/common/version.Version=3.17.0 -X github.com/prometheus/common/version.Revision=09044a3c117f4690a75518ae0ef591a9c7181939 -X github.com/prometheus/common/version.Branch=HEAD -X github.com/prometheus/common/version.BuildUser=aidenhq -X github.com/prometheus/common/version.BuildDate=$(date -u +%Y%m%d-%H:%M:%S)"; \
    CGO_ENABLED=0 /tmp/prom-build/go/bin/go build -tags "netgo builtinassets" -trimpath -ldflags "$LDFLAGS" -o /bin/prometheus ./cmd/prometheus; \
    CGO_ENABLED=0 /tmp/prom-build/go/bin/go build -tags "netgo builtinassets" -trimpath -ldflags "$LDFLAGS" -o /bin/promtool ./cmd/promtool; \
    cp /tmp/prom-build/prometheus-3.17.0/LICENSE /tmp/prom-build/prometheus-3.17.0/NOTICE /; \
    cd /; \
    rm -rf /tmp/prom-build

COPY prometheus.yml rules.yml /etc/prometheus/

WORKDIR /prometheus
RUN set -eux; \
    mkdir -p /prometheus; \
    chown -R nobody:nobody /etc/prometheus /prometheus; \
    chmod g+w /prometheus

USER nobody
EXPOSE 9090
VOLUME ["/prometheus"]
ENTRYPOINT ["/bin/prometheus"]
CMD ["--config.file=/etc/prometheus/prometheus.yml", "--storage.tsdb.path=/prometheus"]
