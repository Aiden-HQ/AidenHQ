# Upstream postgres 17.12 on a trixie base that predates fixes for zlib1g, libc, krb5 and openssl (CVE-2026-85091, CVE-2026-19499 and others, DSA-6650-1; glibc's CVE-2026-84243 and its other rows, DSA-6693-1; openssl's nine high CVEs, DSA-6682-1): the installs below pull the trixie-security versions over it.
# Installs stay unpinned (an apt pin without a release arm is dated against noble, which lists no Debian revision); the glibc and krb5 installs assert their version floors so a stale mirror fails the build. CVE-2026-107778 is wont-fix upstream.
# PostgreSQL stays 17.12 with the upstream entrypoint, locale and uid, so the existing app-warehouse_pgdata volume needs no upgrade.
FROM postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
RUN apt-get update && apt-get install -y --no-install-recommends zlib1g
# DSA-6693-1: glibc 2.41-12+deb13u6 in trixie-security fixes CVE-2026-84243 (high) and this image's other glibc rows; the floor fails the build on a stale mirror.
RUN apt-get update && apt-get install -y --no-install-recommends libc6 libc-bin libc-l10n locales \
 && for p in libc6 libc-bin libc-l10n locales; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.41-12+deb13u6 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.41-12+deb13u6" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
# krb5 must reach trixie-security's +deb13u2: the installed version is asserted so a stale mirror fails the build.
RUN apt-get update && apt-get install -y --no-install-recommends libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0 \
 && for p in libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0; do \
      v="$(dpkg-query -W -f='${Version}' "$p" 2>/dev/null)" \
        && dpkg --compare-versions "${v:-0}" ge 1.21.3-5+deb13u2 \
        || { echo "$p is ${v:-not installed}, below 1.21.3-5+deb13u2" >&2; exit 1; }; \
    done
# DSA-6682-1: openssl 3.5.10-1~deb13u1 in trixie-security fixes CVE-2026-107493, -107494, -107496, -120666, -121482, -124709,
# -35190, -84785, -84786, -88822, -88823, -95691, -95692. Naming the installed packages is what upgrades them; the check fails the
# build below 3.5.10-1~deb13u1 rather than ship a stale mirror's copy.
RUN apt-get update && apt-get install -y --no-install-recommends libssl3t64 openssl openssl-provider-legacy \
 && for p in libssl3t64 openssl openssl-provider-legacy; do \
      v="$(dpkg-query -W -f='${Version}' "$p" 2>/dev/null)" \
        && dpkg --compare-versions "${v:-0}" ge 3.5.10-1~deb13u1 \
        || { echo "openssl: $p is ${v:-not installed}, need >= 3.5.10-1~deb13u1" >&2; exit 1; }; \
    done
# pgvector for task search (docs/design/task-search.md), from the base's PGDG trixie repo; apps-mcp's sql/sources.sql creates the extension.
# apt-source: https://apt.postgresql.org/pub/repos/apt trixie-pgdg main
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-17-pgvector=0.8.7-1.pgdg13+2
RUN rm -rf /var/lib/apt/lists/*
# gosu 1.20's prebuilt binary carries go1.24.6 stdlib advisories: rebuilt from source with Go 1.26.11, sha256-verified per architecture (amd64, arm64), in the final stage because a golang stage would join image-scan's registry scan. Toolchain and sources are deleted before the layer ends; .github/image-scan-exceptions.yaml ignores this path while the final `RUN gosu --version` is present.
RUN set -eux; \
    savedAptMark="$(apt-mark showmanual)"; \
    apt-get update; \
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
