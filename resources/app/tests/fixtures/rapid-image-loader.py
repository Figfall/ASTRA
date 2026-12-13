import io
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, sys.argv[1])
from PIL import Image
import numpy as np
from rapidocr.cal_rec_boxes.main import CalRecBoxes
from rapidocr.ch_ppocr_det.utils import DetPreProcess
from rapidocr.ch_ppocr_rec.typings import WordInfo, WordType
from rapidocr.ch_ppocr_rec.utils import CTCLabelDecode
from rapidocr.utils.load_image import LoadImage

worker = runpy.run_path(sys.argv[2])


def encode(image, format="PNG"):
    data = io.BytesIO()
    image.save(data, format)
    return data.getvalue()


class ProbeReader:
    def __init__(self):
        self.load_img = worker.get("create_image_loader", LoadImage)()

    def __call__(self, image, **options):
        assert options == {"return_word_box": True, "return_single_char_box": True}
        self.pixels = self.load_img(image)
        return SimpleNamespace()


def compare(encoded, width, height, vendor_blends):
    before = LoadImage()(encoded)
    reader = ProbeReader()
    with patch.object(Image, "open", wraps=Image.open) as opened, patch.object(
        LoadImage, "cvt_four_to_three", wraps=LoadImage.cvt_four_to_three
    ) as blended:
        result = worker["recognize_image"](encoded, reader, "test", "primary")
    assert reader.pixels.dtype == before.dtype
    assert reader.pixels.flags.writeable
    assert np.array_equal(reader.pixels, before)
    assert result["imageWidth"] == width and result["imageHeight"] == height
    assert opened.call_count == 1, f"image opened {opened.call_count} times"
    assert blended.call_count == vendor_blends, f"vendor blends: {blended.call_count}"


rgba = Image.new("RGBA", (7, 5), (25, 167, 239, 255))
rgba.putpixel((5, 3), (186, 13, 39, 255))
compare(encode(rgba), 7, 5, 0)
rgba.putpixel((0, 0), (8, 55, 177, 128))
compare(encode(rgba), 7, 5, 0)
compare(encode(Image.new("RGBA", (7, 5), (4, 96, 208, 0))), 7, 5, 0)
for mode in ("1", "L", "LA", "P", "RGB"):
    compare(encode(rgba.convert(mode)), 7, 5, 0)
for format in ("JPEG", "WEBP", "BMP"):
    compare(encode(rgba.convert("RGB"), format), 7, 5, 0)
compare(encode(rgba.convert("L"), "JPEG"), 7, 5, 0)
compare(encode(rgba.convert("CMYK"), "JPEG"), 7, 5, 0)
compare(encode(Image.new("I;16", (7, 5), 258)), 7, 5, 0)

loader = worker["create_image_loader"]()
levels = np.arange(256, dtype=np.uint8)
alpha_and_color = np.empty((256, 1024, 4), dtype=np.uint8)
alpha_and_color[:, :256, 3] = levels[:, None]
alpha_and_color[:, :256, 0] = levels[None, :]
alpha_and_color[:, :256, 1] = 255 - levels[None, :]
alpha_and_color[:, :256, 2] = np.roll(levels, 31)[None, :]
alpha_and_color[:, 256:, 3] = 190
for background_anchor in (0, 255):
    alpha_and_color[:, 256:, :3] = background_anchor
    assert np.array_equal(loader.cvt_four_to_three(alpha_and_color), LoadImage.cvt_four_to_three(alpha_and_color))
# Preserve the vendor floating-point decision exactly at the background threshold.
alpha_and_color[:, :, :3] = 128
assert np.array_equal(loader.cvt_four_to_three(alpha_and_color), LoadImage.cvt_four_to_three(alpha_and_color))

for image, format in [(Image.new("RGB", (1, 1)), "GIF"), (Image.new("1", (6001, 5000)), "PNG")]:
    try:
        worker["recognize_image"](encode(image, format), ProbeReader(), "test", "primary")
    except ValueError as error:
        assert str(error) == "OCR image type or dimensions unsupported"
    else:
        raise AssertionError("Accepted an unsupported image")

def compare_detector(pixels, reference):
    expected = reference(pixels)
    actual = worker["create_detector_preprocessor"](reference)(pixels)
    assert actual.shape == expected.shape and actual.dtype == expected.dtype
    assert actual.tobytes() == expected.tobytes()


# Sample every byte in each channel without resizing, then exercise resize and
# the original float pipeline used by images that are not uint8.
colors = np.empty((32, 256, 3), dtype=np.uint8)
colors[:, :, 0] = levels
colors[:, :, 1] = 255 - levels
colors[:, :, 2] = np.roll(levels, 109)
normalization = {"mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225]}
compare_detector(colors, DetPreProcess(limit_side_len=32, **normalization))
compare_detector(colors[:, ::-1, :], DetPreProcess(limit_side_len=64, **normalization))
compare_detector(colors.astype(np.float32) / 3, DetPreProcess(limit_side_len=32, **normalization))


stock_order = CalRecBoxes.order_points
projector = worker["create_word_projector"]()
ordered = [[2, -4], [20, -2], [18, 8], [0, 6]]
with patch.object(CalRecBoxes, "order_points", wraps=stock_order) as vendor_order:
    actual = projector.order_points(ordered)
    assert actual == stock_order(ordered)
    assert all(output is not input_point for output, input_point in zip(actual, ordered))
    assert vendor_order.call_count == 0

    # Reversed corners, diamonds, coincident columns, tied edges, and large
    # coordinates exercise the vendor's ordering and rounding rules.
    large = 1 << 51
    unusual = [
        [ordered[3], ordered[2], ordered[1], ordered[0]],
        [[5, 0], [10, 5], [5, 10], [0, 5]],
        [[2, 1], [2, 3], [2, 3], [2, 0]],
        [[2, 1], [8, 2], [9, 7], [3, 1]],
        [[large, 1], [large + 20, 2], [large + 23, 6], [large + 3, 7]],
        [[2.25, 1], [8.25, 2], [9.25, 7], [3.25, 6]],
    ]
    for points in unusual:
        assert projector.order_points(points) == stock_order(points)
    assert vendor_order.call_count == len(unusual)

    for shear in range(-4, 5):
        for stretch in range(12, 21):
            tilted = [[0, shear], [stretch, 0], [stretch + shear, 10], [shear, 10]]
            assert projector.order_points(tilted) == stock_order(tilted)


# Check winning scores for ties, repeated tokens, blanks and spaces.
stock_decoder = CTCLabelDecode(character=["A", "B", "C"])
source_decoder = Mock(wraps=stock_decoder)
optimized_decoder = worker["create_recognizer_decoder"](source_decoder)
tokens = np.array([[1, 1, 0, 2, 4, 3, 0], [0, 2, 2, 3, 4, 1, 1]])
logits = np.full((2, 7, 5), 0.02, dtype=np.float32)
np.put_along_axis(logits, tokens[..., None], 0.97, axis=2)
logits[0, 0, 2] = logits[0, 0, 1]
options = {"wh_ratio_list": (1.2, 0.8), "max_wh_ratio": 1.5}
for scores in (logits, logits[:, ::-1, :]):
    assert optimized_decoder(scores, True, **options) == stock_decoder(scores, True, **options)
assert optimized_decoder(logits) == stock_decoder(logits)
source_decoder.assert_not_called()

# Leave different types and ambiguous or nonfinite maximums to the vendor reduction.
marker = object()
source_decoder.return_value = marker
for uncommon in (
    logits.astype(np.float64),
    np.array([[[-0.0, 0.0, -0.0, 0.0, -1.0]]], dtype=np.float32),
    np.full((1, 1, 5), -1, dtype=np.float32),
    np.array([[[0.1, 0.2, np.inf, 0.3, 0.4]]], dtype=np.float32),
    np.array([[[0.1, 0.2, np.nan, 0.3, 0.4]]], dtype=np.float32),
):
    source_decoder.reset_mock()
    assert optimized_decoder(uncommon, True, **options) is marker
    source_decoder.assert_called_once_with(uncommon, True, **options)



# Project the fresh per-glyph boxes in place while preserving the detection polygons.
words = WordInfo(words=[list("ACE")], word_cols=[[2, 3, 7]], word_types=[WordType.EN_NUM],
                 line_txt_len=9, confs=[0.97, 0.82, 0.91])
crops = [
    np.zeros((32, 160, 3), dtype=np.uint8),
    np.zeros((0, 0, 3), dtype=np.uint8),
    np.zeros((29, 140, 3), dtype=np.uint8),
]
polygons = np.array([
    [[7, 13], [168, 11], [169, 45], [9, 47]],
    [[0, 0], [3, 0], [3, 3], [0, 3]],
    [[190, 20], [217, 23], [211, 165], [185, 162]],
], dtype=np.float32)
polygon_bytes = polygons.tobytes()


def recognition():
    return SimpleNamespace(txts=("ACE", "", "ACE"), word_results=(words, words, words))


stock_projector = CalRecBoxes()
expected = stock_projector(crops, polygons, recognition(), True).word_results
assert len(expected) == 2 and all(len(row) == 3 for row in expected)
original_boxes = projector.cal_ocr_word_box
allocated_boxes = []


def capture_boxes(*args):
    result = original_boxes(*args)
    allocated_boxes.append(result[1])
    return result


with patch.object(projector, "cal_ocr_word_box", side_effect=capture_boxes), patch.object(
    projector, "adjust_box_overlap", wraps=projector.adjust_box_overlap
) as adjustment:
    result = recognition()
    assert projector(crops, polygons, result, True) is result
    assert result.word_results == expected
    assert adjustment.call_count == len(allocated_boxes) == 2
    assert all(call.args[0] is boxes for call, boxes in zip(adjustment.call_args_list, allocated_boxes))

assert polygons.tobytes() == polygon_bytes
assert projector(crops, polygons, recognition(), False).word_results == (
    stock_projector(crops, polygons, recognition(), False).word_results
)

