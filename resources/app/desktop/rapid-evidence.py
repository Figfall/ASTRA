"""Emit independently verified RapidOCR/PP-OCRv6 line and CTC glyph evidence.

The worker accepts one local image on stdin and emits one JSON object on stdout.
It requires the official RapidOCR 3.10.0 distribution and its ONNX Runtime
dependencies to be installed already. It never downloads models.
"""

import argparse
from collections.abc import Sequence
from contextlib import redirect_stdout
from copy import deepcopy
import hashlib
import importlib.metadata
import io
import json
import math
from pathlib import Path
import sys


RAPID_VERSION = "3.10.0"
SHARED_MODELS = {
    "Det": ("PP-OCRv6_det_small.onnx", "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f"),
    "Cls": ("ch_ppocr_mobile_v2.0_cls_mobile.onnx", "e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c"),
}
RECOGNIZERS = {
    "primary": ("PP-OCRv6_small", "PP-OCRv6_rec_small.onnx",
                "083f10b328bae393b64dfecd3607f7a3ce8e6061160a61cb337596b16cffa612"),
    "legacy": ("PP-OCRv4_rec_mobile", "ch_PP-OCRv4_rec_mobile.onnx",
               "48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b"),
}
MAX_IMAGE_BYTES = 20_000_000
MAX_IMAGE_PIXELS = 30_000_000
MAX_OUTPUT_BYTES = 16_000_000
UNLOCATED_LINE = (("", None, None),)


def finite_number(value):
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def probability(value):
    number = finite_number(value)
    return number if number is not None and 0 <= number <= 1 else None


def as_items(value):
    try:
        return tuple(value)
    except TypeError:
        return ()


def quad_region(value, image_width, image_height):
    points = [as_items(point) for point in as_items(value)]
    if len(points) != 4 or any(len(point) != 2 for point in points):
        return None
    coordinates = [[finite_number(x), finite_number(y)] for x, y in points]
    if any(coordinate is None for point in coordinates for coordinate in point):
        return None
    x_values, y_values = zip(*coordinates)
    left, top = max(0, min(x_values)), max(0, min(y_values))
    right, bottom = min(image_width, max(x_values)), min(image_height, max(y_values))
    if right <= left or bottom <= top:
        return None
    return {"x": left, "y": top, "width": right - left, "height": bottom - top, "quad": coordinates}


def align_ctc_glyphs(text, character_scores, projected):
    """Associate exact non-whitespace model tokens with their projected quads."""
    scores = as_items(character_scores)
    boxes = [as_items(candidate) for candidate in as_items(projected)]
    if len(scores) != len(text) or any(len(box) != 3 for box in boxes):
        return ()
    visible = [(character, probability(score)) for character, score in zip(text, scores) if not character.isspace()]
    if len(visible) != len(boxes) or any(character != box[0] or score is None
                                         for (character, score), box in zip(visible, boxes)):
        return ()
    return tuple((character, score, box[2]) for (character, score), box in zip(visible, boxes))


def located_glyphs(text, boxes, width, height):
    candidates = [as_items(candidate) for candidate in as_items(boxes)]
    visible = [character for character in text if not character.isspace()]
    if len(candidates) != len(visible) or any(len(candidate) != 3 or candidate[0] != character
                                               for character, candidate in zip(visible, candidates)):
        return []
    glyphs = []
    for character, score_value, quad in candidates:
        region = quad_region(quad, width, height)
        if region is None:
            return []
        score = probability(score_value)
        glyphs.append({
            **region,
            "text": character,
            "confidence": score,
            "confidenceStatus": "model_score" if score is not None else "not_provided",
            "geometryStatus": "ctc_column_projection",
        })
    return glyphs


CPU_PROVIDER = "CPUExecutionProvider"
DIRECTML_PROVIDER = "DmlExecutionProvider"


def model_metadata(variant, onnx_version, execution_provider=CPU_PROVIDER):
    recognizer, _, fingerprint = RECOGNIZERS[variant]
    return {
        "provider": "rapidocr-onnxruntime",
        "providerVersion": RAPID_VERSION,
        "onnxRuntimeVersion": onnx_version,
        "executionProvider": execution_provider,
        "model": recognizer,
        "modelFingerprint": fingerprint,
    }


def result_payload(result, width, height, onnx_version, variant="primary", execution_provider=CPU_PROVIDER):
    text_rows = as_items(getattr(result, "txts", None))
    line_boxes = as_items(getattr(result, "boxes", None))
    line_scores = as_items(getattr(result, "scores", None))
    projected = as_items(getattr(result, "word_results", None))
    aligned_rows = projected if len(projected) == len(text_rows) else ((),) * len(text_rows)
    rows = []
    for index, text in enumerate(text_rows):
        if not isinstance(text, str) or not text.strip():
            continue
        region = quad_region(line_boxes[index], width, height) if len(line_boxes) == len(text_rows) else None
        confidence = probability(line_scores[index]) if len(line_scores) == len(text_rows) else None
        glyphs = located_glyphs(text, aligned_rows[index], width, height)
        rows.append({
            **(region or {}),
            "text": text,
            "confidence": confidence,
            "confidenceStatus": "model_score" if confidence is not None else "not_provided",
            "glyphs": glyphs,
        })
    glyph_count = sum(len(row["glyphs"]) for row in rows)
    score_count = sum(glyph["confidence"] is not None for row in rows for glyph in row["glyphs"])
    return {
        "schemaVersion": 2,
        "engine": "rapid" if variant == "primary" else "rapid-legacy",
        **model_metadata(variant, onnx_version, execution_provider),
        "coordinateSpace": "image-pixels",
        "confidenceStatus": "model_score" if any(row["confidence"] is not None for row in rows) else "not_provided",
        "glyphConfidenceStatus": "model_score" if score_count else "not_provided",
        "glyphGeometryStatus": "ctc_column_projection" if glyph_count else "not_provided",
        "text": "\n".join(row["text"] for row in rows),
        "lines": rows,
        "imageWidth": width,
        "imageHeight": height,
    }


def verify_models(package_root, variant, legacy_model):
    _, name, digest = RECOGNIZERS[variant]
    models = {**SHARED_MODELS, "Rec": (name, digest)}
    model_paths = {}
    for kind, (name, expected_digest) in models.items():
        model = package_root / "models" / name
        if kind == "Rec" and variant == "legacy" and legacy_model:
            model = Path(legacy_model).resolve(strict=True)
        if not model.is_file():
            raise RuntimeError(f"Verified RapidOCR model is missing: {name}")
        with model.open("rb") as data:
            digest = hashlib.file_digest(data, "sha256").hexdigest()
        if digest != expected_digest:
            raise RuntimeError(f"RapidOCR model SHA-256 mismatch: {name}")
        model_paths[f"{kind}.model_path"] = str(model)
    return model_paths


def load_onnx_runtime(directml=None):
    if directml is None:
        import onnxruntime

        return onnxruntime

    package_root = Path(directml)
    if not package_root.is_absolute() or package_root.anchor.startswith("\\\\"):
        raise ValueError("DirectML requires an absolute local package directory")
    package_root = package_root.resolve(strict=True)
    module_path = package_root / "onnxruntime" / "__init__.py"
    native_library = package_root / "onnxruntime" / "capi" / "DirectML.dll"
    for required in (module_path, native_library):
        if not required.is_file() or not required.resolve(strict=True).is_relative_to(package_root):
            raise RuntimeError("DirectML runtime is incomplete or is linked outside its package directory")
    sys.path.insert(0, str(package_root))

    import onnxruntime

    if Path(onnxruntime.__file__).resolve() != module_path.resolve(strict=True):
        raise RuntimeError("ONNX Runtime was not loaded from the configured DirectML package directory")
    if DIRECTML_PROVIDER not in onnxruntime.get_available_providers():
        raise RuntimeError("The configured ONNX Runtime does not provide DirectML")
    return onnxruntime


def prepare_directml_reader(reader, onnxruntime):
    from rapidocr.inference_engine.onnxruntime.main import OrtInferSession

    default_options = OrtInferSession._init_sess_opts

    def directml_options(config):
        options = default_options(config)
        options.enable_mem_pattern = False
        options.execution_mode = onnxruntime.ExecutionMode.ORT_SEQUENTIAL
        return options

    # RapidOCR builds its stages lazily. Initialize each one before announcing
    # readiness, so the caller can retry in a separate CPU process if any fails.
    OrtInferSession._init_sess_opts = staticmethod(directml_options)
    try:
        for name, load in (
            ("detection", reader._load_det_model),
            ("classification", reader._load_cls_model),
            ("recognition", reader._load_rec_model),
        ):
            providers = load().session.session.get_providers()
            if not providers or providers[0] != DIRECTML_PROVIDER:
                raise RuntimeError(f"RapidOCR {name} did not activate DirectML")
    finally:
        OrtInferSession._init_sess_opts = staticmethod(default_options)


def create_image_loader():
    import cv2
    import numpy as np
    from rapidocr.utils.load_image import LoadImage

    blend_tables = None

    class LocalImageLoader(LoadImage):
        def img_to_ndarray(self, image):
            if image.mode == "1":
                image = image.convert("L")
            return np.asarray(image)

        @staticmethod
        def cvt_four_to_three(image):
            nonlocal blend_tables
            if image.dtype != np.uint8 or not image.size or image.size > 4 * MAX_IMAGE_PIXELS:
                return LoadImage.cvt_four_to_three(image)
            alpha = image[..., 3]
            if alpha.min() == 255:
                return cv2.cvtColor(image, cv2.COLOR_RGBA2BGR)

            mask = cv2.compare(alpha, 0, cv2.CMP_GT)
            red, green, blue, opacity = cv2.mean(image, mask=mask)
            if opacity == 0:
                return np.full(image.shape[:2] + (3,), 255, dtype=np.uint8)
            brightness = 0.299 * red + 0.587 * green + 0.114 * blue
            # Near the cutoff, preserve the vendor's floating-point summation order.
            if abs(brightness - 128) <= 1e-5:
                red, green, blue = image[..., :3][mask != 0].T
                brightness = np.mean(0.299 * red + 0.587 * green + 0.114 * blue)
            if blend_tables is None:
                levels = np.arange(256, dtype=np.float32)
                scale = levels[:, None] / 255.0
                foreground = scale * levels[None, :]
                white = np.float32(255) * (np.float32(1) - scale)
                blend_tables = foreground.astype(np.uint8).ravel(), (foreground + white).astype(np.uint8).ravel()
            table = blend_tables[int(brightness < 128)]
            index = np.left_shift(alpha.astype(np.uint16), 8)
            result = np.empty(image.shape[:2] + (3,), dtype=np.uint8)
            for bgr_channel, rgb_channel in enumerate((2, 1, 0)):
                result[..., bgr_channel] = table[index + image[..., rgb_channel]]
            return result

    return LocalImageLoader()

def create_detector_preprocessor(reference):
    import cv2
    import numpy as np

    def preprocess(image):
        if image.dtype != np.uint8 or image.ndim != 3 or image.shape[2] != 3:
            return reference(image)
        resized = reference.resize(image)
        if resized is None:
            return None

        # Evaluate the vendor arithmetic once for each channel byte and keep
        # its final float32 rounding before indexing the resized image.
        levels = np.broadcast_to(np.arange(256, dtype=np.uint8).reshape(256, 1, 1), (256, 1, 3))
        lookup = np.ascontiguousarray(reference.normalize(levels), dtype=np.float32)
        return reference.permute(cv2.LUT(resized, lookup))[None, ...]

    return preprocess

def create_recognizer_decoder(reference):
    import numpy as np

    def decode(predictions, return_word_box=False, **kwargs):
        if type(predictions) is np.ndarray and predictions.ndim == 3 and predictions.dtype == np.float32:
            indices = predictions.argmax(axis=2)
            scores = np.take_along_axis(predictions, indices[..., None], axis=2)[..., 0]
            # A finite positive maximum is unchanged by ties. Preserve the
            # vendor reduction for NaNs, infinities and signed-zero cases.
            if np.isfinite(scores).all() and (scores > 0).all():
                return reference.decode(
                    indices,
                    scores,
                    return_word_box,
                    kwargs.get("wh_ratio_list", (1.0,)),
                    kwargs.get("max_wh_ratio", 1.0),
                    remove_duplicate=True,
                )
        return reference(predictions, return_word_box, **kwargs)

    return decode


def create_word_projector():
    import numpy as np
    from rapidocr.cal_rec_boxes.main import CalRecBoxes

    class OrderedWordProjector(CalRecBoxes):
        def __call__(self, imgs, dt_boxes, rec_res, return_single_char_box=False):
            if return_single_char_box is not True:
                return super().__call__(imgs, dt_boxes, rec_res, return_single_char_box)

            projected = []
            for index, (image, polygon) in enumerate(zip(imgs, dt_boxes)):
                if rec_res.txts is None or image.size == 0 or rec_res.word_results is None:
                    continue
                height, width = image.shape[:2]
                bounds = np.array([[0, 0], [width, 0], [width, height], [0, height]])
                glyphs, boxes, scores = self.cal_ocr_word_box(
                    rec_res.txts[index], bounds, rec_res.word_results[index], return_single_char_box
                )
                # The glyph rectangles were just allocated above. The detection
                # polygon is shared with the result and still needs a copy.
                adjusted = self.adjust_box_overlap(boxes)
                direction = self.get_box_direction(polygon)
                quads = self.reverse_rotate_crop_image(deepcopy(polygon), adjusted, direction)
                projected.append(list(zip(glyphs, scores, quads)))

            rec_res.word_results = tuple(projected)
            return rec_res

        @staticmethod
        def order_points(points):
            # The upstream projector has already truncated every corner to an integer.
            # In this range the four-coordinate mean is exact in float64.
            if len(points) == 4 and all(
                len(point) == 2 and all(type(value) is int and abs(value) < (1 << 50) for value in point)
                for point in points
            ):
                upper_left, upper_right, lower_right, lower_left = points
                center_x_times_four = sum(point[0] for point in points)
                if (4 * upper_left[0] < center_x_times_four < 4 * upper_right[0] and
                        4 * lower_left[0] < center_x_times_four < 4 * lower_right[0] and
                        upper_left[1] < lower_left[1] and upper_right[1] < lower_right[1]):
                    return [list(point) for point in points]
            return CalRecBoxes.order_points(points)

    return OrderedWordProjector()


def load_reader(packages=None, variant="primary", legacy_model=None, directml=None):
    if packages is not None:
        site_dir = Path(packages).resolve(strict=True)
        if not site_dir.is_dir():
            raise RuntimeError("RapidOCR packages need a locally installed directory")
        if str(site_dir) not in sys.path:
            sys.path.insert(0, str(site_dir))
    if importlib.metadata.version("rapidocr") != RAPID_VERSION:
        raise RuntimeError(f"Glyph evidence requires RapidOCR {RAPID_VERSION}")

    onnxruntime = load_onnx_runtime(directml)
    import rapidocr
    from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR

    model_paths = verify_models(Path(rapidocr.__file__).resolve().parent, variant, legacy_model)

    class AlignedRapidOCR(RapidOCR):
        _detector_with_lookup = None
        _recognizer_with_fast_ctc = None

        def _load_det_model(self):
            detector = super()._load_det_model()
            if detector is not self._detector_with_lookup:
                original_factory = detector.get_preprocess
                detector.get_preprocess = lambda: create_detector_preprocessor(original_factory())
                self._detector_with_lookup = detector
            return detector

        def _load_rec_model(self):
            recognizer = super()._load_rec_model()
            if recognizer is not self._recognizer_with_fast_ctc:
                recognizer.postprocess_op = create_recognizer_decoder(recognizer.postprocess_op)
                self._recognizer_with_fast_ctc = recognizer
            return recognizer

        def calc_word_boxes(self, crops, detection_polygons, recognition):
            # The released box projection omits spaces. Preserve the decoder's
            # token scores before projection so following glyphs keep their own score.
            texts = as_items(recognition.txts)
            raw_scores = [as_items(getattr(word_info, "confs", ())) for word_info in recognition.word_results]
            aligned = self.cal_rec_boxes(crops, detection_polygons, recognition, True)
            projected = as_items(aligned.word_results)
            if len(raw_scores) != len(texts) or len(projected) != len(texts):
                return tuple(UNLOCATED_LINE for _ in texts)
            # Keep placeholders through RapidOCR's line-score filtering so an
            # unavailable glyph set cannot shift any later line's evidence.
            return tuple(align_ctc_glyphs(text, scores, boxes) or UNLOCATED_LINE
                         for text, scores, boxes in zip(texts, raw_scores, projected))

    params = {
        **model_paths,
        "Global.log_level": "critical",
        "EngineConfig.onnxruntime.intra_op_num_threads": 4,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    }
    if variant == "legacy":
        params.update({"Rec.ocr_version": OCRVersion.PPOCRV4, "Rec.model_type": ModelType.MOBILE, "Rec.lang_type": LangRec.CH})
    if directml is not None:
        params.update({
            "EngineConfig.onnxruntime.use_dml": True,
            "EngineConfig.onnxruntime.intra_op_num_threads": 2,
        })
    reader = AlignedRapidOCR(params=params)
    reader.load_img = create_image_loader()
    reader.cal_rec_boxes = create_word_projector()
    if directml is not None:
        prepare_directml_reader(reader, onnxruntime)
    reader.execution_provider = DIRECTML_PROVIDER if directml is not None else CPU_PROVIDER
    return reader, onnxruntime.__version__


def recognize_image(image, reader, onnx_version, variant):
    if not image or len(image) > MAX_IMAGE_BYTES:
        raise ValueError("OCR expects a bounded image on stdin")
    from PIL import Image

    with Image.open(io.BytesIO(image)) as decoded:
        width, height = decoded.size
        if decoded.format not in {"PNG", "JPEG", "WEBP", "BMP"} or width * height > MAX_IMAGE_PIXELS:
            raise ValueError("OCR image type or dimensions unsupported")
        # Reuse the validated Pillow image. The loader returns BGR, which
        # RapidOCR accepts directly as an ndarray.
        pixels = reader.load_img(decoded)
    result = reader(pixels, return_word_box=True, return_single_char_box=True)
    return result_payload(
        result, width, height, onnx_version, variant, getattr(reader, "execution_provider", CPU_PROVIDER)
    )


def recognize_bytes(image, packages=None, variant="primary", legacy_model=None, directml=None):
    if not image or len(image) > MAX_IMAGE_BYTES:
        raise ValueError("OCR expects a bounded image on stdin")
    reader, onnx_version = load_reader(packages, variant, legacy_model, directml)
    return recognize_image(image, reader, onnx_version, variant)


def write_frame(frame):
    message = json.dumps(frame, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    if len(message) > MAX_OUTPUT_BYTES:
        message = '{"type":"error"}'
    sys.stdout.write(message + "\n")
    sys.stdout.flush()


def recognize_stream(options):
    with redirect_stdout(sys.stderr):
        reader, onnx_version = load_reader(options.packages, options.variant, options.legacy_model, options.directml)
    write_frame({"type": "ready", "result": {
        "available": True, **model_metadata(options.variant, onnx_version, reader.execution_provider),
    }})
    source = sys.stdin.buffer
    while header := source.read(4):
        if len(header) != 4:
            return 1
        size = int.from_bytes(header, "big")
        if not 0 < size <= MAX_IMAGE_BYTES:
            return 1
        image = source.read(size)
        if len(image) != size:
            return 1
        try:
            with redirect_stdout(sys.stderr):
                result = recognize_image(image, reader, onnx_version, options.variant)
            write_frame({"type": "result", "result": result})
        except (OSError, RuntimeError, ValueError):
            write_frame({"type": "error"})
    return 0


def main(arguments: Sequence[str] | None = None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--packages", type=Path, help="directory with the preinstalled Python OCR dependencies")
    parser.add_argument("--variant", choices=tuple(RECOGNIZERS), default="primary", help="verified recognition model")
    parser.add_argument("--legacy-model", type=Path, help="path to the preinstalled PP-OCRv4 recognition model")
    parser.add_argument("--directml", type=Path, help="absolute path to the preinstalled DirectML ONNX Runtime package directory")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--probe", action="store_true", help="verify the preinstalled runtime and model files")
    modes.add_argument("--stream", action="store_true", help="recognize length-prefixed local images using one verified model session")
    options = parser.parse_args(arguments)
    try:
        if options.stream:
            return recognize_stream(options)
        if options.probe:
            with redirect_stdout(sys.stderr):
                reader, onnx_version = load_reader(options.packages, options.variant, options.legacy_model, options.directml)
            payload = {"available": True, **model_metadata(options.variant, onnx_version, reader.execution_provider)}
        else:
            payload = recognize_bytes(
                sys.stdin.buffer.read(MAX_IMAGE_BYTES + 1), options.packages, options.variant, options.legacy_model, options.directml
            )
    except (ImportError, OSError, RuntimeError, ValueError) as error:
        if not options.probe:
            print(f"ASTRA_RAPID_EVIDENCE_ERROR: {error}", file=sys.stderr)
            return 1
        payload = {"available": False, "reason": str(error)}
    print(json.dumps(payload, ensure_ascii=True, allow_nan=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
