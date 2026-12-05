# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The hosted kernel image (docs/design/hosted.md; deploy/helm/aidenhq): the product checkout at /app with the host-side
# packages' dependencies, run as uid 1000. It runs the kernel, compile, Paperclip setup and the hosted apply. Built from the
# repository root (scripts/release-images.ts `kernel`). config/ and data/ link into the instance's volume at /data; the tracked
# config templates stay as config.dist (kernel/src/kube/start.ts copies them in). /app itself is the kernel's, for what an
# apply writes beside the checkout each time (compose.modules.yaml, config.next/).
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
# No npm at run time: drop the bundled npm, npx and corepack (their undici, brace-expansion and tar 7.x carry advisories).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# The binaries the kernel spawns: git (codehost-local, the instance checkout), ps (jobs.ts runAlive), flock (the apply lock), tar.
RUN apt-get update && apt-get install -y --no-install-recommends git procps util-linux tar ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN bun install --cwd kernel --frozen-lockfile --ignore-scripts --production --silent \
 && bun install --cwd scripts --frozen-lockfile --ignore-scripts --silent \
 && mv config config.dist && ln -s /data/config config && rm -rf data && ln -s /data/data data \
 && chown 1000:1000 /app
ARG AIDENHQ_PRODUCT_SHA=""
ENV AIDENHQ_PRODUCT_SHA=${AIDENHQ_PRODUCT_SHA} AIDENHQ_RUNTIME=kubernetes NODE_ENV=production
USER 1000:1000
EXPOSE 3120 3129 3130 8200 8201
CMD ["node", "--disable-warning=ExperimentalWarning", "kernel/src/kube/start.ts"]
