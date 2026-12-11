# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b

# The release builds this image from core/modules/voice/whisper (release-core.yml `voice-whisper`) into the public ghcr.io/aiden-hq/voice-whisper
# (the retired legacy tree keeps its own copy for legacy releases only).
# Upstream v1.10.0 rebuilt on patched bases: python slim on Debian trixie (bookworm's remaining highs have no fix), static ffmpeg and refreshed Python dependencies.
FROM mwader/static-ffmpeg:9.1@sha256:dd09509d8c2152bfa601c8c20e3dd166bde906d37951b9f7e8bbd922267f5ac9 AS ffmpeg

FROM swaggerapi/swagger-ui:v5.36.0@sha256:a6c9dae9b7bf7aa691ad8cf76574d0a9c3c8ce6e0d3946d6bb55acc36f24c4e5 AS swagger-ui

FROM ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af AS uv

FROM python:3.12.16-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

LABEL org.opencontainers.image.source="https://github.com/ahmetoner/whisper-asr-webservice"

ENV DEBIAN_FRONTEND=noninteractive
# The distro's security upgrade, at build time (no per-package pins or floors); SECURITY_REFRESH is the one value a rebuild changes to re-run it.
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any \
 && apt-get upgrade -y --with-new-pkgs \
 && apt-get install -y --no-install-recommends libpq5 libpq-dev \
 && rm -rf /var/lib/apt/lists/*

# uv.lock (pyproject.toml here) is the one dependency source, locked for linux x86_64 and aarch64; uv itself stays out of the image.
ENV UV_PROJECT_ENVIRONMENT=/app/.venv UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
ENV PATH="/app/.venv/bin:${PATH}"
# pyannote-audio 4 sends usage metrics externally by default; audio and its metadata stay on the host.
ENV PYANNOTE_METRICS_ENABLED=false

# No torchcodec: its wheels link the shared FFmpeg 4-7 libraries, this image ships only the static FFmpeg 9 CLI, and it has no aarch64 wheel.
# whisperx hands pyannote an in-memory waveform, so decoding works without it (pyproject.toml drops it).
WORKDIR /app
ADD --checksum=sha256:fe37ff1a8b2dd6fe308b0c8cd17a9b61a04bc6375a0377046d0f4849c07b8128 https://github.com/ahmetoner/whisper-asr-webservice/archive/da8044cdd11a20068abedf56de9d8f5ba9da26f5.tar.gz /tmp/src.tar.gz
# The upstream tree's poetry project is replaced by ours; its whisperx adapter by the fork beside this Dockerfile.
RUN tar -xzf /tmp/src.tar.gz --strip-components=1 -C /app && rm /tmp/src.tar.gz poetry.lock
COPY pyproject.toml uv.lock ./
COPY mbain_whisperx_engine.py app/asr_models/mbain_whisperx_engine.py

COPY --from=ffmpeg /ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /ffprobe /usr/local/bin/ffprobe
COPY --from=swagger-ui /usr/share/nginx/html/swagger-ui.css swagger-ui-assets/swagger-ui.css
COPY --from=swagger-ui /usr/share/nginx/html/swagger-ui-bundle.js swagger-ui-assets/swagger-ui-bundle.js

# uv's download cache stays out of the image (1.1 GB of wheels); the import check below leaves matplotlib's font cache in /root/.cache, as before.
# The check also binds the fork's calls to the installed whisperx 3.8 API (token=, num_speakers order), so a bump that moves it fails the build.
RUN --mount=from=uv,source=/uv,target=/usr/local/bin/uv --mount=type=cache,target=/root/.cache/uv uv sync --locked --no-dev \
 && python -c "import inspect; from whisperx.diarize import DiarizationPipeline as D; p = inspect.signature(D.__init__).parameters; assert 'token' in p and 'use_auth_token' not in p; inspect.signature(D.__call__).bind(None, None, min_speakers=1, max_speakers=2)" \
 && python -c "import app.factory.asr_model_factory, app.asr_models.mbain_whisperx_engine, app.asr_models.faster_whisper_engine"

EXPOSE 9000

ENTRYPOINT ["whisper-asr-webservice"]
