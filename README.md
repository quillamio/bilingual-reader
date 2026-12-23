<p align="center">
  <img src="addon/content/icons/mahjong-red-dragon.svg" width="96" alt="Bilingual Reader" />
</p>

# Bilingual Reader

**Zotero段内中英对照翻译**

在 Zotero 10 和 11 的 PDF 阅读模式中读取结构化段落，将英文原文与中文译文按段落连续显示，适合论文精读。Zotero 标记的图表区域加载失败时，会在滚动到附近后尝试从原 PDF 本地补绘。

> 本插件由 GPT 编写。

## 翻译与阅读样式

- 免费服务的段落前台预算为 30 秒。段落超时后，阅读器继续处理其他段落，稍后按剩余预算补译一次。付费服务和 Ollama 使用单独配置的请求超时。
- 滚动时，优先处理尚未启动的可见段落。长段落会缓存通过校验的分块。内置 Bing 可对短段落使用原生批量接口。
- 阅读器会显示排队、切换引擎、分块和补译进度。失败后可以点击「重试本段」。
- Zotero 设置 → 中英对照 → 译文样式提供 11 种预设。字体、字号、颜色、行距和间距可实时预览并更新当前阅读器。阅读模式和 MinerU 回退面板共用样式。
- 「复制翻译诊断」可复制限流状态、请求耗时及缓存统计，便于提交问题。

![Zotero 译文样式设置](docs/translation-appearance.png)

本机 Zotero 10.0.10 用内置 Bing 对照了 5 篇开放获取论文的 30 个正文段落。冷缓存下，五组样本合计耗时由 17.74 秒降至 12.95 秒（减少 27%），通过校验的译文均为 28 段。测试只启用了 Bing 网络请求，范围为论文摘段。

## 0.6.1 新功能

- 阅读模式里的图表加载失败时，从原 PDF 按坐标在本机补绘。
- 🖨️ 可导出 Zotero 阅读模式上下对照，或选择 BelinDoc、PaddleOCR、PDF2zh 生成左右对照。PDF 自动保存到文献主条目。
- Zotero 阅读模式不可用时，可用已配置的 MinerU 接替解析。上传原 PDF 前会征求确认。
- 保留 Translate for Zotero 为默认引擎，沿用已保存的选择。新增独立服务配置、智谱 GLM-4.7-Flash，以及引擎旁的连接测试结果。
- 默认并发 4、请求启动间隔 100 毫秒。免费引擎按服务限流，导出时可点击圆形进度按钮停止。

最新版可从 [GitHub Releases](https://github.com/quillamio/bilingual-reader/releases/latest) 下载。

## 主要功能

- 🀄 一键开启 / 关闭 Zotero 原有阅读模式的段落中英对照。
- **MinerU 阅读回退**：Zotero 阅读模式打不开或没有正文时，可以确认上传原 PDF 至 MinerU，继续上下双语阅读。
- **双语 PDF 导出**：默认上下对照。左右对照可选择 BelinDoc、PaddleOCR 或本机 PDF2zh。
- 默认使用 **Translate for Zotero** 当前配置的翻译服务。也可选内置 Google 翻译（免 API Key）、Bing、Ollama 等引擎。
- 可选 **Ollama** 本地或云端模型。
- 自动缓存已完成译文，默认最多 1500 段，可调整段数。
- 支持短段落合并、受控并发、请求节流、超时与连续失败暂停。
- 翻译范围默认选「翻译非参考文献段落」，跳过末尾一页和 Zotero 标记的参考文献，单页 PDF 仍翻译正文。选「翻译所有页面」则纳入末页和参考文献。
- 🔄 可取消当前任务并按最新设置重新翻译。
- 🖨️ 可尝试将当前双语阅读结果导出为 PDF，并添加为当前文献的 Zotero 附件。

## 环境

- Zotero 10.x / 11.x
- macOS 为主要测试平台
- 默认引擎需要安装并启用 [Translate for Zotero](https://github.com/windingwind/zotero-pdf-translate)。内置 Google 和 Bing 可独立使用。

## 安装

从本仓库 **Releases** 下载最新版 `.xpi` 文件，然后在 Zotero 中：

```text
工具 → 插件 → 右上角齿轮 → 从文件安装插件
```

安装后如有提示，请重启 Zotero。

## 使用

1. 在 Zotero 10 或 11 中打开英文 PDF。
2. 点击阅读器顶部 **🀄**。
3. 等待 Zotero 生成阅读模式结构化文本。
4. 中文译文会显示在对应英文段落下方。
5. 点击 **🔄** 可重新调度翻译。
6. 点击 **🖨️** 选择本次导出。**上下对照** 使用 Zotero 阅读模式中的原文、译文和图表。**左右对照** 可选 BelinDoc、PaddleOCR 或本机 PDF2zh。云端服务首次使用需填写凭据。生成的 PDF 自动添加到当前文献主条目。

可以配置：

- 内置统一翻译引擎管理：各服务独立密钥、模型、端点、领域及测试；
- 兼容 Translate for Zotero / Ollama；
- 翻译范围与非参考文献模式跳过的末尾页数；
- 最大并发请求；
- 请求启动间隔；
- 单次请求最大字符数；
- 单次合并段落数；
- 请求超时；
- 连续失败后暂停；
- 翻译缓存段数和段落级断点续传。

## 内置翻译引擎设置

在 Zotero 设置 → 中英对照 → 翻译后端，选择所需服务。免费服务可直接使用；需要 API Key 的服务必须填写各自的有效凭据。模型和端点各自配置。免费引擎失败后会自动尝试其他免费服务，相关服务会收到待翻译段落。Translate for Zotero 使用其当前翻译服务，使用 Google 或 Bing 时会尝试合并短段落并逐段校验。翻译后端下方默认开启免费网页引擎轮替。每个服务保持单并发，Google 两个入口共用限流。

**医学论文翻译建议**：优先测试 Google 以获得无需密钥的基本体验；专业医学术语可选择有道智云的“medicine”领域，或按需使用 Qwen-MT、Gemini、Claude 等服务，但应在论文关键结论、剂量、统计学方向等处人工核对。任何在线翻译都会将待翻译段落传输到外部服务，处理未发表或敏感资料时建议优先使用本地 Ollama / LibreTranslate / NLLB。

“测试此服务”会向该服务发送短句，可能产生 API 费用，不会自动测试所有服务。免费网页接口、签名 API、第三方兼容端点可能随时间改变，不保证运行时持续可用。

## PDF 解析与导出（预览版）

默认使用 Translate for Zotero 在原生阅读模式显示上下译文。导出上下对照时，插件为打印重新排版，并从原始 PDF 补渲染尚未载入的图表。阅读器工具栏显示每篇文献的导出进度。多篇文献可在不同标签页并行导出，PaddleOCR 在插件内最多同时运行两篇，BelinDoc 以账户额度为准且插件内最多同时运行三篇。超出并行上限的任务自动排队。

PDF 合并后重新读取校验总页数，导入 Zotero 为新附件；不覆盖原文件。CI 包含真实打印样本的独立渲染检查。

## 内置翻译服务的注意事项

- Google 与 Bing 免密钥方案通过非官方网页翻译端点联网请求，**不是官方的有服务等级保证的 API**；可能受服务规则、网络地区、速率限制或端点调整影响。不能保证无限量或永久可用。
- 各服务保持单请求并发。Google 最短请求间隔为 750 毫秒，Bing 为 250 毫秒。可在设置中调大请求间隔。
- 文献正文会发送给所选择的在线翻译服务。敏感、未发表或受限制的数据请使用本地 Ollama 并自行核对隐私要求。
- 升级会保留已保存的翻译引擎。没有保存引擎选择时，默认使用 Translate for Zotero。
- 内置段落引擎覆盖免费、商业 API、自托管三类。各厂商的账户、付费额度、官方 API 授权及实际可用性仍由厂商决定。
- 部分词典（Cambridge、Collins、Bing Dict 等）只接受单词，不适合论文全文段落翻译，故不提供段落模式。Pot 只显示外部弹窗而不会返回译文。CNKI 和 Iciba 网页加密适配已集成，但服务可能触发人工验证或改变反爬参数，因此需要单独进行真实可用性测试。
- API Key 分服务保存在本地 Zotero 偏好配置中，不是 macOS 钥匙串加密存储；不要共享配置文件。更换密钥或模型会自动变更缓存命名空间。
- 语言方向当前固定为英文到简体中文；部分厂商对中英文语言代码的定义不同，适配层分别转换。

## 当前限制

- 目前主要面向英文 → 简体中文。
- 表格暂不逐单元格翻译。
- 数学公式不会作为普通文本翻译。
- PDF.js 无内置 OCR；扫描版可选择支持 OCR 的云服务，仍需人工校对。
- Zotero 阅读模式属于内部实现，后续 Zotero 更新可能需要重新适配。

## 图标

插件图标使用 Google Noto Emoji 的麻将红中图标，并本地打包到插件中，避免运行时依赖外部网络。

视觉来源：
https://images.emojiterra.com/google/noto-emoji/unicode-17.0/color/svg/1f004.svg

上游图形：
https://github.com/googlefonts/noto-emoji/blob/main/svg/emoji_u1f004.svg

Noto Emoji 图形资源采用 Apache License 2.0。

## 开发

```bash
npm install
npm run build
npm run test
```

## 许可证

AGPL-3.0-or-later。Google / Bing 与其余服务适配器参考并改编自
[windingwind/zotero-pdf-translate](https://github.com/windingwind/zotero-pdf-translate)
的 `src/modules/services/`（AGPL-3.0）。相关实现文件顶部保留来源与许可声明。

## 致谢 / Acknowledgments

- [Bob](https://github.com/ripperhe/Bob)：参考产品的多服务选择与 OCR 交互；Bob 并非开源软件，本项目未复用其代码。
- [Easydict](https://github.com/tisfeng/Easydict)（GPL-3.0）：参考多服务独立配置及开箱即用的体验；本次未复制代码。
- [Translate for Zotero](https://github.com/windingwind/zotero-pdf-translate)（AGPL-3.0）及贡献者提供了本版参考和改编的服务适配器，来源在相应源码文件中注明。
- [ReadIN 译读](https://github.com/phoenix8701-ctrl/readin-yidu)（AGPL-3.0）：参考整页双语阅读及回存 Zotero 的交互；本次未复制代码。
- [Zotero Figure](https://github.com/MuiseDestiny/zotero-figure) 提供了从原 PDF 按区域裁图和按需渲染的设计参考。
- [Zotero Interlinear](https://github.com/Muanyan-mjq/zotero-interlinear) 与 [ChanceZhangcr 的 Bilingual Reader](https://github.com/ChanceZhangcr/zotero-bilingual-reader) 提供了阅读模式重排、左右配对与可搜索 PDF 导出的设计参考。
- [Zotero PDF2zh（guaguastandup 及贡献者）](https://github.com/guaguastandup/zotero-pdf2zh)（AGPL-3.0）：本机左右对照导出可复用其 Server、翻译引擎和语言设置。
- [PDFMathTranslate-next](https://github.com/PDFMathTranslate/PDFMathTranslate-next) 与 [BabelDOC](https://github.com/funstory-ai/BabelDOC)：曾为 Zotero PDF2zh 集成提供排版翻译引擎。BabelDOC 的按页按块处理中间结构为本版导出覆盖检查提供了设计参考。
- [Zotero 的 Make It Red 示例](https://github.com/zotero/make-it-red) 提供了插件启动代码的基础。
- [Google Noto Emoji](https://github.com/googlefonts/noto-emoji)（Apache-2.0）提供了麻将红中图标。
- [pdf-lib](https://github.com/Hopding/pdf-lib)（MIT）：实际打包依赖，用于嵌入原始 PDF 页面；相关第三方许可证见 addon/content/licenses/pdf-export-dependencies.txt。

### 左右对照直接生成（实验性）

PaddleOCR 左右对照导出优先使用 pdf-lib 和 @pdf-lib/fontkit 直接写入可检索的中文文字对象，缺字或生成失败时逐页回退到兼容打印。左侧嵌入原始 PDF 页面。右侧在页面图像上放入可检索译文，无法安全放回原位的译文排到续页。

构建时通过 `npm run prepare:pdf-font` 获取固定提交的 [Noto Sans CJK SC](https://github.com/notofonts/noto-cjk/tree/523d033d6cb47f4a80c58a35753646f5c3608a78)（SIL Open Font License 1.1），校验原始 Git blob 哈希，并将字体和许可证随 XPI 打包。排版使用安装包内的字体。感谢 Noto CJK、[pdf-lib](https://github.com/Hopding/pdf-lib) 及 [@pdf-lib/fontkit](https://github.com/Hopding/fontkit) 项目。字体原始授权见插件内 fonts/OFL-NotoCJK.txt。

### BelinDoc 云端整篇导出（实验性）
在插件设置填入 [BelinDoc API Key](https://belindoc.com/docs)，点击 **🖨️** 后选择「左右对照 · BelinDoc」。插件自动选择模型并检测 OCR。选择导出后提交一次任务，下载译文并按页与原始 PDF 左右配对。服务使用账户额度和官方水印规则，当前插件限制为 30 MB。

### 新增本地与云端后端（实验性）
详见 [安装、配置及隐私说明](docs/external-backends.md)。BabelDOC/PDF2zh-next 需自行安装并启动本机桥接；PaddleOCR、Doc2X、Mathpix 为云端解析；SiliconFlow、OpenRouter、Google Cloud 为独立段落翻译服务。Doclingo 官方接口文档待取得，未伪造协议。上述服务不保证免费。

### PaddleOCR 扫描件解析

在插件设置填入 PaddleOCR Access Token，点击 **🖨️** 后选择「左右对照 · PaddleOCR」。插件使用 PaddleOCR-VL-1.6 识别原始 PDF，再用当前翻译引擎生成译文。可用的 OCR 文字框用于定位右侧译文，其余译文排到续页。详见 [PaddleOCR 官方 API](https://www.paddleocr.ai/latest/en/version3.x/inference_deployment/serving/paddleocr_official_api/overview.html)。

### 第三方来源补充
- [zotero-fulltext-pdf-translate](https://github.com/coderirse/zotero-fulltext-pdf-translate)：参考其阅读器外独立运行全文引擎、左右并排和挂回 Zotero 附件的流程。
- [BabelDOC](https://github.com/funstory-ai/BabelDOC) 与 [PDFMathTranslate-next](https://github.com/PDFMathTranslate/PDFMathTranslate-next)：AGPL-3.0，上游独立 CLI，不随插件分发其 Python 源码或模型权重；桥接按公开 CLI 文档自行实现。
- [zotero-interlinear](https://github.com/Muanyan-mjq/zotero-interlinear)（AGPL-3.0-or-later）与 [zotero-bilingual-reader](https://github.com/ChanceZhangcr/zotero-bilingual-reader)（MIT）：参考容灾和导出架构，未直接复制其实现。
- [Bob](https://github.com/ripperhe/Bob) 与 [Easydict](https://github.com/tisfeng/Easydict)：翻译工具设计参考，本批次未复制源码。
- PaddleOCR、Doc2X、Mathpix、SiliconFlow、OpenRouter、Google Cloud、BelinDoc：通过公开 API 协议独立实现，不表示获得其专有软件的再分发许可；使用受各服务条款约束。
- @pdf-lib/fontkit（MIT）、Noto Sans CJK SC（SIL OFL 1.1）：字体依赖及许可证按构建分发。诊断报告不自动上传。

字体兼容性回归：第8项实测发现 CFF/OTF 子集可提取但在 MuPDF 中无可见中文字形；构建改用同一固定上游提交的 Noto Sans SC TrueType 变体，保留原有中文可见性检查，待 CI 验证。Fontkit 上游 MIT 授权全文已补入 addon/content/licenses/pdf-export-dependencies.txt。

### 字形子集兼容性修复
旧版 @pdf-lib/fontkit 的 CJK 子集生成在实际 PDF 中导致可检索但不可见的字符（OTF/TTF 均已复现）。引入 [notofu](https://github.com/Ax1zz/notofu/tree/123ebf7d53b194f16c477e73a50a67bea0b5c0fc) 的纯 TrueType 子集核心（MIT，固定提交，仅五个源码文件，本地改动仅导入扩展名及来源声明），先生成有效字体子集再通过 pdf-lib subset:false 嵌入。字体子集采用 BilingualReaderCJK 名称；Noto 原字体 OFL 授权仍适用。notofu 原始 MIT 授权见 addon/content/licenses/notofu.txt。保留真实字形像素和续页验收，不以文字提取替代可见性。

兼容打印路径也内嵌同源中文 TrueType 子集，使用本地 HTML data: 字体，不依赖操作系统安装中文字体，不联网。超出字体覆盖的符号仍由 Gecko 系统字体回退；继续检查真实中文可检索性及像素。
