# Caddy v2.11.9 built from its tagged source with Go 1.27.5 and current Go modules. Upstream's prebuilt binary
# embeds go1.27.3, golang.org/x/net v0.60.0 and github.com/klauspost/compress v1.20.1, which carry HIGH
# GO-2026-6860/-7037/-7038/-7051/-7052 and GHSA-fpmh-frq8-7rj8. Build with Caddy's release tags; verify the
# toolchain, source and default Caddyfile/index assets by sha256 and delete the build tree in the same layer.
# go.mod and go.sum hold the resolved Go modules, committed beside this Dockerfile so image-scan sees them.
FROM alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
ARG SECURITY_REFRESH=unset
RUN apk upgrade --no-cache

RUN apk add --no-cache ca-certificates curl libcap mailcap

COPY go.mod go.sum /tmp/caddy-build/

RUN set -eux; \
    case "$(apk --print-arch)" in \
      x86_64) goarch=amd64; gosum=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91 ;; \
      aarch64) goarch=arm64; gosum=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb ;; \
      *) echo "unsupported architecture: $(apk --print-arch)" >&2; exit 1 ;; \
    esac; \
    mkdir -p /tmp/caddy-build /config/caddy /data/caddy /etc/caddy /usr/share/caddy; \
    chmod 1777 /config/caddy /data/caddy; \
    wget -q -O /tmp/caddy-build/go.tar.gz "https://go.dev/dl/go1.27.5.linux-$goarch.tar.gz"; \
    echo "$gosum  /tmp/caddy-build/go.tar.gz" | sha256sum -c -; \
    wget -q -O /tmp/caddy-build/caddy.tar.gz "https://github.com/caddyserver/caddy/archive/refs/tags/v2.11.9.tar.gz"; \
    echo "fefbe1f72b7a7e244f348c20eba377bb1e6964f51594229d2f38c49eaa2aa9a4  /tmp/caddy-build/caddy.tar.gz" | sha256sum -c -; \
    wget -q -O /tmp/caddy-build/Caddyfile "https://github.com/caddyserver/dist/raw/33ae08ff08d168572df2956ed14fbc4949880d94/config/Caddyfile"; \
    echo "66177d46fa761acb07208065db9b0274cb1b12c02ac43b9bfc9857b698b1ccfe  /tmp/caddy-build/Caddyfile" | sha256sum -c -; \
    wget -q -O /tmp/caddy-build/index.html "https://github.com/caddyserver/dist/raw/33ae08ff08d168572df2956ed14fbc4949880d94/welcome/index.html"; \
    echo "70a45d667679109cd6b25502554597f21536ee995ada0549251167bd171533b9  /tmp/caddy-build/index.html" | sha256sum -c -; \
    tar -xzf /tmp/caddy-build/go.tar.gz -C /tmp/caddy-build; \
    tar -xzf /tmp/caddy-build/caddy.tar.gz -C /tmp/caddy-build; \
    cd /tmp/caddy-build/caddy-2.11.9; \
    cp /tmp/caddy-build/go.mod /tmp/caddy-build/go.sum .; \
    export HOME=/tmp GOROOT=/tmp/caddy-build/go GOTOOLCHAIN=local GOTELEMETRY=off GOPATH=/tmp/caddy-build/gopath GOCACHE=/tmp/caddy-build/cache; \
    CGO_ENABLED=0 /tmp/caddy-build/go/bin/go build -mod=readonly -tags="nobadger nomysql nopgx" -trimpath \
      -ldflags="-s -w -X github.com/caddyserver/caddy/v2.CustomVersion=v2.11.9" \
      -o /usr/bin/caddy ./cmd/caddy; \
    install -m 0644 /tmp/caddy-build/Caddyfile /etc/caddy/Caddyfile; \
    install -m 0644 /tmp/caddy-build/index.html /usr/share/caddy/index.html; \
    cd /; \
    rm -rf /tmp/caddy-build

# COPY does not preserve file capabilities; restore the upstream image's ability to bind 80/443.
RUN setcap cap_net_bind_service=+p /usr/bin/caddy

ENV XDG_CONFIG_HOME=/config
ENV XDG_DATA_HOME=/data

EXPOSE 80
EXPOSE 443
EXPOSE 443/udp
EXPOSE 2019

WORKDIR /srv

CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
