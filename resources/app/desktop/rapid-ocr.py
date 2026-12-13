"""Use a local RapidOCR distribution with already-installed ONNX models."""

import io
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(sys.argv[1])))

import numpy as np
from PIL import Image
from rapidocr_onnxruntime import RapidOCR

image = np.asarray(Image.open(io.BytesIO(sys.stdin.buffer.read())).convert("RGB"))
det, cls, rec = sys.argv[2:5]
reader = RapidOCR(det_model_path=det, cls_model_path=cls, rec_model_path=rec,
                  intra_op_num_threads=4, inter_op_num_threads=1)
rows, _ = reader(np.ascontiguousarray(image[..., ::-1]))
lines = []
for corners, text, confidence in rows or ():
    left, right = min(x for x, _ in corners), max(x for x, _ in corners)
    top, bottom = min(y for _, y in corners), max(y for _, y in corners)
    lines.append(dict(text=text, x=left, y=top, width=right - left,
                      height=bottom - top, confidence=confidence))
print(json.dumps(dict(text="\n".join(line["text"] for line in lines), lines=lines,
                      imageWidth=image.shape[1], imageHeight=image.shape[0])))
