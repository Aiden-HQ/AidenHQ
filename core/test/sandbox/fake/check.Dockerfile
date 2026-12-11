# The check tests' box: a small base with the computer image's inventory pieces (syft at its pin, aidenhq-sbom). Built from
# the repository root by core/test/sandbox/check.test.ts.
FROM anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a AS syft
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
COPY --from=syft /syft /usr/local/bin/syft
COPY --chmod=755 core/image/bin/aidenhq-sbom /usr/local/bin/aidenhq-sbom
RUN mkdir -m 1777 /workspace /aidenhq-out
WORKDIR /workspace
