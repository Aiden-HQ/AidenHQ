# Grafana's MCP server as published (a folder of its own so Dependabot bumps it); release date in docs/design/monitoring.md.
# The published tag is bookworm, which has no fix for zlib CVE-2026-85091 or pam CVE-2025-6020, so only its prebuilt binary and
# its CA trust store are copied in, onto a digest-pinned Debian sid base (its own layer is CGO_ENABLED=0, statically linked).
FROM grafana/mcp-grafana:2.4.0@sha256:63d4501d3166c2b9242d8a2b5b7df8892c59c6c477be3a2a61bcf8a252671f31 AS upstream

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
# sid-slim ships no CA certificates and the server calls Grafana over TLS: take the upstream image's bundle rather than fetching packages at build time.
# glibc >= 2.43-9 fixes CVE-2026-136270 (OUTPUT_CHARSET, high) and keeps CVE-2026-84243 fixed (libc-gconv-modules-extra follows libc6's Depends): installed exactly, upgraded if sid dropped it from the pool, and the build fails below the floor.
# apt-source: debian sid
RUN apt-get update && { apt-get install -y --no-install-recommends libc6=2.43-9 libc-bin=2.43-9 \
      || apt-get upgrade -y libc6 libc-bin; } \
 && for p in libc6 libc-bin libc-gconv-modules-extra; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-9 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-9" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
# openssl 3.6.5-2 (uploaded 2026-12-02) fixes the ten high CVEs the base layer's 3.6.5-1 carries (CVE-2026-107493, -107494,
# -107496, -120667, -121482, -124709, -84786, -88823, -95691, -95692). Naming the installed packages is what upgrades them; the
# check fails the build below 3.6.5-2 rather than ship a stale mirror's copy.
RUN apt-get update && apt-get install -y --no-install-recommends libssl3t64 openssl openssl-provider-legacy \
 && for p in libssl3t64 openssl openssl-provider-legacy; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 3.6.5-2 \
        || { echo "openssl: $p is ${v:-not installed}, need >= 3.6.5-2" >&2; exit 1; }; \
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
