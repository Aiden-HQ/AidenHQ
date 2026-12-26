# The core release builds this image from core/caddy (release-core.yml key `caddy`) into the public
# ghcr.io/aiden-hq/aidenhq-caddy. The digest-pinned upstream Caddy image (core/release-pins.json images.caddy) supplies
# only the binary and default assets, so the final stage runs on a newer Alpine base than the upstream image ships.
# SECURITY_REFRESH busts the upgrade layer weekly. scripts/lint/image-policy.ts requires it before the
# upgrade in the same stage, with no per-package pins or version floors here.
FROM caddy:2.11.9@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7 AS upstream

# Alpine 3.25: its main repo carries curl/libcurl 8.24.0-r0; the upstream Caddy 2.11 image still builds on Alpine 3.24
# (curl/libcurl 8.23.0-r0). Nothing from the upstream stage's package database is copied out.
FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
ARG SECURITY_REFRESH=unset
RUN apk upgrade --no-cache

RUN apk add --no-cache ca-certificates curl libcap mailcap

RUN set -eux; \
    mkdir -p /config/caddy /data/caddy /etc/caddy /usr/share/caddy; \
    chmod 1777 /config/caddy /data/caddy

COPY --from=upstream /usr/bin/caddy /usr/bin/caddy
COPY --from=upstream /etc/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=upstream /usr/share/caddy/index.html /usr/share/caddy/index.html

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
