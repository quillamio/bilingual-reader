# External PDF backends and privacy

The export picker starts the selected document service. Zotero reading-mode export is the default choice. Selecting a cloud document service sends the entire original PDF.

## Local bridge
For PDF2zh, start the existing Zotero PDF2zh Server and choose **左右对照 · PDF2zh（本机）** from the reader’s PDF export menu. Bilingual Reader uses Zotero PDF2zh’s loopback URL and translation configuration, requests a translated-only PDF and pairs it with the original. Both documents must have the same page count. The optional authenticated bridge below remains supported for standalone PDF2zh-next installations.

For existing standalone bridge installations, use PDF2zh-next with its CLI configuration. The bridge reads the configuration path from `BR_PDF2ZH_CONFIG` and the authenticated loopback token from `BR_LOCALPDF_TOKEN`. The export reuses the URL and token previously saved in Bilingual Reader. The engine follows its own translation configuration, which may use a remote model. Cancelling an export stops Zotero from waiting for it.

## Cloud parsing
PaddleOCR uses the official AI Studio asynchronous API and a separate Access Token. It submits the PDF once, polls the existing job and downloads structured JSONL without the token. Page counts must match the source. Physical text bounds are used only when the OCR page viewport matches the original geometry. Other text can flow to a continuation sheet. Provider image links are ignored. [Official API documentation](https://www.paddleocr.ai/latest/en/version3.x/inference_deployment/serving/paddleocr_official_api/overview.html).

Doc2X official v2 preupload, signed PUT and status with v2/v3-2026; Mathpix v3 multipart, status and lines.json with App ID/App Key. Both map text to physical page numbers, not invented paragraph coordinates. PDF.js alignment and continuation rules apply. Mathpix requests improve_mathpix=false, not zero-retention guarantee. Both may charge. Keys stored in Zotero preferences. Docs: https://doc2x.noedgeai.com/help/en/api/doc2x-api-v2-pdf-interface.html and https://docs.mathpix.com/reference/post-v3-pdf.

## Text
SiliconFlow, OpenRouter and Google Cloud Basic v2: separate credential profiles, fixed official endpoints. Free model selection is not unlimited. Cloud billing/API must be enabled where required. Docs https://docs.siliconflow.cn/docs/api/chat-completions-post, https://openrouter.ai/docs, https://cloud.google.com/translate/docs/reference/rest/v2/translate.

## Doclingo
https://doclingo.ai/zh/doclingoApi confirms paid API; free website characters cannot be used. Public page does not expose the authenticated endpoint/request schema. Integration blocked pending official developer documentation; no guessed endpoint or private browser API.

## Diagnostics
Last 300 allowlisted in-memory events only. No manuscript text, URLs, file names, task IDs, keys or raw exceptions. View/refresh/clear in preferences; manually copy report. Raw upstream/Zotero logs outside this report are not certified sanitized. No telemetry upload.

2026-11-27: official Doclingo launch article links to https://doclingo.cn/en/doclingoApi/ApiDoc (redirects to doclingo.vip); both that route and the Chinese developer page could not be retrieved in the current verification. Obtain the authenticated documentation from the developer console or support@doclingo.ai before implementing any request. No guessed endpoints.
