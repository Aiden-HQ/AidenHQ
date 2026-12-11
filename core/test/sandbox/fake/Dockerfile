# The scriptable fake box the launcher tests run. It keeps the base images the repo already pins (node:24.22.3 and bun 1.4.5).
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
# The launcher runs a box as its own uid, so the workspace is writable by any; /data is the fake app's volume, which a new
# volume copies with its mode.
RUN mkdir -m 1777 /workspace /aidenhq-out /data /aidenhq-cache
COPY box.ts app.ts claude.ts /
# The claude box's stand-in `claude` (claude.ts).
RUN printf '#!/bin/sh\nexec bun /claude.ts "$@"\n' > /usr/local/bin/claude && chmod 755 /usr/local/bin/claude
WORKDIR /workspace
CMD ["bun", "/box.ts"]
