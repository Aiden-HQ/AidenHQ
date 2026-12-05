# The CI runner: the official Actions runner image (pinned below) without what our jobs never run and what carries known vulnerabilities (image-scan):
#   - externals/node20*: Node 20 is end of life (20.20.2 has CVE-2026-111497, critical, in CISA's KEV, and no fixed 20.x will ship). Every action our
#     workflows pin (checkout, setup-node) runs on node24.
#   - node24's bundled npm, npx and corepack: actions run `node` directly (undici, brace-expansion advisories).
#   - the Docker engine, containerd, runc and buildx: the runner gets no Docker socket.
# Still flagged: Microsoft.AspNetCore.WebUtilities 8.0.25 in Runner.Worker (GHSA-x33c-w48q-qrgc), fixed only by an actions/runner release shipping 8.0.34+
# (an expiring entry in .github/image-scan-exceptions.yaml). image-scan scans the base as published: each path the RUN rm below deletes is an entry there
# too, conditioned on this rm naming it, so keep it one `rm -rf` with every path as an argument.
# Node for the jobs sits in setup-node's tool cache (<cache>/node/<version>/x64 plus x64.complete) so `node-version: 24.x` resolves without a download
# (setup-node took 9-16 s a job). npm 11.21.2 replaces the bundled 11.19.1 (vulnerable undici and brace-expansion); the exact `npm install -g npm@<version>`
# form, no other flag or argument, is what its image-scan exception accepts.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
RUN npm install -g npm@11.21.2

FROM ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300
USER root
# iproute2: the product's kernel runs `ip` (kernel/src/sandbox.ts), which its unit tests reach (the base image has none). Noble's versions with the three
# libraries it adds; apt keeps only the current version, so a bump of any of them is a deliberate edit here. libc6 and libc-bin are upgraded from the base's 2.39-0ubuntu8.9 (medium CVEs).
# apt-source: ubuntu noble
RUN apt-get update \
 && apt-get install -y --no-install-recommends iproute2=6.1.0-1ubuntu6.4 libbpf1=1:1.3.0-2build2 libmnl0=1.0.5-2build1 libxtables12=1.8.10-3ubuntu2 libc6=2.39-0ubuntu8.12 libc-bin=2.39-0ubuntu8.12 \
 && rm -rf /var/lib/apt/lists/*
RUN rm -rf /home/runner/externals/node20 /home/runner/externals/node20_alpine \
      /home/runner/externals/node24_alpine /home/runner/externals/node24/lib/node_modules /home/runner/externals/node24/bin/npm \
      /home/runner/externals/node24/bin/npx /home/runner/externals/node24/bin/corepack /home/runner/externals/node24/bin/node \
      /usr/bin/containerd /usr/bin/containerd-shim-runc-v2 /usr/bin/ctr /usr/bin/docker /usr/bin/docker-init \
      /usr/bin/docker-proxy /usr/bin/dockerd /usr/bin/runc /usr/local/lib/docker
# The runner's own node24 (24.22.1, high CVEs fixed in 24.22.3) is deleted above and replaced by the digest-pinned 24.22.3 binary, the one the tool cache gets below.
COPY --from=node /usr/local/bin/node /home/runner/externals/node24/bin/node
ENV RUNNER_TOOL_CACHE=/opt/hostedtoolcache
# The runner owns the tool cache (setup-node downloads versions not baked in here, which fails with EACCES if it is root-owned): the
# files are copied in as its own, and the RUN below sets only the directories', so no layer rewrites the Node tree a second time.
COPY --from=node --chown=runner:runner /usr/local/bin/node /opt/hostedtoolcache/node/24.22.3/x64/bin/node
COPY --from=node --chown=runner:runner /usr/local/lib/node_modules /opt/hostedtoolcache/node/24.22.3/x64/lib/node_modules
COPY --from=node --chown=runner:runner /usr/local/include/node /opt/hostedtoolcache/node/24.22.3/x64/include/node
# grype for the image-scan check (scans directories and base images without building: no Docker here): the security module's pin (modules/security/scanner/Dockerfile), a static binary.
COPY --from=anchore/grype:v0.122.1@sha256:661583704a253c0448ed63998b5ea2cd9d5a76ee71eedc4aed439b8ce3e93a1c /grype /usr/local/bin/grype
RUN cd /opt/hostedtoolcache/node/24.22.3/x64/bin \
 && ln -s ../lib/node_modules/npm/bin/npm-cli.js npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js npx \
 && touch /opt/hostedtoolcache/node/24.22.3/x64.complete \
 && chown -h runner:runner npm npx /opt/hostedtoolcache /opt/hostedtoolcache/node /opt/hostedtoolcache/node/24.22.3 \
      /opt/hostedtoolcache/node/24.22.3/x64 /opt/hostedtoolcache/node/24.22.3/x64.complete /opt/hostedtoolcache/node/24.22.3/x64/bin \
      /opt/hostedtoolcache/node/24.22.3/x64/lib /opt/hostedtoolcache/node/24.22.3/x64/include
# The job-started hook (job-started.sh, .ts) refuses untrusted jobs (fork PRs, other repos) before any step runs. Root-owned and read-only, outside every checkout; /opt/aidenhq/allowed is written once by the entrypoint (module.yaml), which then makes it read-only.
COPY --chown=root:root --chmod=0555 job-started.sh /opt/aidenhq/job-started.sh
COPY --chown=root:root --chmod=0444 job-started.ts /opt/aidenhq/job-started.ts
RUN install -o runner -g runner -m 0644 /dev/null /opt/aidenhq/allowed
ENV ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/aidenhq/job-started.sh
USER runner
