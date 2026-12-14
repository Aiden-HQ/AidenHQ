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
      amd64) sum=a59bff59fb9652db1047e4574d0cdfb8be907fbc46921edea60555b3a43abcf8 ;; \
      arm64) sum=082b4873a77da76115128a6e5ee1682bfdf18514068ab9023fd45cd1452e839a ;; \
    esac \
 && curl -fsSLo /tmp/gh.deb "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_linux_$(dpkg --print-architecture).deb" \
 && echo "$sum  /tmp/gh.deb" | sha256sum -c - \
 && apt-get install -y --no-install-recommends /tmp/gh.deb && rm -f /tmp/gh.deb && rm -rf /var/lib/apt/lists/* \
 && /usr/bin/gh --version | grep -q 2.106.1
RUN case "$(dpkg --print-architecture)" in \
      amd64) cft=linux64 sum=90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423 ;; \
      arm64) cft=linux-arm64 sum=fe56e982b4c76a71884a0ebc624ad8c0e47a8b64675bca90e588036adfac3fe9 ;; \
    esac \
 && curl -fsSLo /tmp/chrome.zip "https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.59/$cft/chrome-$cft.zip" \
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
