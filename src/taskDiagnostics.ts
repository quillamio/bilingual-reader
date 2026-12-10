/** Bounded in-memory diagnostic report. No free-form strings are retained. */
const providers=new Set("google googleapi bing youdao huoshanweb tencenttransmart mymemory deeplx cnki iciba baidu baidufield caiyun deeplfree deeplpro microsoft glm47flash openai customgpt1 customgpt2 customgpt3 azuregpt gemini claude qwenmt niutranspro openl aliyun tencent huoshan xftrans youdaozhiyun youdaozhiyunllm libretranslate mtranserver deeplcustom nllbserve nllbapi siliconflow openrouter googlecloud pdftranslate ollama pdfjs docling mineru mistral llamaparse doc2x mathpix paddleocr belindoc local babeldoc pdf2zh-next localpdf".split(" "));
const stages=new Set(["request","queue","paragraph","cache","batch","parse","export","fallback","layout"]);
const outcomes=new Set(["start","success","failure","cancelled","cooldown","timeout","rejected","retry","hit","miss","partial"]);
type Entry={time:string;provider:string;stage:string;outcome:string;status?:number;count?:number;elapsedMs?:number};
const events:Entry[]=[];
export function recordDiagnostic(provider:string,stage:string,outcome:string,status?:number,count?:number,elapsedMs?:number):void {
  const event:Entry={time:new Date().toISOString(),provider:providers.has(provider)?provider:"other",stage:stages.has(stage)?stage:"other",outcome:outcomes.has(outcome)?outcome:"other"};
  if(typeof status==="number"&&Number.isInteger(status)&&status>=400&&status<=599)event.status=status;
  if(typeof count==="number"&&Number.isInteger(count)&&count>=0&&count<=1000000)event.count=count;
  if (typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0) event.elapsedMs = Math.round(elapsedMs);
  events.push(event);if(events.length>300)events.shift();
}
export function getDiagnosticReport(): string {
  const counts = (stage: string, outcome: string) =>
    events.filter(event => event.stage === stage && event.outcome === outcome).length;
  const byProvider: Record<string, { successes: number; failures: number; timedOut: number; rejected: number }> = {};
  for (const event of events) {
    if (event.stage !== "request" || !["success", "failure", "timeout", "rejected"].includes(event.outcome)) continue;
    const stats = byProvider[event.provider] ??= { successes: 0, failures: 0, timedOut: 0, rejected: 0 };
    if (event.outcome === "success") stats.successes++;
    else if (event.outcome === "timeout") stats.timedOut++;
    else if (event.outcome === "rejected") stats.rejected++;
    else stats.failures++;
  }
  const summary = {
    cache: { hits: counts("cache", "hit"), misses: counts("cache", "miss") },
    batch: { successes: counts("batch", "success"), partial: counts("batch", "partial"), failures: counts("batch", "failure") },
    byProvider,
  };
  return JSON.stringify({ schema: 2, summary, events }, null, 2);
}
export function clearDiagnostics():void{events.length=0;}
