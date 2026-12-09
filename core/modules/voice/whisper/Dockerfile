# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b

# The release builds this image from core/modules/voice/whisper (release-core.yml `voice-whisper`) into the public ghcr.io/aiden-hq/voice-whisper
# (the retired legacy tree keeps its own copy for legacy releases only).
# Upstream v1.10.0 rebuilt on patched bases: python slim on Debian trixie (bookworm's remaining highs have no fix), static ffmpeg and refreshed Python dependencies.
FROM mwader/static-ffmpeg:9.1@sha256:dd09509d8c2152bfa601c8c20e3dd166bde906d37951b9f7e8bbd922267f5ac9 AS ffmpeg

FROM swaggerapi/swagger-ui:v5.36.0@sha256:a6c9dae9b7bf7aa691ad8cf76574d0a9c3c8ce6e0d3946d6bb55acc36f24c4e5 AS swagger-ui

FROM python:3.12.16-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

LABEL org.opencontainers.image.source="https://github.com/ahmetoner/whisper-asr-webservice"

ENV DEBIAN_FRONTEND=noninteractive
# glibc 2.41-12+deb13u6 fixes CVE-2026-84243 (DSA-6693-1) and includes the u5 fixes for CVE-2026-19499 and CVE-2026-5435,
# which the base still lacks. Naming a package is what upgrades it; libc-bin depends on libc6, so both are named and
# asserted, so a stale mirror fails the build.
RUN apt-get update \
 && apt-get -y upgrade \
 && apt-get install -y --no-install-recommends libpq5 libpq-dev libc6 libc-bin \
 && for p in libc6 libc-bin; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.41-12+deb13u6 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.41-12+deb13u6" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*

ENV POETRY_VENV=/app/.venv
# pip's and poetry's download caches live in build cache mounts, never in the image (1.1 GB of wheels); the import check below leaves matplotlib's font cache in /root/.cache, as before.
RUN --mount=type=cache,target=/root/.cache/pip python3 -m venv "$POETRY_VENV" \
 && "$POETRY_VENV/bin/pip" install pip==26.3 setuptools==84.0.0 \
 && "$POETRY_VENV/bin/pip" install poetry==2.1.3
ENV PATH="${PATH}:${POETRY_VENV}/bin"
# pyannote-audio 4 sends usage metrics externally by default; audio and its metadata stay on the host.
ENV PYANNOTE_METRICS_ENABLED=false

# No torchcodec: its wheels link the shared FFmpeg 4-7 libraries, this image ships only the static FFmpeg 9 CLI, and it has no aarch64 wheel.
# whisperx hands pyannote an in-memory waveform, so decoding works without it.
WORKDIR /app
ADD --checksum=sha256:fe37ff1a8b2dd6fe308b0c8cd17a9b61a04bc6375a0377046d0f4849c07b8128 https://github.com/ahmetoner/whisper-asr-webservice/archive/da8044cdd11a20068abedf56de9d8f5ba9da26f5.tar.gz /tmp/src.tar.gz
RUN tar -xzf /tmp/src.tar.gz --strip-components=1 -C /app && rm /tmp/src.tar.gz

COPY --from=ffmpeg /ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /ffprobe /usr/local/bin/ffprobe
COPY --from=swagger-ui /usr/share/nginx/html/swagger-ui.css swagger-ui-assets/swagger-ui.css
COPY --from=swagger-ui /usr/share/nginx/html/swagger-ui-bundle.js swagger-ui-assets/swagger-ui-bundle.js

# The whisperx/pyannote set goes in with --no-deps, so `pip check` proves no transitive dependency is missing. Tolerated lines:
# torchcodec (omitted on purpose), whisperx 3.8.6's bounds on the vulnerable torch 2.8 line (no release declares 2.10) and poetry's own
# dev extras. Anything else, or a pip check that cannot run (exit 2+), fails the build. Upstream's dev group (pytest, ruff, black,
# mkdocs-material) is not installed: the service never runs it.
RUN --mount=type=cache,target=/root/.cache/pip --mount=type=cache,target=/root/.cache/pypoetry poetry config virtualenvs.in-project true \
 && poetry install --extras cpu --without dev \
 && "$POETRY_VENV/bin/pip" install pillow==13.0.0 certifi==2026.10.23 nltk==3.10.4 \
 && "$POETRY_VENV/bin/pip" install --no-deps av==19.0.2 \
 && "$POETRY_VENV/bin/pip" install --no-deps -U --index-url=https://download.pytorch.org/whl/cpu "torch==2.10.0" "torchaudio==2.10.0" "torchvision==0.25.0" \
 && "$POETRY_VENV/bin/pip" install --no-deps -U "whisperx==3.8.6" "pyannote-audio==4.0.7" "pyannote-core==6.1.0" "pyannote-database==6.1.1" "pyannote-metrics==4.2.0" "pyannote-pipeline==4.1.0" "pyannoteai-sdk==0.4.0" "optuna==5.0.0" "grpcio==1.85.1" "googleapis-common-protos==1.76.0" "opentelemetry-api==1.45.2" "opentelemetry-sdk==1.45.2" "opentelemetry-semantic-conventions==0.66b2" "opentelemetry-proto==1.45.2" "opentelemetry-exporter-otlp==1.45.2" "opentelemetry-exporter-otlp-common==0.66b2" "opentelemetry-exporter-otlp-proto-common==1.45.2" "opentelemetry-exporter-otlp-proto-http==1.45.2" "opentelemetry-exporter-otlp-proto-grpc==1.45.2" "opentelemetry-exporter-http-transport==0.66b2" \
 && "$POETRY_VENV/bin/pip" install --no-deps -U "aiohttp==3.14.5" "urllib3==2.8.0" "lightning==2.6.6" "pytorch-lightning==2.6.6" "yarl==1.25.1" "dulwich==1.2.21" "poetry==2.5.1" "poetry-core==2.5.0" "virtualenv==21.15.5" "filelock==4.2.9" "python-discovery==1.9.4" "pbs-installer==2026.10.25" "distlib==0.4.4" \
 && { "$POETRY_VENV/bin/pip" check > /tmp/pip-check.txt 2>&1 || [ $? -le 1 ]; } \
 && ! grep -vE '^(poetry [0-9.]+ requires |No broken requirements found\.$|(pyannote-audio|whisperx) [0-9.]+ requires torchcodec, which is not installed\.$)' /tmp/pip-check.txt | grep -vE '^whisperx [0-9.]+ has requirement (huggingface-hub<1\.0\.0|torch~=2\.8\.0|torchaudio~=2\.8\.0|torchvision~=0\.23\.0), but you have ' | grep -q . \
 && "$POETRY_VENV/bin/python" -c "import app.factory.asr_model_factory, app.asr_models.mbain_whisperx_engine, app.asr_models.faster_whisper_engine"

# Patches the vendored whisperx adapter to whisperx 3.8's API (token=, num_speakers order; the signature is bound at build, so a bump fails it).
# Diarization is built lazily on a daemon thread, off the request path and the ASGI event loop, so a missing HF_TOKEN model gate only disables
# diarization (a deployment using it must accept the pyannote/speaker-diarization-community-1 gate on its Hugging Face account).
# Locks: transcribe() holds model_lock across alignment so the idle monitor cannot evict the model between ASR and align. Diarization stays
# outside it: diarize_model() takes diarize_lock first, and holding model_lock around it would invert the order against the prewarm and deadlock.
# diarize_model() keeps no reference to self.model across the download and stores into whatever dict is current afterwards, or it would pin
# the ASR models through an idle eviction. load_model() recreates its dict because release_model() sets self.model to None.
RUN sed -z -i \
      -e 's/from threading import Thread/from threading import Lock, Thread/' \
      -e 's|    def __init__(self):\n        super().__init__()\n|    def __init__(self):\n        super().__init__()\n        self.diarize_lock = Lock()\n|' \
      -e 's/use_auth_token=CONFIG\.HF_TOKEN/token=CONFIG.HF_TOKEN/' \
      -e 's/(audio, min_speakers, max_speakers)/(audio, min_speakers=min_speakers, max_speakers=max_speakers)/' \
      -e 's|    def load_model(self):\n        asr_options|    def load_model(self):\n        if self.model is None:\n            self.model = {\x27whisperx\x27: None, \x27diarize_model\x27: None, \x27align_model\x27: {}}\n        asr_options|' \
      -e 's|        if CONFIG\.HF_TOKEN != "":\n            self\.model\[.diarize_model.\] = DiarizationPipeline(\n                token=CONFIG\.HF_TOKEN,\n                device=CONFIG\.DEVICE\n            )|        if CONFIG.HF_TOKEN != "":\n            Thread(target=self.prewarm_diarize, daemon=True).start()|' \
      -e 's|        Thread(target=self\.monitor_idleness, daemon=True)\.start()\n\n    def transcribe(|        Thread(target=self.monitor_idleness, daemon=True).start()\n\n    def prewarm_diarize(self):\n        try:\n            self.diarize_model()\n        except Exception as error:\n            print(f"Diarization unavailable, transcription continues without it: {error}")\n\n    def diarize_model(self):\n        with self.diarize_lock:\n            with self.model_lock:\n                if self.model is None:\n                    self.load_model()\n                if self.model[\x27diarize_model\x27] is not None:\n                    return self.model[\x27diarize_model\x27]\n            pipeline = DiarizationPipeline(token=CONFIG.HF_TOKEN, device=CONFIG.DEVICE)\n            with self.model_lock:\n                if self.model is None:\n                    return pipeline\n                self.model[\x27diarize_model\x27] = pipeline\n                return pipeline\n\n    def transcribe(|' \
      -e 's|        if result\["language"\] in self\.model\[.align_model.\]:\n            model_x, metadata = self\.model\[.align_model.\]\[result\["language"\]\]\n        else:\n            self\.model\[.align_model.\]\[result\["language"\]\] = whisperx\.load_align_model(\n                language_code=result\["language"\], device=CONFIG\.DEVICE\n            )\n            model_x, metadata = self\.model\[.align_model.\]\[result\["language"\]\]\n\n        # Align whisper output\n        result = whisperx\.align(\n            result\["segments"\], model_x, metadata, audio, CONFIG\.DEVICE, return_char_alignments=False\n        )|        with self.model_lock:\n            if self.model is None:\n                self.load_model()\n            if result["language"] in self.model[\x27align_model\x27]:\n                model_x, metadata = self.model[\x27align_model\x27][result["language"]]\n            else:\n                self.model[\x27align_model\x27][result["language"]] = whisperx.load_align_model(\n                    language_code=result["language"], device=CONFIG.DEVICE\n                )\n                model_x, metadata = self.model[\x27align_model\x27][result["language"]]\n\n            # Align whisper output\n            result = whisperx.align(\n                result["segments"], model_x, metadata, audio, CONFIG.DEVICE, return_char_alignments=False\n            )|' \
      app/asr_models/mbain_whisperx_engine.py \
 && sed -i -e "s/self\.model\['diarize_model'\](audio, min_speakers=min_speakers, max_speakers=max_speakers)/self.diarize_model()(audio, min_speakers=min_speakers, max_speakers=max_speakers)/" app/asr_models/mbain_whisperx_engine.py \
 && ! grep -q 'use_auth_token' app/asr_models/mbain_whisperx_engine.py \
 && "$POETRY_VENV/bin/python" -c "import inspect; from whisperx.diarize import DiarizationPipeline as D; p = inspect.signature(D.__init__).parameters; assert 'token' in p and 'use_auth_token' not in p; inspect.signature(D.__call__).bind(None, None, min_speakers=1, max_speakers=2)" \
 && "$POETRY_VENV/bin/python" -c "import ast; t = ast.parse(open('app/asr_models/mbain_whisperx_engine.py').read()); f = {n.name: n for n in ast.walk(t) if isinstance(n, ast.FunctionDef)}; u = lambda name: any(isinstance(x, ast.Name) and x.id == name for x in ast.walk(f['load_model'])); assert not u('DiarizationPipeline'), 'diarization model must not load at startup'; assert 'prewarm_diarize' in f and 'diarize_model' in f, 'deferred diarization helpers missing'; assert any(isinstance(x, ast.Assign) and any(isinstance(y, ast.Attribute) and y.attr == 'model' for y in x.targets) and isinstance(x.value, ast.Dict) for x in ast.walk(f['load_model'])), 'load_model must recreate the model dict after idle eviction'; assert any(isinstance(x, ast.Call) and isinstance(x.func, ast.Attribute) and x.func.attr == 'diarize_model' for x in ast.walk(f['transcribe'])), 'transcribe must go through diarize_model()'; wi = lambda n: [i.context_expr for i in n.items]; hl = lambda n, a: any(isinstance(x, ast.Attribute) and x.attr == a for c in wi(n) for x in ast.walk(c)); assert any(isinstance(n, ast.With) and hl(n, 'diarize_lock') and any(isinstance(x, ast.Call) and isinstance(x.func, ast.Name) and x.func.id == 'DiarizationPipeline' for x in ast.walk(n)) for n in ast.walk(f['diarize_model'])), 'the diarization download must be serialised by its own lock'; assert not any(isinstance(n, ast.With) and hl(n, 'model_lock') and any(isinstance(x, ast.Call) and isinstance(x.func, ast.Name) and x.func.id == 'DiarizationPipeline' for x in ast.walk(n)) for n in ast.walk(f['diarize_model'])), 'the diarization download must not hold the ASR model lock'; assert not any(isinstance(x, ast.Assign) and isinstance(x.value, ast.Attribute) and x.value.attr == 'model' for x in ast.walk(f['diarize_model'])), 'diarize_model must not keep a reference to the model dict across the download'; assert any(isinstance(n, ast.With) and any(isinstance(x, ast.Attribute) and x.attr == 'model_lock' for i in n.items for x in ast.walk(i.context_expr)) and any(isinstance(x, ast.Attribute) and x.attr == 'align' for x in ast.walk(n)) for n in ast.walk(f['transcribe'])), 'transcribe must hold the model lock across alignment'"

EXPOSE 9000

ENTRYPOINT ["whisper-asr-webservice"]
