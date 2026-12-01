import assert from "node:assert/strict";
import test from "node:test";
import { normalizePaddleOCR } from "../src/pdfCloudModel.ts";
import { parsePaddleJSONL, parsePaddleOCR } from "../src/paddleOCRClient.ts";

const ocrText = "A garden after the rain";
const prunedResult = {
  width: 1200, height: 1600,
  parsing_res_list: [
    { block_label: "paragraph_title", block_content: ocrText, block_bbox: [130, 150, 700, 210] },
    { block_label: "image", block_content: "remote image", block_bbox: [130, 520, 260, 640] },
  ],
};
const markdown = { text: "## " + ocrText };
const result = JSON.stringify({ result: { layoutParsingResults: [{ markdown, prunedResult }] } });
const pdf = new TextEncoder().encode("%PDF-1.4");
const control = { check() {}, async wait() {}, maxPolls: 3 };
const base = { source: "pdfjs", warnings:[], pages:[{ index:0, width:600, height:800, blocks:[] }] };
const jobs = "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs";
const download = "https://paddleocr-store-4.bj.bcebos.com/result.jsonl?signature=mock";

test("uploads one multipart PDF, polls the official API and downloads JSONL without the token", async () => {
  const calls = [];
  const progress = [];
  const request = async (method, url, headers, body, format) => {
    calls.push(method + " " + url);
    if (method === "POST") {
      assert.equal(url, jobs);
      assert.match(headers["Content-Type"], /^multipart\/form-data; boundary=/);
      assert.equal(headers.Authorization, "Bearer synthetic-token");
      const multipart = new TextDecoder().decode(body);
      assert.match(multipart, /name="file"; filename="document.pdf"/);
      assert.match(multipart, /PaddleOCR-VL-1.6/);
      assert.match(multipart, /%PDF-1.4/);
      return { code:0, data:{ jobId:"job-1" } };
    }
    if (url === jobs + "/job-1") {
      assert.equal(headers.Authorization, "Bearer synthetic-token");
      return { code:0, data:calls.length === 2 ? {state:"running",extractProgress:{totalPages:1,extractedPages:0}} : {state:"done",resultUrl:{jsonUrl:download}} };
    }
    assert.equal(url, download);
    assert.deepEqual(headers, {});
    assert.equal(format, "text");
    return result;
  };
  const parsed = await parsePaddleOCR(request,pdf,"synthetic-token","PaddleOCR-VL-1.6",1,{
    ...control, progress: (...args) => progress.push(args),
  });
  assert.deepEqual(progress, [["正在上传原始 PDF…"], ["云端 OCR 解析", 0, 1], ["正在下载 OCR 结果…"]]);
  assert.equal(calls.filter(call=>call.startsWith("POST")).length,1);
  const document = normalizePaddleOCR(base,parsed);
  const [text] = document.pages[0].blocks;
  assert.equal(document.pages[0].blocks.length,1);
  assert.equal(text.type,"heading");
  assert.deepEqual(text.lineRects,[{left:65,bottom:695,right:350,top:725}]);
});

test("rejects truncated or extra pages, and drops untrustworthy page geometry", () => {
  assert.throws(()=>parsePaddleJSONL(result,2),/分页/);
  assert.throws(()=>parsePaddleJSONL(result+"\n"+result,1),/分页/);
  assert.throws(()=>parsePaddleJSONL("{",1),/分页/);
  const rows = parsePaddleJSONL(result,1);
  const document = normalizePaddleOCR(base,[{...rows[0],height:800}]);
  assert.equal(document.pages[0].blocks[0].text,ocrText);
  assert.equal(document.pages[0].blocks[0].lineRects,undefined);
});

test("stops on an untrusted storage host without fetching it", async () => {
  let count=0;
  const request = async (method) => {
    count++;
    return {code:0,data:method==="POST"?{jobId:"job-1"}:{state:"done",resultUrl:{jsonUrl:"https://bcebos.com.evil.test/file"}}};
  };
  await assert.rejects(parsePaddleOCR(request,pdf,"test","PaddleOCR-VL-1.6",1,control),/未经允许/);
  assert.equal(count,2);
});

test("cancellation before upload prevents all PaddleOCR traffic", async () => {
  await assert.rejects(parsePaddleOCR(async () => assert.fail("unexpected request"),pdf,"test","PaddleOCR-VL-1.6",1,
    {...control,check(){throw new Error("cancelled");}}),/cancelled/);
});
