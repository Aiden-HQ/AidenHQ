# Grafana's MCP server. The published tag is bookworm, which lags its fixes, so only its prebuilt binary (CGO_ENABLED=0,
# statically linked) and its CA trust store are copied in, onto a digest-pinned Debian sid base that takes the security upgrade.
FROM grafana/mcp-grafana:2.5.0@sha256:fcdba8b0cbab05b26699f4d22747d44616da3e5258fb4d8a47342d73fdd95ebd AS upstream

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && rm -rf /var/lib/apt/lists/*
# sid-slim ships no CA certificates and the server calls Grafana over TLS: take the upstream image's bundle.
COPY --from=upstream /etc/ssl /etc/ssl
# The upstream image runs as mcp-grafana, uid 1000, gid 999; this base has no such account, so it is re-created, and the
# runtime keeps that identity so a mounted secret readable by gid 999 stays readable.
RUN groupadd --gid 999 mcp-grafana && useradd --uid 1000 --gid 999 --create-home --shell /bin/sh mcp-grafana
WORKDIR /app
COPY --from=upstream /app/mcp-grafana /app/mcp-grafana
USER 1000:999
EXPOSE 8000
ENTRYPOINT ["/app/mcp-grafana", "--transport", "sse", "--address", "0.0.0.0:8000"]
