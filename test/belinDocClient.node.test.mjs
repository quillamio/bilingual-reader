import test from "node:test";
import assert from "node:assert/strict";
import { PDFExportQueue } from "../src/pdfExportQueue.ts";
import { PDFExportTask, PDFExportCancelledError } from "../src/pdfExportTask.ts";
import { translateBelinPDF, belinData, belinDownloadURL, signedBelinURL, outputType, checkBelinPDF } from "../src/belinDocClient.ts";
const bytes = new TextEncoder().encode("%PDF-1.7\nsample\n%%EOF\n");
const wrap=data=>({code:"200",data});
function fixture({status=3,confirm=true,malformed=false,missingBatch=false,signed=false,encodedName,duplicate=false,concurrenceTask}={}) {
  const calls=[];
  let fileName;
  const request=async(method,url,headers,body,type)=>{
    calls.push({method,url,headers,body,type});
    if(method==="PUT") {
      assert.deepEqual(headers,signed ? {"Content-Disposition":"attachment; filename*=UTF-8''"+fileName} : {});
      return "";
    }
    if(method==="GET") {assert.deepEqual(headers,{});return malformed?new TextEncoder().encode("HTML error").buffer:bytes.buffer;}
    assert.equal(headers["X-Api-Key"],"ft_test");
    if(url.endsWith("getModelList"))return wrap([{version:"mock-model",coefficient:1}]);
    if(url.endsWith("getMyWalletInfo"))return wrap({translateQuota:100,totalFreeTranslateQuota:500,useFreeTranslateQuota:25});
    if(url.endsWith("getMySubscriptionInfo"))return wrap({uploadFileSize:30,concurrenceTask});
    if(url.endsWith("batchPresignedUploadUrl")) {
      [fileName]=JSON.parse(body).fileNameList;
      const query=signed ? "X-Amz-SignedHeaders=content-disposition%3Bhost" : "sig=secret";
      return wrap([{objectKey:"object",storageType:1,encodeFileName:encodedName ?? fileName,
        persignedUploadUrl:"https://example.s3.amazonaws.com/input?"+query}]);
    }
    if(url.endsWith("isOcr"))return wrap({isOcr:1,isDoubleDeck:0});
    if(url.endsWith("batchSubmitTranslateTask"))return wrap(missingBatch ? null : {batchNo:"batch"});
    if(url.endsWith("searchTranslateFileByBatchNo"))return wrap([{batchNo:"batch",sourceFileName:fileName,status,translateOrderNo:"order"}]);
    if(url.endsWith("searchTranslateFilePage")) {
      assert.equal(JSON.parse(body).sourceFileName,fileName);
      const row={batchNo:null,sourceFileName:fileName,status,translateOrderNo:"order"};
      return wrap({records:[row, duplicate ? row : {...row,sourceFileName:"unrelated.pdf"}]});
    }
    if(url.endsWith("getTranslateS3DownloadUrl"))return 'event:[PROCESS]\ndata:\n\nevent:[DONE]\ndata:{"translateOrderNo":"order","url":"https://example.s3.amazonaws.com/output?sig=secret"}\n\n';
    throw Error("unexpected endpoint");
  };
  return {calls,request,options:{key:"ft_test",model:"mock-model",layout:"side-by-side",ocr:"auto",check:()=>{},wait:async()=>{},maxPolls:2,confirmSubmit:info=>{assert.equal(info.freePages,475);assert.equal(info.ocr,true);return confirm;}}};
}
test("full official sequence, correct OCR/math and side-by-side type; no key on storage",async()=>{
 const f=fixture();assert.deepEqual(await translateBelinPDF(f.request,bytes,f.options),bytes);
 const submits=f.calls.filter(x=>x.url.endsWith("batchSubmitTranslateTask"));assert.equal(submits.length,1);
 const data=JSON.parse(submits[0].body);assert.equal(data.isMath,1);assert.equal(data.isOcr,1);assert.match(data.fileList[0].fileName,/^document-[a-z0-9]+-[a-z0-9]*\.pdf$/);
 assert.equal(JSON.parse(f.calls.find(x=>x.url.endsWith("getTranslateS3DownloadUrl")).body).urlType,3);
 assert.equal(outputType("stacked"),4);assert.equal(outputType("translation"),2);
});
test("submission refusal does not spend translation quota",async()=>{const f=fixture({confirm:false});assert.equal(await translateBelinPDF(f.request,bytes,f.options),undefined);assert.ok(!f.calls.some(x=>x.url.endsWith("batchSubmitTranslateTask")));});
test("failed or exhausted polling does not resubmit",async()=>{for(const status of [4,5,2]){const f=fixture({status});await assert.rejects(translateBelinPDF(f.request,bytes,f.options));assert.equal(f.calls.filter(x=>x.url.endsWith("batchSubmitTranslateTask")).length,1);}});
test("business auth errors sanitized",()=>{assert.throws(()=>belinData({code:"30306",msg:"secret"}),e=>e.message.includes("30306")&&!e.message.includes("secret"));});
test("SSE refuses missing DONE, wrong order and untrusted storage",()=>{assert.throws(()=>belinDownloadURL("event:[PROCESS]\ndata:{}", "order"));assert.throws(()=>belinDownloadURL('event:[DONE]\ndata:{"translateOrderNo":"other","url":"https://example.s3.amazonaws.com/a"}',"order"));for(const u of ["http://a.amazonaws.com/a","https://amazonaws.com.evil.test/a","https://127.0.0.1/a","https://user:pass@a.amazonaws.com/a"])assert.throws(()=>signedBelinURL(u));});
test("non-PDF downloads rejected",async()=>{const f=fixture({malformed:true});await assert.rejects(translateBelinPDF(f.request,bytes,f.options),/完整 PDF/);assert.throws(()=>checkBelinPDF(bytes.slice(0,-6)));});
test("invalid key and cancellation prevent all requests",async()=>{const f=fixture();await assert.rejects(translateBelinPDF(f.request,bytes,{...f.options,key:""}));await assert.rejects(translateBelinPDF(f.request,bytes,{...f.options,check:()=>{throw Error("cancelled");}}));assert.equal(f.calls.length,0);});

test("malicious signed URL never receives the source PDF or API key",async()=>{
 const f=fixture();let writes=0;
 const request=async(method,url,headers,body,type)=>{
   if(method==="PUT")writes++;
   if(url.endsWith("batchPresignedUploadUrl"))return wrap([{objectKey:"x",storageType:1,persignedUploadUrl:"https://evil.example/upload"}]);
   return f.request(method,url,headers,body,type);
 };
 await assert.rejects(translateBelinPDF(request,bytes,f.options),/存储地址/);assert.equal(writes,0);
});


test("sends BelinDoc's signed S3 disposition without sending the API key",async()=>{
  const f=fixture({signed:true});
  assert.deepEqual(await translateBelinPDF(f.request,bytes,f.options),bytes);
  const invalid=fixture({signed:true,encodedName:"file\r\nX-Injection:true"});
  await assert.rejects(translateBelinPDF(invalid.request,bytes,invalid.options),/编码文件名/);
  assert.ok(!invalid.calls.some(call=>call.method==="PUT"));
});

test("recovers a batchless job by unique synthetic name without a second submission",async()=>{
  const f=fixture({missingBatch:true});
  assert.deepEqual(await translateBelinPDF(f.request,bytes,f.options),bytes);
  assert.equal(f.calls.filter(call=>call.url.endsWith("batchSubmitTranslateTask")).length,1);
  const ambiguous=fixture({missingBatch:true,duplicate:true});
  await assert.rejects(translateBelinPDF(ambiguous.request,bytes,ambiguous.options),/不匹配的文档任务/);
  assert.ok(!ambiguous.calls.some(call=>call.method==="GET"));
});

test("accepts only the observed BelinDoc CloudFront distribution for downloads",()=>{
  const url="https://dvsc0lrgzfinw.cloudfront.net/test.pdf";
  assert.equal(signedBelinURL(url,"download"),url);
  assert.throws(()=>signedBelinURL(url));
  assert.throws(()=>signedBelinURL("https://another.cloudfront.net/test.pdf","download"));
});

test("independent exporters overlap and a cancelled queue entry never starts", async () => {
  const cloud = new PDFExportQueue();
  const other = new PDFExportQueue();
  const events = [];
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const cancelled = new PDFExportTask();
  const a = cloud.run(2, undefined, () => assert.fail(), async () => { events.push("a"); return first.promise; });
  const b = cloud.run(2, undefined, () => assert.fail(), async () => { events.push("b"); return second.promise; });
  const c = cloud.run(2, cancelled, () => events.push("queued"), async () => assert.fail("Cancelled task started"));
  const d = other.run(1, undefined, () => assert.fail(), async () => { events.push("different provider"); });
  await d;
  assert.deepEqual(events, ["queued", "a", "b", "different provider"]);
  cancelled.cancel();
  await assert.rejects(c, PDFExportCancelledError);
  first.resolve();
  second.resolve();
  await Promise.all([a, b]);
  assert.equal(await cloud.run(2, undefined, () => assert.fail(), async () => 123), 123);
});

test("BelinDoc uses the advertised account limit and acquires a separate submit slot", async () => {
  for (const [advertised, expected] of [[2, 2], [10, 3], [undefined, 1]]) {
    const f = fixture({ concurrenceTask: advertised });
    const gates = [];
    const result = await translateBelinPDF(f.request, bytes, {
      ...f.options,
      runJob: async (limit, work) => {
        assert.equal(limit, expected);
        assert.ok(!f.calls.some(call => call.method === "PUT"));
        gates.push("cloud");
        return work();
      },
      submit: async work => {
        assert.equal(f.calls.filter(call => call.method === "PUT").length, 1);
        assert.ok(!f.calls.some(call => call.url.endsWith("batchSubmitTranslateTask")));
        gates.push("submit");
        return work();
      },
    });
    assert.deepEqual(gates, ["cloud", "submit"]);
    assert.deepEqual(result, bytes);
  }
});
