# The CI runner (ported from modules/ci/runner): the official Actions runner image (pinned below) without what our jobs never run and what
# carries known vulnerabilities (image-scan):
#   - externals/node20*: Node 20 is end of life (20.20.2 has CVE-2026-111497, critical, in CISA's KEV, and no fixed 20.x will ship). Every action our
#     workflows pin (checkout, setup-node) runs on node24.
#   - node24's bundled npm, npx and corepack: actions run `node` directly (undici, brace-expansion advisories).
#   - the Docker engine, containerd, runc and buildx: the runner gets no Docker socket.
# image-scan scans the base as published: each path the RUN rm below deletes is an entry there
# too, conditioned on this rm naming it, so keep it one `rm -rf` with every path as an argument.
# Node for the jobs sits in setup-node's tool cache, and on PATH as on a hosted runner (a job that never runs setup-node, like core-pg's, runs Bun's
# installer with it); (<cache>/node/<version>/<x64|arm64> plus <arch>.complete) so `node-version: 24.x` resolves without a
# download (setup-node took 9-16 s a job). npm 11.21.3 keeps the bundled tree the base ships (the vulnerable undici and brace-expansion are fixed); the exact
# `npm install -g npm@<version>` form, no other flag or argument, is what its image-scan exception accepts.
# Every base below is a multi-arch index: the core release builds amd64 and arm64 from this one file.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node
RUN npm install -g npm@11.21.3

FROM ghcr.io/actions/actions-runner:2.339.0@sha256:10b27a808cadac719f97ba54e0aad3f97de2809fae33a9d7c0e7173147952359
ARG TARGETARCH
USER root
# iproute2: the product's kernel runs `ip`, which its unit tests reach (the base image has none). The distro's security upgrade runs first, at build time (no per-package pins or floors).
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any \
 && apt-get upgrade -y --with-new-pkgs \
 && apt-get install -y --no-install-recommends iproute2 \
 && rm -rf /var/lib/apt/lists/*
# Postgres 18 with pgvector for core's flow tests (.github/workflows/ci.yml core-pg), which reach it at 127.0.0.1:54318 as on a hosted runner,
# where core/compose.dev.yaml starts it in Docker (none here). /opt/aidenhq/pg-start starts it in about a second from the data directory made
# below. Versions match that pin (Postgres 18, pgvector 1.0.0); pgvector 1.0.0's noble build is under 7 days old (2026-12-10), taken anyway to
# match CI and production (owner, 2026-12-12: the age rule is soft). The PGDG signing key is vendored (pgdg.asc,
# B97B 0AFC AA1A 47F0 44F2 44A0 7FCC 7D46 ACCC 4CF8); no main cluster is created. The pins are the floor: the upgrade after them takes PGDG's
# security fixes on every SECURITY_REFRESH rebuild, as the distro's own packages get theirs (mirror.sh fails a leg whose pgvector then
# differs from core/compose.dev.yaml's pin).
COPY --chown=root:root --chmod=0444 pgdg.asc /etc/apt/keyrings/pgdg.asc
# apt-source: https://apt.postgresql.org/pub/repos/apt noble-pgdg main
# apt-pins: postgresql-18 postgresql-client-18 postgresql-18-pgvector
RUN echo "deb [signed-by=/etc/apt/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt noble-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && mkdir -p /etc/postgresql-common && echo "create_main_cluster = false" > /etc/postgresql-common/createcluster.conf \
 && apt-get update --error-on=any \
 && apt-get install -y --no-install-recommends postgresql-18=18.7-1.pgdg24.04+5 postgresql-client-18=18.7-1.pgdg24.04+5 postgresql-18-pgvector=1.0.0-1.pgdg24.04+1 \
 && apt-get upgrade -y --with-new-pkgs \
 && rm -rf /var/lib/apt/lists/* \
 && install -d -o runner -g runner -m 0700 /opt/aidenhq/pgdata \
 && runuser -u runner -- /usr/lib/postgresql/18/bin/initdb -D /opt/aidenhq/pgdata -U postgres --auth=trust --no-sync -E UTF8 --locale=C.UTF-8 > /dev/null
COPY --chown=root:root --chmod=0555 pg-start.sh /opt/aidenhq/pg-start
RUN rm -rf /home/runner/externals/node20 /home/runner/externals/node20_alpine \
      /home/runner/externals/node24_alpine /home/runner/externals/node24/lib/node_modules /home/runner/externals/node24/bin/npm \
      /home/runner/externals/node24/bin/npx /home/runner/externals/node24/bin/corepack /home/runner/externals/node24/bin/node \
      /usr/bin/containerd /usr/bin/containerd-shim-runc-v2 /usr/bin/ctr /usr/bin/docker /usr/bin/docker-init \
      /usr/bin/docker-proxy /usr/bin/dockerd /usr/bin/runc /usr/local/lib/docker
# The runner's own node24 (24.22.1, high CVEs fixed in 24.22.3) is deleted above and replaced by the digest-pinned 24.23.0 binary, the one the tool cache gets below.
COPY --from=node /usr/local/bin/node /home/runner/externals/node24/bin/node
ENV RUNNER_TOOL_CACHE=/opt/hostedtoolcache
# The runner owns the tool cache (setup-node downloads versions not baked in here, which fails with EACCES if it is root-owned): the files are copied
# in as its own and moved under the platform's folder name (setup-node's: x64 or arm64), so no layer rewrites the Node tree a second time.
COPY --from=node --chown=runner:runner /usr/local/bin/node /opt/hostedtoolcache/node/24.23.0/stage/bin/node
COPY --from=node --chown=runner:runner /usr/local/lib/node_modules /opt/hostedtoolcache/node/24.23.0/stage/lib/node_modules
COPY --from=node --chown=runner:runner /usr/local/include/node /opt/hostedtoolcache/node/24.23.0/stage/include/node
# grype for the image-scan check (scans directories and base images without building: no Docker here): the security module's pin, a static binary.
COPY --from=anchore/grype:v0.122.1@sha256:661583704a253c0448ed63998b5ea2cd9d5a76ee71eedc4aed439b8ce3e93a1c /grype /usr/local/bin/grype
# /opt/aidenhq/node: the tool cache's node whatever the platform, the one the job-started hook runs.
RUN case "$TARGETARCH" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo "unsupported TARGETARCH '$TARGETARCH'" >&2; exit 1 ;; esac \
 && cd /opt/hostedtoolcache/node/24.23.0 \
 && mv stage "$arch" \
 && cd "$arch/bin" \
 && ln -s ../lib/node_modules/npm/bin/npm-cli.js npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js npx \
 && touch "/opt/hostedtoolcache/node/24.23.0/$arch.complete" \
 && chown -h runner:runner npm npx /opt/hostedtoolcache /opt/hostedtoolcache/node /opt/hostedtoolcache/node/24.23.0 \
      "/opt/hostedtoolcache/node/24.23.0/$arch" "/opt/hostedtoolcache/node/24.23.0/$arch.complete" "/opt/hostedtoolcache/node/24.23.0/$arch/bin" \
      "/opt/hostedtoolcache/node/24.23.0/$arch/lib" "/opt/hostedtoolcache/node/24.23.0/$arch/include" \
 && mkdir -p /opt/aidenhq \
 && ln -s "/opt/hostedtoolcache/node/24.23.0/$arch/bin/node" /opt/aidenhq/node \
 && ln -s /opt/aidenhq/node /usr/local/bin/node
# The job-started hook (job-started.sh, .ts) refuses untrusted jobs (fork PRs, other repos) before any step runs. Root-owned and read-only, outside every
# checkout; /opt/aidenhq/allowed is written once by start.sh, which then makes it read-only.
COPY --chown=root:root --chmod=0555 job-started.sh /opt/aidenhq/job-started.sh
COPY --chown=root:root --chmod=0444 job-started.ts /opt/aidenhq/job-started.ts
# The entrypoint (the launcher's `runner` kind runs it): reads the one start file the launcher copies into /opt/aidenhq/start before the container
# starts (the registration token never sits in the container's environment, argv or labels), deletes it, registers and runs one job.
COPY --chown=root:root --chmod=0555 start.sh /opt/aidenhq/start.sh
RUN install -o runner -g runner -m 0644 /dev/null /opt/aidenhq/allowed \
 && install -d -o runner -g runner -m 0700 /opt/aidenhq/start
ENV ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/aidenhq/job-started.sh
# Silences the runner's own debug log (it filled the host's logs); the job's own output still reaches GitHub.
ENV ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=0
USER runner
WORKDIR /home/runner
ENTRYPOINT ["/opt/aidenhq/start.sh"]
