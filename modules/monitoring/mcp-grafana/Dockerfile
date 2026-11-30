# Grafana's MCP server as published (a folder of its own so Dependabot bumps it); release date in docs/design/monitoring.md.
# The published tag is bookworm, which has no fix for zlib CVE-2026-85091 or pam CVE-2025-6020, so only its prebuilt binary and
# its CA trust store are copied in, onto a digest-pinned Debian sid base (its own layer is CGO_ENABLED=0, statically linked).
FROM grafana/mcp-grafana:2.3.0@sha256:c27248b5919d09d64ea273ca1b128b32902c6796f6e2dfcd11849d4f1363f9ed AS upstream

FROM debian:sid-slim@sha256:07a3205e8583fdff12d2b05bd030f50437e9fd340ee616df0c05dc77af75767b
# sid-slim ships no CA certificates and the server calls Grafana over TLS: take the bundle the upstream image installed, rather
# than fetching packages at build time. It pins the same trust store the image ran with before.
# glibc 2.43-8 (uploaded 2026-11-28) fixes CVE-2026-84243 (gettext LANGUAGE path traversal, high), which this base's
# layer carries at 2.43-7. Naming a package is what upgrades it; libc-gconv-modules-extra follows libc6's exact Depends.
# 2.43-8 is a floor, not an exact pin: once sid drops 2.43-8 from its pool the exact install fails, so a failed exact
# install falls back to upgrading both packages, and the check then still fails the build below 2.43-8 (a stale or
# partial mirror) rather than ship 2.43-7.
RUN apt-get update && { apt-get install -y --no-install-recommends libc6=2.43-8 libc-bin=2.43-8 \
      || apt-get upgrade -y libc6 libc-bin; } \
 && for p in libc6 libc-bin libc-gconv-modules-extra; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-8 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-8" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
COPY --from=upstream /etc/ssl /etc/ssl
# The upstream image runs as mcp-grafana, uid 1000, gid 999 (/home/mcp-grafana, /bin/sh); this base has no such account, so
# it is re-created, and the runtime keeps that identity so a mounted secret readable by gid 999 stays readable.
RUN groupadd --gid 999 mcp-grafana && useradd --uid 1000 --gid 999 --create-home --shell /bin/sh mcp-grafana
WORKDIR /app
COPY --from=upstream /app/mcp-grafana /app/mcp-grafana
USER 1000:999
EXPOSE 8000
ENTRYPOINT ["/app/mcp-grafana", "--transport", "sse", "--address", "0.0.0.0:8000"]
