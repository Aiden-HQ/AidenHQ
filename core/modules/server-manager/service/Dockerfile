# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The server-manager SSH service: Node runs its TypeScript directly and it has no npm dependency. The release builds this image from
# core/modules/server-manager/service and pins its digest in the module's manifest.
ARG BASE=aidenhq/service-base
FROM ${BASE}
# openssh-client and ssh-keygen are the transport: ssh to the machines, ssh-keygen to read a pinned host key's fingerprint.
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
USER 1000:1000
EXPOSE 8103
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8103/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
