# The box's read tools on a small base: the real `gh` wrapper (core/image/bin/gh) over the real gh release, and the pinned Chrome
# for Testing that core/image/Dockerfile installs (same version and checksums; core/test/sandbox/runner.test.ts fails when they differ).
# Only the libraries a headless Chrome loads (no GTK, icons or fonts: this image prints no page, it dumps its DOM), so the build is quick.
# Built from the repository root by core/test/sandbox/runner.test.ts. No model, no toolchains.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip jq openssl git \
      libxcb-shm0 libx11-xcb1 libx11-6 libxcb1 libxext6 libxrandr2 libxcomposite1 libxdamage1 libxfixes3 \
      libpangocairo-1.0-0 libpango-1.0-0 libatk1.0-0t64 libcairo2 libxrender1 libasound2t64 libfreetype6 libfontconfig1 libdbus-1-3 libnss3 libnspr4 libatk-bridge2.0-0t64 \
      libdrm2 libxkbcommon0 libatspi2.0-0t64 libcups2t64 libxshmfence1 libgbm1 \
 && rm -rf /var/lib/apt/lists/*
RUN case "$(dpkg --print-architecture)" in \
      amd64) sum=76a64c047e63e296c7dc193ec56918dd852b6da8f1dbeeab5e60eb1faed01b7f ;; \
      arm64) sum=dc79baf37de1cd59e48ea51176ab2e2f86822da14fc1f7aec7a9c5f6792843ac ;; \
    esac \
 && curl -fsSLo /tmp/gh.deb "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_$(dpkg --print-architecture).deb" \
 && echo "$sum  /tmp/gh.deb" | sha256sum -c - \
 && apt-get install -y --no-install-recommends /tmp/gh.deb && rm -f /tmp/gh.deb && rm -rf /var/lib/apt/lists/* \
 && /usr/bin/gh --version | grep -q 2.108.0
RUN case "$(dpkg --print-architecture)" in \
      amd64) cft=linux64 sum=6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb ;; \
      arm64) cft=linux-arm64 sum=e843c235a8544e90d5db31d8113d49b3cffc40e57e3701280791a455c2994b5d ;; \
    esac \
 && curl -fsSLo /tmp/chrome.zip "https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/$cft/chrome-$cft.zip" \
 && echo "$sum  /tmp/chrome.zip" | sha256sum -c - \
 && unzip -q /tmp/chrome.zip -d /tmp && mv "/tmp/chrome-$cft" /opt/chrome && rm /tmp/chrome.zip \
 && chmod -R a+rX /opt/chrome && /opt/chrome/chrome --version
ENV AGENT_BROWSER_EXECUTABLE_PATH=/opt/chrome/chrome
# The box's own `chromium` wrapper, as core/image/Dockerfile writes it.
RUN mkdir -p /opt/aidenhq/bin && printf '#!/bin/sh\nexec /opt/chrome/chrome --headless=new --disable-dev-shm-usage --disable-gpu "$@"\n' > /opt/aidenhq/bin/chromium && chmod 755 /opt/aidenhq/bin/chromium
COPY --chmod=755 core/image/bin/gh /usr/local/bin/gh
ENV PATH=/opt/aidenhq/bin:$PATH
RUN mkdir -m 1777 /workspace /aidenhq-out
WORKDIR /workspace
