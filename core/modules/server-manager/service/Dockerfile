# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The server-manager SSH service: Node runs its TypeScript directly and it has no npm dependency. The release builds this image from
# core/modules/server-manager/service (release-core.yml `server-manager-ssh`) on the same runtime as before.
# The runtime legacy's services/service-base gave this image (Debian sid with the glibc and openssl fixes, Node without npm), inlined: the release
# builds this Dockerfile alone, and that base is no image any registry serves.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node
# No npm at run time (a service runs node alone): drop the bundled npm, npx and corepack. Node's npm carries advisories in
# undici, brace-expansion and tar 7.x (fixed only in tar 8, which npm 11 cannot load), and no npm release fixes them.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
# Debian sid, not bookworm: Debian 12 lacks fixes for pam CVE-2025-6020 and zlib CVE-2026-85091, and Debian 13's node image still carries the zlib one. Node and npm come from the node stage; this base has no `node` account, so it is re-created.
# The distro's security upgrade, at build time (no per-package pins or floors); SECURITY_REFRESH is the one value a rebuild changes to re-run it.
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && rm -rf /var/lib/apt/lists
COPY --from=node /usr/local /usr/local
RUN groupadd --gid 1000 node && useradd --uid 1000 --gid node --create-home --shell /bin/bash node
ENV NODE_ENV=production
# openssh-client and ssh-keygen are the transport: ssh to the machines, ssh-keygen to read a pinned host key's fingerprint.
RUN apt-get update --error-on=any && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
USER 1000:1000
EXPOSE 8103
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8103/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
