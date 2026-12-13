# ASTRA 星读 2.16.0 许可与致谢

ASTRA 原创代码由 lscylyq 以 [MIT 许可证](LICENSE) 发布。第三方代码、字体、模型、音频和运行库各自适用原作者的许可。这里记录源码与 Windows 便携版使用的资源，方便核查出处及打包范围。

## 随源码提供的文件

| 资源 | 用途 | 许可与本地声明 |
|---|---|---|
| [fflate](https://github.com/101arrowz/fflate) | 在阅读界面解压 EPUB、DOCX 等容器 | [MIT](resources/app/renderer/vendor/fflate/LICENSE) |
| [WanaKana](https://github.com/WaniKani/WanaKana) | 日语假名与罗马字转换 | [MIT](resources/app/desktop/vendor/wanakana/LICENSE) |
| [Lucide](https://github.com/lucide-icons/lucide) 与 [Feather](https://github.com/feathericons/feather) | 工具栏与导航图标 | Lucide 使用 ISC，源于 Feather 的部分使用 MIT。见[图标许可](resources/app/renderer/vendor/icons/LICENSE) |
| [Noto Sans SC](https://github.com/notofonts/noto-cjk) 与 [思源黑体](https://github.com/adobe-fonts/source-han-sans) 的许可文本 | 字体文件另行获取 | SIL OFL 1.1。见 [Noto Sans SC](resources/app/renderer/fonts/OFL-NotoSansSC.txt) 和 [Source Han Sans](resources/app/renderer/fonts/SourceHanSansCN-OFL.txt) |

## 安装与初始化时取得的资源

根目录的 [依赖锁文件](package-lock.json) 和 [应用依赖锁文件](resources/app/package-lock.json) 记录包版本、下载地址与完整性校验值。下表的生成路径相对于 `resources/app/renderer/vendor/`。如需再分发，请逐项核对所选版本的许可、源代码提供要求、修改记录与版权声明。

| 组件 | 用途与来源 | 许可或声明 |
|---|---|---|
| [Electron 45.3.4](https://github.com/electron/electron/releases/tag/v45.3.4) | 桌面运行环境 | MIT。Chromium 及其他依赖另见 Electron 运行目录的 `LICENSES.chromium.html` |
| [PDF.js 6.5.438](https://www.npmjs.com/package/pdfjs-dist/v/6.5.438) | PDF 解析与渲染 | Apache-2.0。另保留 `pdfjs/cmaps/LICENSE`、`pdfjs/standard_fonts/LICENSE_*` 及 `pdfjs/wasm/LICENSE_*`。CMap、Foxit、Liberation 和各解码器包含各自的声明与例外条款 |
| [Noto Sans SC 可变字体](https://github.com/notofonts/noto-cjk/blob/165c01b46ea533872e002e0785ff17e44f6d97d8/Sans/Variable/TTF/Subset/NotoSansSC-VF.ttf) | 默认下载固定版本。使用 `--exact-font` 时以 [fontTools](https://github.com/fonttools/fonttools) 与 [uharfbuzz](https://github.com/harfbuzz/uharfbuzz) 重建便携版字形布局表和构建元数据 | 字体适用 SIL OFL 1.1，保留 Adobe 版权及保留字体名称声明 |
| [DjVu.js 0.5.4](https://www.npmjs.com/package/djvujs-dist/v/0.5.4) | 从 `library/src` 生成浏览器模块，补全相对路径后缀并连接 PNG 适配层 | 该版本的库代码使用 GNU GPL v2。其他部分见 `djvu/LICENSE.md`、`djvu/GNU_GPL_v2`、`djvu/THE_UNLICENSE` 及 `djvu/NOTICE.txt` |
| [node-unrar-js 2.0.2](https://github.com/YuJianrong/node-unrar.js) | CBR 与 RAR 解压，补全模块后缀 | JS 封装使用 MIT。WASM 内含 [UnRAR 解压器](https://www.rarlab.com/rar_add.htm)，请单独核对其使用和再分发限制。见 `unrar/LICENSE.md`、`unrar/NOTICE.txt` |
| [@chm-md/extract 与 @chm-md/shared 0.3.0](https://github.com/josh-hemphill/chm-markdown-transpiler) | 读取 CHM 二进制目录，调整本地路径引用 | LGPL-2.1-only。见 `chm/LICENSE-extract`、`chm/LICENSE-shared` 与 `chm/NOTICE.txt` |
| [chmlib-ts 0.3.0](https://www.npmjs.com/package/chmlib-ts/v/0.3.0) | CHM 结构、导航和解压 | LGPL-2.1，见 `chm/COPYING-chmlib-ts` |
| [pngjs 5.0.0](https://github.com/pngjs/pngjs) | PNG 编解码 | MIT，见 `pngjs.LICENSE` |
| [word-extractor 1.0.4](https://github.com/stuartwatt/word-extractor) | 传统 DOC 文档提取 | MIT |
| [Transformers.js 2.17.2](https://www.npmjs.com/package/@xenova/transformers/v/2.17.2)、[ONNX Runtime 1.14.0](https://github.com/microsoft/onnxruntime) 和 [sharp 0.35.6](https://github.com/lovell/sharp) | 本地推理与相关依赖 | 依次为 Apache-2.0、MIT、Apache-2.0。模型权重另行授权 |

[资源获取脚本](scripts/fetch-assets.mjs) 校验 PDF.js 与字体的 SHA-256。[模块准备脚本](scripts/prepare-vendor.mjs) 重建 DjVu、RAR、CHM 与 PNG 资源并复制相应许可。打包时请一并保留各组件的许可和声明，并对含 GPL、LGPL 或特殊限制的组合单独评估分发条件。

## Windows 便携版的外置资源

以下权重、原生运行库和语音参考片段由便携版另行配置。源码仓库及常规初始化均不附带这些文件。路径以便携版的 `resources/` 为基准。

| 目录 | 内容与上游 | 许可说明 |
|---|---|---|
| `local-models/Xenova/` | [Helsinki-NLP OPUS-MT](https://huggingface.co/Helsinki-NLP)、[Xenova ONNX](https://huggingface.co/Xenova) 与[英译韩 ONNX 转换](https://huggingface.co/noticemkjung/opus-mt-tc-big-en-ko-ONNX) | 便携版的英译德、英译韩、俄译英、中译英基础模型卡标注 CC BY 4.0，其余十个方向标注 Apache-2.0。请逐项查看 `base-README.md` 和转换模型说明 |
| `app/desktop/vendor/sentencepiece/` | [SentencePiece 0.2.3](https://github.com/google/sentencepiece) 用于英译韩的双词表切分 | Apache-2.0，原生组件另保留相应声明 |
| `rapid-runtime/` | [RapidOCR 3.10.0](https://pypi.org/project/rapidocr/3.10.0/)、[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)、[PP-OCRv6](https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx) 与 [ONNX Runtime DirectML](https://pypi.org/project/onnxruntime-directml/1.24.4/) | OCR 项目及所选模型的 Apache-2.0 声明、依赖来源和校验值见 `model-provenance.json`、`dependency-provenance.json` 及 RapidOCR 的 `MODEL_LICENSES.md` |
| `local-models/recognition-vlm/` | [PaddleOCR-VL-1.6](https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.6) 和 [llama.cpp](https://github.com/ggml-org/llama.cpp) | 模型使用 Apache-2.0，推理引擎使用 MIT。见目录内的 `manifest.json` 和许可证 |
| `local-voice-runtime/` | [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)、[ZipVoice-Distill](https://huggingface.co/k2-fsa/ZipVoice)、[Vocos](https://huggingface.co/charactr/vocos-mel-24khz) 与 [Supertonic 3](https://huggingface.co/Supertone/supertonic-3) | sherpa-onnx 和 ZipVoice 代码使用 Apache-2.0。**基于 Emilia 训练的 ZipVoice 预训练权重为 CC BY-NC，含非商业使用限制**。Vocos 为 MIT。Supertonic 3 权重使用 BigScience Open RAIL-M，含用途限制与再分发条件。详见各模型目录及 `notices/` |
| `local-voice-runtime/narrators/` | 以 [Kokoro 82M v1.1 zh](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh) 合成知夏、沉舟和远山的参考片段 | 上游模型标注 Apache-2.0。合成方法与模型来源见便携版 `narrators/SOURCE.md`。实际朗读所用模型另有许可 |
| `qwen-narrator/` | [Qwen3-TTS 1.7B Base](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base)、[GGUF 转换](https://huggingface.co/audio-cpp/audio.cpp-gguf/tree/260c7cdefe0c7508190235869deae079782dd5e4/Qwen3-TTS-12Hz-1.7B-Base-GGUF) 和音频推理程序 | 上游模型标注 Apache-2.0。见 `QWEN-BASE-NOTICE.txt`、`QWEN-LICENSE` 和 `runtime/LICENSE`。GPU 和系统运行库各有独立许可 |

感谢各项目维护者与贡献者。以上清单便于定位许可原文，涉及具体版本的使用或再分发时，请核对该版本的上游声明和随附文件。
