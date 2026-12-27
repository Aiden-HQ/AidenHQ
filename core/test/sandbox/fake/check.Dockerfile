# The check tests' box: a small base with the computer image's inventory pieces (syft at its pin, aidenhq-sbom). Built from
# the repository root by core/test/sandbox/check.test.ts.
FROM anchore/syft:v1.58.0@sha256:1be4f32a53fdf0e20751603b88a26853044648089a017cc5cad7f5778a9fda03 AS syft
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
COPY --from=syft /syft /usr/local/bin/syft
COPY --chmod=755 core/image/bin/aidenhq-sbom /usr/local/bin/aidenhq-sbom
RUN mkdir -m 1777 /workspace /aidenhq-out
WORKDIR /workspace
