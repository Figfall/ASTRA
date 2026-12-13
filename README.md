<div align="center">

<img src="resources/app/renderer/brand/astra-32.png" width="32" alt="">
<h1>ASTRA 星读</h1>
<p><strong>在同一本书里，自由切换阅读、听书和笔记。</strong></p>
<p>Windows x64　·　v2.16.0　·　Electron　·　<a href="LICENSE">MIT</a></p>
<p><a href="#从源码启动">从源码启动</a>　·　<a href="#试读一本书">阅读体验</a>　·　<a href="#功能与资源">可选资源</a>　·　<a href="#运行测试">测试结果</a></p>

</div>

ASTRA 是一款面向长篇阅读的 Windows 本地阅读器。你可以把电子书、扫描版 PDF 和漫画放进同一座书架，随时回到上次读到的地方。

只记得一句话，忘了在哪本书里读过？按 `Ctrl + Shift + F` 搜索书架正文，点一下结果就能回到原页。选中那句话写下想法，或从这里开始听书。

![ASTRA 星读书架，显示最近阅读的《潮汐手记》、六本示例 EPUB 和底部播放器](docs/shelf.png)

## 从源码启动

准备 Windows x64、[Node.js 24](https://nodejs.org/)、npm 和 `tar.exe`。在 PowerShell 中运行以下命令。如果已经[下载源码 ZIP](https://github.com/lscylyq/ASTRA/archive/refs/heads/main.zip) 并解压，直接在包含根目录 `package.json` 的文件夹里执行最后三行。

```powershell
git clone https://github.com/lscylyq/ASTRA.git
cd ASTRA
npm.cmd ci
npm.cmd run setup
npm.cmd start
```

首次运行需要联网。根目录依赖提供 Electron 45.3.4，首次启动时可能还会下载 Electron 运行程序。`setup` 安装应用依赖，准备 DjVu、RAR、CHM 和 PNG 组件，并下载、校验 PDF.js 和 Noto Sans SC。日常启动只需 `npm.cmd start`。

<details>
<summary>需要逐字节重建便携版使用的字体？</summary>

默认安装会获取上游的 Noto Sans SC。若要复现 2.16.0 便携版字体的字形布局表和构建元数据，请在完成 `setup` 后，使用独立的 Python 环境执行以下命令。脚本会校验生成文件的 SHA-256。

```powershell
python -m pip install fonttools==4.55.0 uharfbuzz==0.42.0
node scripts/fetch-assets.mjs --exact-font
```

</details>

## 试读一本书

第一次启动会看到空书架。拖入自己的 EPUB 或 PDF 即可开始。图中的书籍和文字是演示样本。

![《潮汐手记》阅读页，左侧为章节目录，右侧为正文，底部为翻页和朗读控件](docs/reader.png)

| 想做什么 | 试试这样操作 |
| --- | --- |
| 整理一批书 | `Ctrl + Shift + O` 选择文件夹，在预览里按书名或格式筛选，再导入。 |
| 找一句话 | `Ctrl + F` 查当前书，`Ctrl + Shift + F` 查书单、收藏或全库。扫描页需要先识别文字。 |
| 核对扫描页 | 在 PDF 中打开「原页对照」，并排查看原图和文字。`Ctrl + Shift + E` 打开文字提取工具，按页校对后导出 TXT 或 Markdown。 |
| 记下读后感 | 选中文字后按 `Ctrl + Alt + N` 写笔记。`Ctrl + Shift + N` 打开笔记本，点摘录返回原文，也可以筛选后导出 Markdown。 |
| 接着听 | 点击底栏选择朗读声音，按 `Ctrl + Space` 播放或暂停。中文排版中可判定为同句的跨行词会连读，高亮跟随整句。 |

还支持 TXT、Markdown、HTML、DOC/DOCX、MOBI、AZW3、FB2、CBZ/CBR、DjVu、CHM 和 ZIP/RAR 合集等。详见[格式列表](resources/app/renderer/document-formats.mjs)。按 `F1` 查看快捷键。

## 功能与资源

基础阅读、书架、搜索和笔记可在本机使用。`npm.cmd run setup` 只准备阅读所需的依赖和资源。**仓库不包含个人书库、大型模型、语音参考录音或完整便携版。**

| 功能 | 使用条件 |
| --- | --- |
| 朗读 | 可使用 Windows 已安装的系统语音。沉浸普通话女声、知夏、沉舟、远山依赖匹配的本地语音运行时、模型和参考素材。 |
| 扫描识别 | Windows OCR 取决于系统语言组件。RapidOCR 和 PaddleOCR 需要对应的运行时或模型。 |
| 离线翻译 | 需要相应语言对的模型、分词器及校验清单。 |
| Azure 语音 | 需自行配置服务。使用时会把待朗读文字发送到所选区域的 Azure 语音服务。 |

已有匹配资源时，按便携版结构放在 `resources/` 下，与 `app/` 同级。相关目录包括 `local-models/`、`rapid-runtime/`、`local-voice-runtime/` 和 `qwen-narrator/`。各资源的许可和版本要求独立于主程序。

源码版默认使用项目下的 `data/` 保存本地阅读数据。迁移前请在「设置 → 备份与恢复」导出备份，并单独保留原书。备份包含阅读记录，原书仍需通过文件路径访问。

## 运行测试

完成安装后，在仓库根目录运行 `npm.cmd test`。以下是 2.16.0 在 Windows 上的两次实测结果。

| 测试环境 | 用例 | 通过 | 条件跳过 | 失败 |
| --- | ---: | ---: | ---: | ---: |
| 公开源码，按上述步骤安装 | 477 | 451 | 26 | 0 |
| 配套运行时、模型和测试文档齐全 | 477 | 477 | 0 | 0 |

缺少外置资源时，相关集成测试会注明跳过原因。翻译进程的并发、取消、崩溃恢复和文件损坏检测仍会用合成数据运行。

## 项目结构

| 目录 | 从这里了解 |
| --- | --- |
| [desktop](resources/app/desktop) | Electron 主进程、本地文件访问、OCR、语音与翻译任务 |
| [renderer](resources/app/renderer) | 书架、文档解析、排版、检索、笔记与播放控件 |
| [tests](resources/app/tests) | 文档兼容性、阅读交互和后台任务的回归测试 |
| [scripts](scripts) | 开发启动入口、依赖准备与资源校验 |

遇到问题时，欢迎在 [Issues](https://github.com/lscylyq/ASTRA/issues) 中附上版本、文件格式、复现步骤和预期结果。请用最小示例替代私人书籍，提交截图或日志前请遮去路径和密钥。

## 许可

Copyright © 2026 [lscylyq](https://github.com/lscylyq)。ASTRA 原创代码采用 [MIT 许可证](LICENSE)，允许修改、商用和再分发，请在副本或实质性部分中保留版权与许可声明。

第三方库、字体与模型分别适用各自的许可。依赖中包括 GPL v2 的 DjVu.js 库、LGPL 的 CHM 组件和使用 UnRAR 解压代码的浏览器组件。重新分发时请查阅[第三方说明](CREDITS.md)及各组件附带的许可文件。
