# The one browser image (agent-browser + pinned Chrome); agent-base and every computer image build FROM it.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
# npm 11.21.2: the npm bundled with Node 24.22.3 carries undici/brace-expansion with published advisories.
RUN npm install -g npm@11.21.2

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
# Image prunes skip the keep label: pruning these base images leaves every job "Queued" until an apply rebuilds them.
# glibc >= 2.43-8 (CVE-2026-84243) is a floor, not an exact pin: if sid drops the exact version, upgrade instead; the check still fails below it.
# apt-source: debian sid
RUN apt-get update && { apt-get install -y --no-install-recommends libc6=2.43-8 libc-bin=2.43-8 \
      || apt-get upgrade -y libc6 libc-bin; } \
 && for p in libc6 libc-bin libc-gconv-modules-extra; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-8 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-8" >&2; exit 1; }; \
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
LABEL aidenhq.keep=true
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip \
      libxcb-shm0 libx11-xcb1 libx11-6 libxcb1 libxext6 libxrandr2 libxcomposite1 libxcursor1 libxdamage1 libxfixes3 libxi6 \
      libgtk-3-0t64 libpangocairo-1.0-0 libpango-1.0-0 libatk1.0-0t64 libcairo-gobject2 libcairo2 libgdk-pixbuf-2.0-0 \
      libxrender1 libasound2t64 libfreetype6 libfontconfig1 libdbus-1-3 libnss3 libnss3-tools libnspr4 libatk-bridge2.0-0t64 \
      libdrm2 libxkbcommon0 libatspi2.0-0t64 libcups2t64 libxshmfence1 libgbm1 fonts-liberation fonts-noto-color-emoji \
      fonts-noto-cjk fonts-freefont-ttf \
    && rm -rf /var/lib/apt/lists/*
# krb5 >= 1.22.3-1 (seven high CVEs); naming the installed packages upgrades them. agent-base and engineer repeat this step.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libkrb5-3 libgssapi-krb5-2 libkrb5support0 libk5crypto3 \
    && for p in libkrb5-3 libgssapi-krb5-2 libkrb5support0 libk5crypto3; do \
         v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 1.22.3-1 \
           || { echo "krb5: $p is ${v:-not installed}, need >= 1.22.3-1" >&2; exit 1; }; \
       done \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local /usr/local
RUN npm i -g agent-browser@0.41.2 && npm cache clean --force
# Chrome for Testing (critical CVE fix), checksummed.
RUN case "$(dpkg --print-architecture)" in \
      amd64) cft=linux64 sum=59e3b43f8b3aaa292238fbdcfb36a93127debd53e212510dcdc2cc8812b4b57e ;; \
      arm64) cft=linux-arm64 sum=91669b5de79af808d498037dd974e4b09461776a1b5240b3bb656abd17e5d3ab ;; \
    esac \
    && curl -fsSLo /tmp/chrome.zip "https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.88/$cft/chrome-$cft.zip" \
    && echo "$sum  /tmp/chrome.zip" | sha256sum -c - \
    && unzip -q /tmp/chrome.zip -d /tmp && mv "/tmp/chrome-$cft" /opt/chrome && rm /tmp/chrome.zip \
    && chmod -R a+rX /opt/chrome && /opt/chrome/chrome --version
ENV AGENT_BROWSER_EXECUTABLE_PATH=/opt/chrome/chrome
# Also for login shells: Codex runs `bash -lc` without the image env, and agent-browser would then download its own Chrome.
RUN echo 'export AGENT_BROWSER_EXECUTABLE_PATH=/opt/chrome/chrome' > /etc/profile.d/agent-browser.sh
