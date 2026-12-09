# The runner's test image: the real runner and hooks on a small base, with the fake harness named by AIDENHQ_HARNESS_MODULE.
# Built from the repository root by core/test/sandbox/runner.test.ts. No model, no Chrome, no toolchains.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
# apt-source: debian trixie
RUN apt-get update && apt-get install -y --no-install-recommends git=1:2.47.3-0+deb13u1 libnss-wrapper=1.1.16-1 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/aidenhq
COPY core/image/runtime/package.json core/image/runtime/bun.lock core/image/runtime/bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY core/launcher/protocol.ts launcher/protocol.ts
COPY core/image/runner image/runner
COPY core/image/preamble.md image/preamble.md
COPY core/image/gitconfig /etc/gitconfig
COPY core/test/sandbox/fake/home-npmrc /etc/aidenhq/home/.npmrc
COPY --chmod=755 core/image/hooks hooks
COPY core/test/sandbox/fake/harness.ts test/sandbox/fake/harness.ts
ENV AIDENHQ_HARNESS_MODULE=/opt/aidenhq/test/sandbox/fake/harness.ts
# Checkpoints within a test's seconds, not production's minutes.
ENV AIDENHQ_CHECKPOINT_MIN_MS=300 AIDENHQ_CHECKPOINT_MAX_MS=2000
# Any uid writes here, as in the computer image.
RUN mkdir -p /workspace /aidenhq-cache && chmod 1777 /workspace /aidenhq-cache
WORKDIR /workspace
ENTRYPOINT ["bun", "/opt/aidenhq/image/runner/main.ts"]
