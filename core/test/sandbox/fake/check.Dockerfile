# The check tests' box: a small base with the computer image's inventory pieces (syft at its pin, aidenhq-sbom). Built from
# the repository root by core/test/sandbox/check.test.ts.
FROM anchore/syft:v1.58.0@sha256:1be4f32a53fdf0e20751603b88a26853044648089a017cc5cad7f5778a9fda03 AS syft
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
COPY --from=syft /syft /usr/local/bin/syft
COPY --chmod=755 core/image/bin/aidenhq-sbom /usr/local/bin/aidenhq-sbom
RUN mkdir -m 1777 /workspace /aidenhq-out
WORKDIR /workspace
