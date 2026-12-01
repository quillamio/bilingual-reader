import { assert } from "chai";
import { PDFDocument } from "pdf-lib";
import { exportBilingualPDF } from "../src/readerUI";
import { exportBelinDoc } from "../src/belinDocExport";
import { readPDFFile, writePDFFile } from "../src/pdfVectorExport";

describe("BelinDoc export", function () {
  this.timeout(30000);
  for (const layout of ["side-by-side", "stacked"] as const) {
    it("recovers and attaches the " + layout + " PDF without a batch number", async () => {
      const parent = new Zotero.Item("document");
      parent.setField("title", "Synthetic BelinDoc export");
      await parent.saveTx();
      const source = Zotero.getTempDirectory();
      source.append("belin-zotero-" + layout + ".pdf");
      const win = Zotero.getMainWindow();
      const originalGet = Zotero.Prefs.get;
      const originalRequest = Zotero.HTTP.request;
      const originalFetch = win.fetch;
      const input = "https://belindoc.s3.ap-southeast-1.amazonaws.com/input?X-Amz-SignedHeaders=content-disposition%3Bhost";
      const output = "https://dvsc0lrgzfinw.cloudfront.net/result.pdf?signature=synthetic";
      try {
        const original = await PDFDocument.create(), translated = await PDFDocument.create();
        original.addPage([612,792]).drawText("Synthetic source page");
        translated.addPage([612,792]).drawText("Synthetic translated output");
        const [sourceBytes, translatedBytes] = await Promise.all([original.save(), translated.save()]);
        await writePDFFile(source, sourceBytes);
        const item = await Zotero.Attachments.importFromFile({ file:source, parentItemID:parent.id });
        const prefs: Record<string,string> = {
          "belindoc.key":"ft_synthetic", "belindoc.model":"mock",
          "belindoc.ocr":"off", "belindoc.layout":"side-by-side",
        };
        let submitted = 0, uploaded = 0, confirmations = 0, filename = "";
        Zotero.Prefs.get = ((name:string, global?:boolean) =>
          prefs[name.replace(/^extensions\.zotero\.bilingualreader\./u,"")] ??
          originalGet.call(Zotero.Prefs,name,global)) as typeof originalGet;
        Zotero.HTTP.request = (async (method:string, url:string, options:any) => {
          assert.equal(method,"POST");
          assert.ok(url.startsWith("https://belindoc.com/api/external/"));
          assert.equal(options.headers["X-Api-Key"],"ft_synthetic");
          const payload = JSON.parse(options.body);
          const endpoint = url.split("/").pop();
          let data: unknown;
          switch(endpoint) {
            case "getModelList": data = [{version:"another-standard",coefficient:1}, {version:"Gemini-2.5-Flash",coefficient:1}]; break;
              case "getMySubscriptionInfo": data = {uploadFileSize:30}; break;
            case "batchPresignedUploadUrl":
              [filename] = payload.fileNameList;
              data = [{objectKey:"synthetic",encodeFileName:filename,persignedUploadUrl:input,storageType:1}];
              break;
            case "isOcr":
              assert.equal(payload.storageType, 1);
              data = {isOcr: layout === "stacked" ? 1 : 0, isDoubleDeck: 0};
              break;
            case "batchSubmitTranslateTask":
              assert.equal(payload.model, "Gemini-2.5-Flash");
              assert.equal(payload.isOcr, layout === "stacked" ? 1 : 0);
              assert.equal(payload.fileList[0].fileName,filename);
              assert.equal(uploaded,1);
              submitted++;
              data = null;
              break;
            case "searchTranslateFilePage":
              assert.equal(payload.sourceFileName,filename);
              data = {records:[{sourceFileName:filename,batchNo:null,status:3,translateOrderNo:"synthetic-order"}]};
              break;
            case "getTranslateS3DownloadUrl":
              assert.deepEqual(payload,{translateOrderNo:"synthetic-order",urlType:layout === "stacked" ? 4 : 2});
              return {status:200,response:"event:[DONE]\ndata:"+JSON.stringify({translateOrderNo:"synthetic-order",url:output})+"\n\n"};
            default: assert.fail("Unexpected BelinDoc endpoint");
          }
          return {status:200,response:{code:"200",data}};
        }) as typeof originalRequest;
        win.fetch = (async (url:string, options:RequestInit) => {
          const headers = options.headers as Record<string,string>;
          assert.equal(options.credentials,"omit");
          assert.equal(options.redirect,"error");
          assert.isUndefined(headers["X-Api-Key"]);
          if (url === input) {
            assert.equal(options.method,"PUT");
            assert.equal(headers["Content-Disposition"],"attachment; filename*=UTF-8''"+filename);
            assert.deepEqual(new Uint8Array(options.body as ArrayBuffer),sourceBytes);
            uploaded++;
            return new win.Response("");
          }
          assert.equal(url,output);
          assert.equal(options.method,"GET");
          return new win.Response(translatedBytes as Uint8Array<ArrayBuffer>);
        }) as typeof originalFetch;
        const reader = { itemID: item.id, _iframeWindow: {
          confirm() { confirmations++; return true; },
        } };
        if (layout === "side-by-side") await exportBilingualPDF(reader, "belindoc");
        else await exportBelinDoc(reader, null, "stacked");
        assert.equal(submitted,1);
        assert.equal(confirmations,0);
        const [savedId] = parent.getAttachments().filter(id => id !== item.id);
        assert.isOk(savedId);
        const saved = Zotero.Items.get(savedId);
        assert.include(String(saved.getField("title")),layout === "stacked" ? "BelinDoc 上下对照" : "BelinDoc 左右对照");
        assert.equal(saved.parentID, parent.id);
        assert.equal(saved.attachmentContentType,"application/pdf");
        const path = (Zotero.File as any).pathToFile(await saved.getFilePathAsync());
        const savedBytes = await readPDFFile(path);
        const paired = await PDFDocument.load(savedBytes);
        assert.equal(paired.getPageCount(), 1);
        if (layout === "stacked") assert.deepEqual(savedBytes, translatedBytes);
        else assert.isAbove(paired.getPage(0).getWidth(), 1200);
        assert.deepEqual(await readPDFFile((Zotero.File as any).pathToFile(await item.getFilePathAsync())), sourceBytes);
      } finally {
        Zotero.Prefs.get = originalGet;
        Zotero.HTTP.request = originalRequest;
        win.fetch = originalFetch;
        if (source.exists()) source.remove(false);
        await parent.eraseTx();
      }
    });
  }
});
