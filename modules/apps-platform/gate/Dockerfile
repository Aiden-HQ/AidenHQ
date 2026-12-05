# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The gate: no dependencies beyond Node itself.
ARG BASE=aidenhq/service-base

FROM ${BASE}
WORKDIR /app
COPY package.json config-reader.ts gate.ts main.ts proxy.ts signin-pages.ts test-listener.ts ./
USER node
CMD ["node", "main.ts"]
