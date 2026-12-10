# The release builds this image from core/modules/primer/db (release-core.yml `primer-db`) into the public ghcr.io/aiden-hq/primer-db
# (the retired legacy tree keeps its own copy for legacy releases only).
# The upstream postgres 17.12 image on a trixie base. The image's own /usr/local/bin/gosu (prebuilt 1.20, cut with go1.24.6) carries critical and high stdlib findings, so it is replaced by gosu 1.20 built from source with Go 1.26.11, which clears them. Both downloads are verified by sha256 per architecture (amd64 and arm64). The build stays in the final stage (a golang stage would add that image to image-scan's registry scan); toolchain, sources and downloader are deleted in the same layer. .github/image-scan-exceptions.yaml ignores this path when the final `RUN gosu --version` is present. PostgreSQL, entrypoint, locale and uid are unchanged, so the existing db volume needs no upgrade.
FROM postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
# The distro's security upgrade runs at build time (no per-package pins or floors). It may also take a newer PostgreSQL 17 build of the same major.
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && rm -rf /var/lib/apt/lists
RUN set -eux; \
    savedAptMark="$(apt-mark showmanual)"; \
    apt-get update --error-on=any; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    mkdir -p /tmp/gosu-build; \
    case "$(dpkg --print-architecture)" in \
      amd64) goarch=amd64; gosum=9849f4e04ee35303714e34fbc3ac8ab44ea3e448a95aa182f91e3b9b79c710ec ;; \
      arm64) goarch=arm64; gosum=6c2f29b458b5add0835f18b776f69c8881a6d88428f1484a6da55755e620757e ;; \
      *) echo "unsupported architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/gosu-build/go.tar.gz "https://go.dev/dl/go1.26.11.linux-$goarch.tar.gz"; \
    echo "$gosum  /tmp/gosu-build/go.tar.gz" | sha256sum -c -; \
    curl -fsSLo /tmp/gosu-build/gosu.tar.gz https://github.com/tianon/gosu/archive/refs/tags/1.20.tar.gz; \
    echo "207a2045e890d3ca3326027c5f585733085960b401a49dbc00e3bb628c054cf8  /tmp/gosu-build/gosu.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gosu-build/go.tar.gz -C /tmp/gosu-build; \
    tar -xzf /tmp/gosu-build/gosu.tar.gz -C /tmp/gosu-build; \
    cd /tmp/gosu-build/gosu-1.20; \
    CGO_ENABLED=0 GOTOOLCHAIN=local GOPATH=/tmp/gosu-build/gopath GOCACHE=/tmp/gosu-build/cache \
      /tmp/gosu-build/go/bin/go build -o /usr/local/bin/gosu; \
    cd /; \
    rm -rf /tmp/gosu-build; \
    apt-mark auto '.*' > /dev/null; \
    [ -z "$savedAptMark" ] || apt-mark manual $savedAptMark > /dev/null; \
    apt-get purge -y --auto-remove; \
    rm -rf /var/lib/apt/lists/*
RUN gosu --version
