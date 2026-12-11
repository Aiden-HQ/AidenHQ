# A fork of whisper-asr-webservice da8044c's app/asr_models/mbain_whisperx_engine.py (MIT, see LICENCE; the Dockerfile copies it over the upstream file),
# adapted to whisperx 3.8's API (token=, num_speakers order; the Dockerfile's import check binds the signature, so a bump fails the build).
# Diarization is built lazily on a daemon thread, off the request path and the ASGI event loop, so a missing HF_TOKEN model gate only disables
# diarization (a deployment using it must accept the pyannote/speaker-diarization-community-1 gate on its Hugging Face account).
# Locks: transcribe() holds model_lock across alignment so the idle monitor cannot evict the model between ASR and align. Diarization stays
# outside it: diarize_model() takes diarize_lock first, and holding model_lock around it would invert the order against the prewarm and deadlock.
# diarize_model() keeps no reference to self.model across the download and stores into whatever dict is current afterwards, or it would pin
# the ASR models through an idle eviction. load_model() recreates its dict because release_model() sets self.model to None.
import time
from io import StringIO
from threading import Lock, Thread
from typing import BinaryIO, Union

import whisperx
from whisperx.audio import N_SAMPLES
from whisperx.diarize import DiarizationPipeline
from whisperx.utils import ResultWriter, SubtitlesWriter, WriteJSON, WriteSRT, WriteTSV, WriteTXT, WriteVTT

from app.asr_models.asr_model import ASRModel
from app.config import CONFIG


class WhisperXASR(ASRModel):
    def __init__(self):
        super().__init__()
        self.diarize_lock = Lock()
        self.model = {
            'whisperx': None,
            'diarize_model': None,
            'align_model': {}
        }

    def load_model(self):
        if self.model is None:
            self.model = {'whisperx': None, 'diarize_model': None, 'align_model': {}}
        asr_options = {"without_timestamps": False}
        self.model['whisperx'] = whisperx.load_model(
            CONFIG.MODEL_NAME,
            device=CONFIG.DEVICE,
            compute_type=CONFIG.MODEL_QUANTIZATION,
            asr_options=asr_options
        )

        if CONFIG.HF_TOKEN != "":
            Thread(target=self.prewarm_diarize, daemon=True).start()

        Thread(target=self.monitor_idleness, daemon=True).start()

    def prewarm_diarize(self):
        try:
            self.diarize_model()
        except Exception as error:
            print(f"Diarization unavailable, transcription continues without it: {error}")

    def diarize_model(self):
        with self.diarize_lock:
            with self.model_lock:
                if self.model is None:
                    self.load_model()
                if self.model['diarize_model'] is not None:
                    return self.model['diarize_model']
            pipeline = DiarizationPipeline(token=CONFIG.HF_TOKEN, device=CONFIG.DEVICE)
            with self.model_lock:
                if self.model is None:
                    return pipeline
                self.model['diarize_model'] = pipeline
                return pipeline

    def transcribe(
        self,
        audio,
        task: Union[str, None],
        language: Union[str, None],
        initial_prompt: Union[str, None],
        vad_filter: Union[bool, None],
        word_timestamps: Union[bool, None],
        options: Union[dict, None],
        output,
    ):
        self.last_activity_time = time.time()
        with self.model_lock:
            if self.model is None:
                self.load_model()

        options_dict = {"task": task}
        if language:
            options_dict["language"] = language
        if initial_prompt:
            options_dict["initial_prompt"] = initial_prompt
        with self.model_lock:
            result = self.model['whisperx'].transcribe(audio, **options_dict)
            language = result["language"]

        # Load the required model and cache it
        # If we transcribe models in many different languages, this may lead to OOM propblems
        with self.model_lock:
            if self.model is None:
                self.load_model()
            if result["language"] in self.model['align_model']:
                model_x, metadata = self.model['align_model'][result["language"]]
            else:
                self.model['align_model'][result["language"]] = whisperx.load_align_model(
                    language_code=result["language"], device=CONFIG.DEVICE
                )
                model_x, metadata = self.model['align_model'][result["language"]]

            # Align whisper output
            result = whisperx.align(
                result["segments"], model_x, metadata, audio, CONFIG.DEVICE, return_char_alignments=False
            )

        if options.get("diarize", False) and CONFIG.HF_TOKEN != "":
            min_speakers = options.get("min_speakers", None)
            max_speakers = options.get("max_speakers", None)
            # add min/max number of speakers if known
            diarize_segments = self.diarize_model()(audio, min_speakers=min_speakers, max_speakers=max_speakers)
            result = whisperx.assign_word_speakers(diarize_segments, result)
        result["language"] = language

        output_file = StringIO()
        self.write_result(result, output_file, output)
        output_file.seek(0)

        return output_file

    def language_detection(self, audio):
        with self.model_lock:
            if self.model is None:
                self.load_model()
            if audio.shape[0] < N_SAMPLES:
                print("Warning: audio is shorter than 30s, language detection may be inaccurate.")
            results = self.model['whisperx'].model.detect_language(audio)
            language = results[0]
            language_probability = round(float(results[1]), 2)
            print(f"Detected language: {language} ({language_probability}) in first 30s of audio...")
        return language, language_probability


    def write_result(self, result: dict, file: BinaryIO, output: Union[str, None]):
        default_options = {
            "max_line_width": CONFIG.SUBTITLE_MAX_LINE_WIDTH,
            "max_line_count": CONFIG.SUBTITLE_MAX_LINE_COUNT,
            "highlight_words": CONFIG.SUBTITLE_HIGHLIGHT_WORDS
        }

        if output == "srt":
            WriteSRT(SubtitlesWriter).write_result(result, file=file, options=default_options)
        elif output == "vtt":
            WriteVTT(SubtitlesWriter).write_result(result, file=file, options=default_options)
        elif output == "tsv":
            WriteTSV(ResultWriter).write_result(result, file=file, options=default_options)
        elif output == "json":
            WriteJSON(ResultWriter).write_result(result, file=file, options=default_options)
        else:
            WriteTXT(ResultWriter).write_result(result, file=file, options=default_options)
