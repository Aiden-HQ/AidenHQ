# The runner's test image: the real runner and hooks on a small base, with the fake harness named by AIDENHQ_HARNESS_MODULE.
# Built from the repository root by core/test/sandbox/runner.test.ts. No model, no Chrome, no toolchains.
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
RUN apt-get update && apt-get install -y --no-install-recommends git libnss-wrapper && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/aidenhq
COPY core/image/runtime/package.json core/image/runtime/bun.lock core/image/runtime/bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY core/launcher/protocol.ts launcher/protocol.ts
COPY core/image/runner image/runner
COPY core/image/gitconfig /etc/gitconfig
COPY core/test/sandbox/fake/home-npmrc /etc/aidenhq/home/.npmrc
COPY --chmod=755 core/image/hooks hooks
COPY core/test/sandbox/fake/harness.ts test/sandbox/fake/harness.ts
ENV AIDENHQ_HARNESS_MODULE=/opt/aidenhq/test/sandbox/fake/harness.ts
# Any uid writes here, as in the computer image.
RUN mkdir -p /workspace /aidenhq-cache && chmod 1777 /workspace /aidenhq-cache
WORKDIR /workspace
ENTRYPOINT ["bun", "/opt/aidenhq/image/runner/main.ts"]
