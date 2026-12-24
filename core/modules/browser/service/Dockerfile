# Built from core/modules: one headed Chromium with a kept profile, its screen on a unix-socket VNC server, and what stands in front of
# it as the only way in. Two services run this image: the browser module's bridge (the default command) and the calls module's Meet
# service, which adds a sound server and the speech model's runtime (sherpa-onnx).
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun

FROM bun AS deps
WORKDIR /app
COPY browser/service/package.json browser/service/bun.lock ./
RUN bun install --frozen-lockfile --production

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS nl
ARG SECURITY_REFRESH=0
RUN apt-get update && apt-get -y upgrade && apt-get install -y --no-install-recommends gcc libc6-dev
COPY calls/service/nl.c /nl.c
RUN gcc -shared -fPIC -O2 -Wall -Werror -o /nl.so /nl.c

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
# A release build passes a fresh value so the security upgrades are not served from a stale layer.
ARG SECURITY_REFRESH=0
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get -y upgrade && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl chromium chromium-sandbox tigervnc-standalone-server openbox pulseaudio pulseaudio-utils sox \
    fonts-liberation fonts-noto-core fonts-noto-color-emoji fonts-wqy-microhei \
 && rm -rf /var/lib/apt/lists/*
# apt-source: debian trixie-backports
# apt-expires: 2027-02-28
# apt-pins: curl libcurl4t64 libnghttp3-9 libngtcp2-16 libngtcp2-crypto-ossl0
RUN printf 'deb http://deb.debian.org/debian trixie-backports main\n' > /etc/apt/sources.list.d/trixie-backports.list \
 && apt-get update --error-on=any && apt-get install -y --no-install-recommends \
      curl=8.23.0-2~bpo13+1 libcurl4t64=8.23.0-2~bpo13+1 \
      libnghttp3-9=1.15.0-1~bpo13+1 libngtcp2-16=1.22.1-1~bpo13+1 libngtcp2-crypto-ossl0=1.22.1-1~bpo13+1 \
 && rm -f /etc/apt/sources.list.d/trixie-backports.list \
 && rm -rf /var/lib/apt/lists/*
# The driver, at the version the box image pins: its native binary, checked against the digest.
ARG TARGETARCH
RUN set -e; case "$TARGETARCH" in \
      arm64) arch=arm64 sum=ae36beee3d602231fcb910f66989e4b7c27fe1a5f8455bd2191929fc47606f13 ;; \
      amd64) arch=x64 sum=6f94b49e3393e41d4c7355dca461d0d650addbf3adcc1ddca8a9af335ebe04f6 ;; \
      *) echo "no agent-browser for $TARGETARCH" >&2; exit 1 ;; esac; \
    curl -fsSL -o /tmp/ab.tgz "https://registry.npmjs.org/@agent-browser/cli-linux-$arch-gnu/-/cli-linux-$arch-gnu-0.45.0.tgz"; \
    echo "$sum  /tmp/ab.tgz" | sha256sum -c -; \
    tar -xzf /tmp/ab.tgz -C /usr/local/bin --strip-components=2 package/bin/agent-browser; rm /tmp/ab.tgz; chmod 755 /usr/local/bin/agent-browser
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=deps /app/node_modules /app/node_modules
COPY browser/src/contract.ts /app/browser/src/contract.ts
COPY browser/service/src /app/browser/service/src
COPY calls/src/contract.ts /app/calls/src/contract.ts
COPY calls/src/answer/address.ts /app/calls/src/answer/address.ts
COPY calls/service/src /app/calls/service/src
COPY calls/service/pulse.pa /app/calls/service/pulse.pa
COPY --from=nl /nl.so /app/calls/service/nl.so
# Never offers to keep a password: sign-ins stay as the sites' own cookies, and agents share this profile.
# The browser itself never signs in to Google (websites still do): Chromium's own account sync signs the site out on the next start.
RUN mkdir -p /etc/chromium/policies/managed && echo '{"PasswordManagerEnabled":false,"BrowserSignin":0}' > /etc/chromium/policies/managed/aidenhq.json
RUN useradd -u 1000 -m browser && mkdir -p /data /tmp/.X11-unix && chown 1000:1000 /data && chmod 1777 /tmp/.X11-unix
USER browser
ENV HOME=/data/home DISPLAY=:1
EXPOSE 8080
CMD ["bun", "/app/browser/service/src/main.ts"]
