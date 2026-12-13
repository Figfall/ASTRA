"""Offline OpenMOSS narration subprocess. Standard output carries only JSON replies."""

import argparse
import base64
from collections import deque
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
from queue import Queue
import re
import sys
from threading import Event, Lock, Thread
from time import perf_counter
import wave


VOICES = frozenset({"Junhao"})
SAMPLING_SEED = 1234
SHORT_QUESTION_SEED = 1235
MAX_REQUEST_BYTES = 64 * 1024
MAX_TEXT_CHARACTERS = 5000
MAX_CHUNK_CHARACTERS = 90
MAX_CHUNK_TOKENS = 128
MAX_REQUEST_TOKENS = 480
MAX_AUDIO_FRAMES = 300
MAX_AUDIO_SECONDS = 90
MAX_METADATA_BYTES = 2 * 1024 * 1024
TTS_DIRECTORY = "MOSS-TTS-Nano-100M-ONNX"
CODEC_DIRECTORY = "MOSS-Audio-Tokenizer-Nano-ONNX"
MANIFEST_NAME = "browser_poc_manifest.json"
ID = re.compile(r"[A-Za-z0-9_-]{1,80}\Z")
SENTENCE_BREAK = re.compile(r"(?:[。！？!?]|\.(?=[\s”’\"'）)】》」』]|$))[”’\"'）)】》」』]*")
CLAUSE_BREAK = re.compile(r"(?:[，、：；;]|(?<!\d)[,:]|[,:](?!\d))[”’\"'）)】》」』]*")
WHITESPACE = re.compile(r"\s+")
UNBROKEN_WORD = re.compile(r"[-+]?\d+(?:[.,:．，：]\d+)+|[A-Za-z0-9_'-]+")
BALANCED_MARKS = dict(zip('（(［[【《“‘「『"', '）)］]】》”’」』"'))


class RequestError(Exception):
    pass


class UnfinishedUtterance(RuntimeError):
    pass


class CancelledUtterance(Exception):
    pass


def absolute_directory(value):
    given = Path(value)
    if not given.is_absolute():
        raise ValueError("Runtime paths must be absolute")
    resolved = given.resolve(strict=True)
    if not resolved.is_dir():
        raise ValueError("The runtime path is not a directory")
    return resolved


def asset(path, root, *, directory=False):
    resolved = path.resolve(strict=True)
    if not resolved.is_relative_to(root):
        raise ValueError("A bundled asset resolves outside its runtime directory")
    if directory and not resolved.is_dir():
        raise ValueError("Expected a bundled asset directory")
    if not directory and (not resolved.is_file() or not resolved.stat().st_size):
        raise ValueError("Expected a nonempty bundled asset file")
    return resolved


def read_metadata(path):
    with path.open("rb") as source:
        contents = source.read(MAX_METADATA_BYTES + 1)
    if len(contents) > MAX_METADATA_BYTES:
        raise ValueError("Bundled model metadata exceeds its size limit")
    return json.loads(contents)


def runtime_assets(root, onnx_packages):
    engine = asset(root / "ort_cpu_runtime.py", root)
    packages = asset(root / "packages", root, directory=True)
    asset(packages / "sentencepiece/__init__.py", packages)
    asset(onnx_packages / "onnxruntime/__init__.py", onnx_packages)
    python_root = Path(sys.executable).resolve(strict=True).parent
    asset(python_root / "Lib/site-packages/numpy/__init__.py", python_root)

    models = asset(root / "models", root, directory=True)
    tts = asset(models / TTS_DIRECTORY, models, directory=True)
    codec = asset(models / CODEC_DIRECTORY, models, directory=True)
    # The upstream loader checks a flat manifest first. Accept only the pinned layout.
    if (models / MANIFEST_NAME).exists():
        raise ValueError("Unexpected manifest at the model root")
    manifest = read_metadata(asset(tts / MANIFEST_NAME, tts))
    files = manifest["model_files"]
    tokenizer = asset(tts / files["tokenizer_model"], tts)
    for directory, key in ((tts, "tts_meta"), (codec, "codec_meta")):
        metadata = read_metadata(asset(tts / files[key], directory))
        for file in metadata["files"].values():
            asset(directory / file, directory)
        for file in directory.glob("*.data"):
            asset(file, directory)
    return engine, packages, models, tokenizer


def semantic_boundary(text, limit, fits):
    bracket_stack = []
    outside = set()
    for index, character in enumerate(text[:limit], start=1):
        if bracket_stack and character == bracket_stack[-1]:
            bracket_stack.pop()
        elif character in BALANCED_MARKS:
            bracket_stack.append(BALANCED_MARKS[character])
        if not bracket_stack:
            outside.add(index)
    # Keep complete sentences even when the first one uses only a small part of
    # the model window. A lonely short question can stay with the following prose.
    sentence_minimum = min(limit, 12)
    for pattern, minimum in ((SENTENCE_BREAK, sentence_minimum),
                             (CLAUSE_BREAK, limit // 2), (WHITESPACE, limit // 2)):
        boundaries = [match.end() for match in pattern.finditer(text, 0, limit + 1)
                      if match.end() >= minimum and match.end() in outside]
        for end in reversed(boundaries):
            if fits(end):
                return end
    return limit


def speech_chunks(text, encode=None, limit=MAX_CHUNK_CHARACTERS):
    while text:
        def fits(end):
            return encode is None or len(encode(text[:end])) <= MAX_CHUNK_TOKENS

        end = min(limit, len(text))
        while end and not fits(end):
            end -= 1
        if end < len(text):
            words = [match for match in UNBROKEN_WORD.finditer(text) if match.start() < end]
            inside_word = next((match for match in words
                                if match.start() < end < match.end()), None)
            if inside_word:
                end = inside_word.start()
            if end:
                end = semantic_boundary(text, end, lambda offset:
                    not any(match.start() < offset < match.end() for match in words) and fits(offset))
        if not end or not fits(end):
            raise RequestError("text-too-long")
        yield text[:end]
        text = text[end:]


SHORT_MANDARIN_QUESTION = re.compile(r"([\u3400-\u9fff]{2,14})[?？]\Z")


def generate_clip_frames(runtime, rows, make_rng, text, check_cancelled=None):
    def generate():
        if check_cancelled is None:
            return runtime.generate_audio_frames(rows)
        check_cancelled()
        return runtime.generate_audio_frames(rows, on_frame=lambda *_: check_cancelled())

    question = SHORT_MANDARIN_QUESTION.fullmatch(re.sub(r"[\s,，]+", "", text))
    if question:
        # Some standalone questions never emit an end token under the usual seed.
        # Preserve normal phrasing and retry with the same voice if the model stalls.
        settings = runtime.manifest["generation_defaults"]
        original_limit = settings["max_new_frames"]
        limit = min(12 + 6 * len(question[1]), original_limit)
        try:
            settings["max_new_frames"] = limit
            for seed in (SAMPLING_SEED, SHORT_QUESTION_SEED):
                runtime.rng = make_rng(seed)
                frames = generate()
                if 0 < len(frames) < limit:
                    return frames
        finally:
            settings["max_new_frames"] = original_limit

    last_error = None
    for seed in (SAMPLING_SEED, SHORT_QUESTION_SEED):
        try:
            runtime.rng = make_rng(seed)
            frames = generate()
            if 0 < len(frames) < MAX_AUDIO_FRAMES:
                return frames
        except Exception as error:
            last_error = error
    if last_error is not None:
        raise last_error
    raise UnfinishedUtterance("The model did not finish the utterance within its frame budget")


def request_id(value):
    if isinstance(value, str) and ID.fullmatch(value):
        return value
    return None


def parse_request(message):
    if not isinstance(message, dict) or not request_id(message.get("id")):
        raise RequestError("invalid-request")
    operation = message.get("op")
    if operation not in ("warmup", "synthesize"):
        raise RequestError("invalid-operation")
    voice = message.get("voice")
    if not isinstance(voice, str) or voice not in VOICES:
        raise RequestError("invalid-voice")
    text = message.get("text")
    if operation == "synthesize":
        if not isinstance(text, str):
            raise RequestError("invalid-text")
        if len(text) > MAX_TEXT_CHARACTERS:
            raise RequestError("text-too-long")
        if "\x00" in text or any(0xD800 <= ord(character) <= 0xDFFF for character in text):
            raise RequestError("invalid-text")
        text = text.strip()
        if not any(character.isalnum() for character in text):
            raise RequestError("invalid-text")
    return operation, voice, text


def quiet_runs(mask, np):
    transitions = np.flatnonzero(np.diff(np.r_[False, mask, False]))
    return zip(transitions[::2].tolist(), transitions[1::2].tolist())


def preserves_weak_voicing(pcm, index, block, sample_rate, np):
    # Correlation on differences ignores a slowly varying noise floor. Check both
    # channels so that a quiet but periodic voice cannot be mistaken for padding.
    step = max(1, sample_rate // 12000)
    signal = np.diff(pcm[max(0, index - 1) * block:(index + 3) * block:step].astype(np.float64), axis=0)
    length = len(signal)
    lags = np.arange(sample_rate // (step * 420), min(length // 2, sample_rate // (step * 70)))
    if not len(lags):
        return False
    for channel in signal.T:
        energy = np.r_[0, np.cumsum(channel ** 2)]
        normalization = np.sqrt(energy[length - lags] * (energy[length] - energy[lags]))
        correlation = np.correlate(channel, channel, mode="full")[length - 1 + lags]
        if np.any(correlation > .62 * np.maximum(normalization, 1)):
            return True
    return False


def long_bed_spans(peaks, power, removable, np):
    # The soft mask describes a whole quiet bed. Its higher limits never authorize
    # removing samples. Small holes are included in the span but kept in the PCM.
    bed = (peaks < 160) & (power < 64 ** 2)
    for start, end in quiet_runs(~bed, np):
        if end - start <= 2 and start >= 6 and end + 6 <= len(bed) and bed[start - 6:start].all() and bed[end:end + 6].all():
            bed[start:end] = True

    spans = [(start, end, 46) for start, end in quiet_runs(bed, np)
             if start > 0 and end < len(bed) and end - start >= 90]
    # A quieter stretch can contain a short breath or pulse train. Look for two
    # sustained quiet sections around such a bridge without increasing the cut threshold.
    sparse_bed = (peaks < 512) & (power < 170 ** 2)
    for start, end in quiet_runs(sparse_bed, np):
        duration = end - start
        if start == 0 or end == len(bed) or duration < 120 or any(start < right and end > left for left, right, _ in spans):
            continue
        stretches = [(left, right) for left, right in quiet_runs(bed[start:end], np) if right - left >= 35]
        gaps = [right_start - left_end for (_, left_end), (right_start, _) in zip(stretches, stretches[1:])]
        if not gaps or any(not 8 <= gap <= 30 for gap in gaps):
            continue
        if sum(right - left for left, right in stretches) < .70 * duration or removable[start:end].sum() < .6 * duration:
            continue
        spans.append((start, end, 54))
    return spans


def strict_cuts(quiet, frame_count, block, np):
    cuts = []
    for start_block, end_block in quiet_runs(quiet, np):
        start = start_block * block
        end = min(end_block * block, frame_count)
        if start == 0:
            cut = (0, end - 3 * block)
        elif end == frame_count:
            cut = (start + 17 * block, end)
        elif end - start >= 55 * block:
            cut = (start + 16 * block, end - 17 * block)
        else:
            continue
        if cut[0] < cut[1]:
            cuts.append(cut)
    return cuts


def weak_voice_guard(pcm, peaks, removable, strict, spans, block, sample_rate, np):
    candidates = np.zeros(len(peaks), dtype=bool)
    for start, end in strict:
        # Include the splice fade on either side of what would be deleted.
        candidates[max(0, start // block - 2):(end + block - 1) // block + 2] = True
    for start, end, _ in spans:
        candidates[start:end] = True
    protected = np.zeros_like(candidates)
    for index in np.flatnonzero(candidates & removable & (peaks >= 12)):
        if preserves_weak_voicing(pcm, index, block, sample_rate, np):
            protected[max(0, index - 2):index + 3] = True
    return protected


def long_bed_cuts(spans, removable, block, np):
    for start, end, retained in spans:
        eligible = removable[start:end].copy()
        eligible[:5] = eligible[-5:] = False

        # Keep a quiet block on both sides of every cut, even beside a protected
        # spike. Prefer fewer longer cuts and keep the cadence of each quiet bed.
        remaining = end - start - retained
        cuts = []
        candidates = sorted(quiet_runs(eligible, np), key=lambda run: run[1] - run[0], reverse=True)
        for left, right in candidates:
            amount = min(remaining, right - left - 2)
            if amount < 2:
                break
            middle = start + left + (right - left - amount) // 2
            cuts.append((middle * block, (middle + amount) * block))
            remaining -= amount
        yield start, end, cuts


def condition_pcm(pcm, sample_rate, np):
    """Keep voiced samples fixed and shorten only verified stereo-quiet padding."""
    block = sample_rate // 100
    levels = []
    for offset in range(0, len(pcm), block):
        samples = pcm[offset:offset + block]
        peak = max(-int(samples.min()), int(samples.max()))
        levels.append((peak, np.mean(np.square(samples, dtype=np.int32), axis=0).max()))
    if not levels:
        return pcm
    peaks, power = np.asarray(levels).T
    quiet = (peaks < 96) & (power < 24 ** 2)
    if quiet.all():
        return pcm

    removable = (peaks < 96) & (power < 36 ** 2)
    spans = long_bed_spans(peaks, power, removable, np)
    cuts = strict_cuts(quiet, len(pcm), block, np)
    protected = weak_voice_guard(pcm, peaks, removable, cuts, spans, block, sample_rate, np)
    if protected.any():
        cuts = strict_cuts(quiet & ~protected, len(pcm), block, np)
    for start, end, planned in long_bed_cuts(spans, removable & ~protected, block, np):
        old = [cut for cut in cuts if start * block <= cut[0] and cut[1] <= end * block]
        if sum(stop - begin for begin, stop in planned) > sum(stop - begin for begin, stop in old):
            cuts = [cut for cut in cuts if cut not in old] + planned
    if not cuts:
        return pcm

    parts = []
    joins = []
    original_offset = 0
    written = 0
    for start, end in sorted(cuts):
        parts.append(pcm[original_offset:start])
        written += start - original_offset
        joins.append(written)
        original_offset = end
    parts.append(pcm[original_offset:])
    result = np.concatenate(parts)
    # Fade only the quiet samples beside each cut, keeping both channels aligned.
    fade = sample_rate * 3 // 1000
    gain = (np.arange(fade) / fade)[:, None]
    for at in joins:
        if at:
            result[at - fade:at] = np.rint(result[at - fade:at] * gain[::-1])
        if at < len(result):
            result[at:at + fade] = np.rint(result[at:at + fade] * gain)
    return result


class DeferredSession:
    def __init__(self, open_graph, path):
        self.open_graph = open_graph
        self.path = path
        self.session = None

    def load(self):
        if self.session is None:
            self.session = self.open_graph(self.path)
        return self.session

    def __getattr__(self, name):
        return getattr(self.load(), name)


def narration_threads(cpu_count):
    # Leave headroom for two narrator workers alongside page recognition on large hosts.
    available = cpu_count or 1
    return 6 if available >= 24 else min(4, available)

def performance_core_mask(cpu_sets, allowed_mask):
    if any(group != 0 for group, *_ in cpu_sets):
        return 0
    eligible = sorted((logical, core, efficiency) for _, logical, core, efficiency, flags in cpu_sets
                      if (1 << logical) & allowed_mask and (flags & 0x06) != 0x02)
    classes = {efficiency for _, _, efficiency in eligible}
    if len(classes) < 2:
        return 0
    fastest = max(classes)
    cores = {}
    for logical, core, efficiency in eligible:
        if efficiency == fastest:
            cores.setdefault(core, 1 << logical)
    return sum(cores.values()) if len(cores) >= 8 else 0


def prefer_performance_cores():
    if sys.platform != "win32" or (os.cpu_count() or 0) < 28:
        return
    import ctypes as c
    import struct
    from ctypes import wintypes as w

    try:
        kernel = c.WinDLL("kernel32", use_last_error=True)
        kernel.GetCurrentProcess.restype = w.HANDLE
        process = kernel.GetCurrentProcess()
        kernel.GetProcessAffinityMask.argtypes = [w.HANDLE, c.POINTER(c.c_size_t), c.POINTER(c.c_size_t)]
        allowed, system = c.c_size_t(), c.c_size_t()
        if not kernel.GetProcessAffinityMask(process, c.byref(allowed), c.byref(system)):
            return
        query = kernel.GetSystemCpuSetInformation
        query.argtypes = [c.c_void_p, w.DWORD, c.POINTER(w.DWORD), w.HANDLE, w.DWORD]
        size = w.DWORD()
        query(None, 0, c.byref(size), process, 0)
        if not 8 <= size.value <= 65536:
            return
        buffer = c.create_string_buffer(size.value)
        if not query(buffer, len(buffer), c.byref(size), process, 0):
            return
        data = buffer.raw[:size.value]
        entries = []
        offset = 0
        while offset < len(data):
            length, kind = struct.unpack_from("<II", data, offset)
            if length < 8 or offset + length > len(data):
                return
            if kind == 0 and length >= 20:
                group, logical, core, _, _, efficiency, flags = struct.unpack_from("<HBBBBBB", data, offset + 12)
                entries.append((group, logical, core, efficiency, flags))
            offset += length
        mask = performance_core_mask(entries, allowed.value)
        if mask:
            kernel.SetProcessAffinityMask.argtypes = [w.HANDLE, c.c_size_t]
            kernel.SetProcessAffinityMask(process, mask)
    except (AttributeError, OSError, struct.error):
        pass


def supports_packed_local_frame(ort, cpu_count):
    return (
        sys.platform == "win32" and cpu_count == 28
        and os.getenv("PROCESSOR_ARCHITECTURE") == "AMD64"
        and os.getenv("PROCESSOR_IDENTIFIER") == "Intel64 Family 6 Model 183 Stepping 1, GenuineIntel"
        and ort.__version__ == "1.32.0"
        and ort.get_build_info() ==
        "ORT Build Info: git-branch=HEAD, git-commit-id=fab30a4, fp8-kv-cache=1, build type=Release"
    )


class OrtWithSharedThreads:
    def __init__(self, ort, parallel_prepack, use_packed_frame=False):
        self.ort = ort
        self.parallel_prepack = parallel_prepack
        self.use_packed_frame = use_packed_frame

    def SessionOptions(self):
        options = self.ort.SessionOptions()
        options.use_per_session_threads = False
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        options.add_session_config_entry("session.inter_op.allow_spinning", "0")
        if self.parallel_prepack:
            options.add_session_config_entry("session.prepack.enable_parallel", "1")
        return options

    def InferenceSession(self, filename, *, sess_options, providers):
        model = Path(filename)
        if self.use_packed_frame and model.name == "moss_tts_local_fixed_sampled_frame.onnx":
            packed = model.with_name("moss_tts_local_fixed_sampled_frame_packed.onnx")
            weights = model.with_name("moss_tts_local_shared.data")
            try:
                # Stage authenticates both files and the original weight prefix. Keep
                # the original graph available in case the packed graph cannot load.
                if (packed.resolve(strict=True) == packed and packed.stat().st_size == 242418
                        and weights.resolve(strict=True) == weights and weights.stat().st_size == 358653952):
                    options = self.SessionOptions()
                    options.graph_optimization_level = self.ort.GraphOptimizationLevel.ORT_DISABLE_ALL
                    return self.ort.InferenceSession(str(packed), sess_options=options, providers=providers)
            except Exception:
                pass
        return self.ort.InferenceSession(filename, sess_options=sess_options, providers=providers)

    def __getattr__(self, name):
        return getattr(self.ort, name)


def configure_narration_threads(runtime_module, cpu_count, parallel_prepack=False):
    threads = narration_threads(cpu_count)
    if (cpu_count or 0) < 28:
        return threads
    ort = runtime_module.ort
    configure_pool = getattr(ort, "set_global_thread_pool_sizes", None)
    if not callable(configure_pool) or not hasattr(ort.SessionOptions(), "use_per_session_threads"):
        return threads
    # This subprocess serves just one voice. Share CPU threads among its four
    # graphs instead of maintaining four pools that idle while another graph runs.
    try:
        configure_pool(8, 1)
    except (RuntimeError, ValueError):
        return threads
    use_packed_frame = parallel_prepack and supports_packed_local_frame(ort, cpu_count)
    runtime_module.ort = OrtWithSharedThreads(ort, parallel_prepack, use_packed_frame)
    return 8


def prepare_narration_runtime(runtime_type, models, thread_count):
    class NarrationRuntime(runtime_type):
        def _session(self, path):
            return DeferredSession(super()._session, path)

    # Keep upstream manifest and session options, but load the fixed-sampling
    # narration graphs only. Codec encoding and alternate decoders stay deferred.
    runtime = NarrationRuntime(models, thread_count=thread_count, max_new_frames=MAX_AUDIO_FRAMES, sample_mode="fixed")
    for name in ("prefill", "decode", "local_fixed_sampled_frame", "codec_decode"):
        if name in runtime.sessions:
            runtime.sessions[name].load()
    return runtime


class Narrator:
    def __init__(self, root, onnx_packages, fast_onnx_packages=None):
        self.engine, self.packages, self.models, self.tokenizer_path = runtime_assets(root, onnx_packages)
        self.onnx_packages = onnx_packages
        self.fast_onnx_packages = fast_onnx_packages
        self.dependencies = None
        self.runtime = None

    def warmup(self, voice):
        if self.runtime is not None:
            return

        with redirect_stdout(sys.stderr):
            self._load_runtime()
        if voice not in self.prompts:
            raise RuntimeError("The requested built-in voice is missing")

    def load_dependencies(self):
        if self.dependencies is not None:
            return
        for directory in (self.onnx_packages, self.packages, self.fast_onnx_packages):
            if directory is not None and str(directory) not in sys.path:
                sys.path.insert(0, str(directory))
        spec = importlib.util.spec_from_file_location("_astra_openmoss_runtime", self.engine)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)

        import numpy as np
        import sentencepiece

        self.dependencies = module, np, sentencepiece

    def _load_runtime(self):
        self.load_dependencies()
        module, np, sentencepiece = self.dependencies
        parallel_prepack = self.fast_onnx_packages is not None
        if parallel_prepack and module.ort.__version__ != "1.32.0":
            raise RuntimeError("The OpenMOSS acceleration runtime is unavailable")
        threads = configure_narration_threads(module, os.cpu_count(), parallel_prepack)
        runtime = prepare_narration_runtime(module.OrtCpuRuntime, self.models, threads)
        tokenizer = sentencepiece.SentencePieceProcessor(model_proto=self.tokenizer_path.read_bytes())
        prompts = {entry["voice"]: entry["prompt_audio_codes"] for entry in runtime.manifest["builtin_voices"]
                   if entry["group"] == "Chinese Male" and entry["voice"] in VOICES}
        sample_rate = runtime.codec_meta["codec_config"]["sample_rate"]
        if not VOICES.issubset(prompts) or sample_rate != 48000:
            raise RuntimeError("The bundled model does not match the expected audio format or voices")
        self.np = np
        self.tokenizer = tokenizer
        self.prompts = prompts
        self.sample_rate = sample_rate
        self.runtime = runtime

    def tokenize(self, text):
        return self.tokenizer.encode(text, out_type=int)

    def generated_chunks(self, voice, chunks, check_cancelled=None):
        pending = deque((chunk, tokens, True) for chunk, tokens in chunks)
        prompt = self.prompts[voice]
        while pending:
            chunk, tokens, may_split = pending.popleft()
            if not tokens:
                continue
            rows = self.runtime.build_voice_clone_request_rows(prompt, tokens)
            try:
                frames = generate_clip_frames(self.runtime, rows, self.np.random.default_rng, chunk, check_cancelled)
            except UnfinishedUtterance:
                if not may_split or len(chunk) < 32:
                    raise
                # Only completed frames reach the codec. Recover once at smaller
                # text boundaries with the same reference voice.
                pieces = list(speech_chunks(chunk, self.tokenize, limit=len(chunk) * 2 // 3))
                pending.extendleft((part, self.tokenize(part), False) for part in reversed(pieces))
                continue
            yield chunk, tokens, frames

    def synthesize(self, voice, text, trace=None, *, check_cancelled=None, timing=None):
        if check_cancelled:
            check_cancelled()
        worker_warm = self.runtime is not None
        loading_started = perf_counter()
        self.warmup(voice)
        synthesis_started = perf_counter()
        if check_cancelled:
            check_cancelled()
        chunks = [(chunk, self.tokenize(chunk)) for chunk in speech_chunks(text, self.tokenize)]
        if sum(len(tokens) for _, tokens in chunks) > MAX_REQUEST_TOKENS:
            raise RequestError("text-too-long")
        target = io.BytesIO()
        total_samples = 0
        with redirect_stdout(sys.stderr), wave.open(target, "wb") as output:
            output.setnchannels(2)
            output.setsampwidth(2)
            output.setframerate(self.sample_rate)
            for chunk, tokens, frames in self.generated_chunks(voice, chunks, check_cancelled):
                if check_cancelled:
                    check_cancelled()
                channels, samples = self.runtime.decode_full_audio(frames)
                if check_cancelled:
                    check_cancelled()
                if not 0 < samples <= self.sample_rate * MAX_AUDIO_SECONDS - total_samples or len(channels) != 2:
                    raise RuntimeError("The model returned invalid or oversized audio")
                pcm = self.np.stack(channels, axis=1)
                if pcm.shape != (samples, 2) or not self.np.isfinite(pcm).all():
                    raise RuntimeError("The model returned invalid PCM")
                pcm = self.np.rint(self.np.clip(pcm, -1, 1) * 32767).astype("<i2")
                pcm = condition_pcm(pcm, self.sample_rate, self.np)
                output.writeframesraw(pcm.tobytes())
                total_samples += len(pcm)
                if trace is not None:
                    trace.append({"text": chunk, "tokens": len(tokens), "frames": len(frames)})
        if not total_samples:
            raise RuntimeError("The model did not produce audio")
        if timing is not None:
            timing.update(workerWarm=worker_warm, modelLoadMs=round((synthesis_started - loading_started) * 1000, 2),
                          synthesisMs=round((perf_counter() - synthesis_started) * 1000, 2))
        return target.getvalue(), self.sample_rate


def reply(output, payload):
    output.write(json.dumps(payload, ensure_ascii=True, separators=(",", ":")).encode("ascii") + b"\n")
    output.flush()


def read_requests(source, ready, cancellations, lock):
    try:
        while line := source.readline(MAX_REQUEST_BYTES + 1):
            if len(line) > MAX_REQUEST_BYTES:
                ready.put((None, None, None, None, False, None, "request-too-large"))
                break
            identity = None
            try:
                message = json.loads(line.decode("utf-8"))
                if isinstance(message, dict):
                    identity = request_id(message.get("id"))
                    if identity and message.get("op") == "cancel":
                        with lock:
                            pending = cancellations.get(identity)
                            if pending is not None:
                                pending.set()
                        continue
                operation, voice, text = parse_request(message)
                pending = None
                if operation == "synthesize":
                    with lock:
                        if identity in cancellations:
                            raise RequestError("duplicate-request")
                        pending = cancellations[identity] = Event()
                ready.put((identity, operation, voice, text, message.get("trace") is True, pending, None))
            except (UnicodeError, json.JSONDecodeError):
                ready.put((identity, None, None, None, False, None, "invalid-json"))
            except RequestError as error:
                ready.put((identity, None, None, None, False, None, str(error)))
    finally:
        ready.put(None)


def serve(narrator, source, output):
    ready = Queue(maxsize=8)
    cancellations = {}
    lock = Lock()
    # Inference stays on one thread. Only the input reader can mark requests obsolete.
    reader = Thread(target=read_requests, args=(source, ready, cancellations, lock), daemon=True)
    reader.start()
    while (request := ready.get()) is not None:
        identity, operation, voice, text, trace, pending, error = request
        if error:
            reply(output, {"id": identity, "ok": False, "error": error})
            continue

        def check_cancelled():
            if pending.is_set():
                raise CancelledUtterance()

        try:
            response = {"id": identity, "ok": True}
            if operation == "warmup":
                narrator.warmup(voice)
            else:
                check_cancelled()
                if trace:
                    response["chunks"] = []
                timing = response["timing"] = {}
                audio, sample_rate = narrator.synthesize(voice, text, trace=response.get("chunks"),
                                                         check_cancelled=check_cancelled, timing=timing)
                check_cancelled()
                response.update(audio=base64.b64encode(audio).decode("ascii"), mimeType="audio/wav",
                                sampleRate=sample_rate, generationRate=1)
        except CancelledUtterance:
            pass  # The pending event is checked under the lock before sending a terminal reply.
        except RequestError as error:
            response = {"id": identity, "ok": False, "error": str(error)}
        except Exception:
            response = {"id": identity, "ok": False,
                        "error": "warmup-failed" if operation == "warmup" else "synthesis-failed"}
        if pending is not None:
            with lock:
                del cancellations[identity]
                if pending.is_set():
                    response = {"id": identity, "ok": False, "error": "cancelled",
                                "modelReady": getattr(narrator, 'runtime', None) is not None}
        reply(output, response)


def main():
    sys.dont_write_bytecode = True
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True)
    parser.add_argument("--onnx-packages", required=True)
    parser.add_argument("--fast-onnx-packages")
    parser.add_argument("--prefer-performance-cores", action="store_true")
    arguments = parser.parse_args()
    try:
        fast = absolute_directory(arguments.fast_onnx_packages) if arguments.fast_onnx_packages else None
        narrator = Narrator(absolute_directory(arguments.root), absolute_directory(arguments.onnx_packages), fast)
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f"OpenMOSS assets unavailable: {error}", file=sys.stderr)
        return 1
    if arguments.prefer_performance_cores:
        prefer_performance_cores()
    try:
        # Windows native imports can block while another thread is reading a console pipe.
        with redirect_stdout(sys.stderr):
            narrator.load_dependencies()
    except Exception as error:
        print(f"OpenMOSS runtime unavailable: {error}", file=sys.stderr)
        return 1
    try:
        serve(narrator, sys.stdin.buffer, sys.stdout.buffer)
    except BrokenPipeError:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
