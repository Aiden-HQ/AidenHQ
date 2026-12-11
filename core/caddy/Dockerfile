# The core release builds this image from core/caddy (release-core.yml key `caddy`) into the public
# ghcr.io/aiden-hq/aidenhq-caddy. The base is the digest core/release-pins.json images.caddy names, so a pin bump moves
# the build base. SECURITY_REFRESH busts the upgrade layer weekly. scripts/lint/image-policy.ts requires it before the
# upgrade in the same stage, with no per-package pins or version floors here.
FROM caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b
ARG SECURITY_REFRESH=unset
RUN apk upgrade --no-cache
