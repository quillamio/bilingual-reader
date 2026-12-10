import assert from 'node:assert/strict';
import test from 'node:test';
import { TranslationCheckpoint, checkpointIdentity, runParagraphPass } from '../src/translationCheckpoint.ts';
const backend = () => { const values = new Map(); return { values, read: key => values.get(key), write: (key, value) => values.set(key,value) }; };
const valid = text => /译/u.test(text);
test('restart restores exact paragraph and actual provider', () => { const b = backend(); new TranslationCheckpoint(b,'1:ABC','route1').record('source',{text:'译文',tag:'bing'}); const entry = new TranslationCheckpoint(b,'1:ABC','route1').get('source',valid); assert.equal(entry.text,'译文'); assert.equal(entry.tag,'bing'); });
test('source, library and route isolation', () => { const b=backend(); const id=checkpointIdentity(1,'ABC',7); new TranslationCheckpoint(b,id,'r1').record('old',{text:'译文',tag:'bing'}); assert.equal(new TranslationCheckpoint(b,id,'r2').get('old',valid),undefined); assert.equal(new TranslationCheckpoint(b,checkpointIdentity(2,'ABC',7),'r1').get('old',valid),undefined); assert.equal(new TranslationCheckpoint(b,id,'r1').get('new',valid),undefined); });
test('failed attempts persist and late failure cannot overwrite success', () => { const b=backend(); const a=new TranslationCheckpoint(b,'doc','r'); a.record('s'); a.record('s'); assert.equal(a.get('s',valid).attempts,2); a.record('s',{text:'译文',tag:'google'}); new TranslationCheckpoint(b,'doc','r').record('s'); assert.equal(a.get('s',valid).state,'done'); assert.equal(a.get('s',valid).attempts,3); });
test('corrupt storage and invalid old translation are not reused', () => { const b=backend(); const a=new TranslationCheckpoint(b,'doc','r'); a.record('s',{text:'bad',tag:'bing'}); assert.equal(a.get('s',valid),undefined); const key=[...b.values.keys()][0]; b.values.set(key,'{bad'); assert.equal(a.get('s',valid),undefined); });
test('stale store instance merges latest paragraph records', () => { const b=backend(); const a=new TranslationCheckpoint(b,'doc','r'), c=new TranslationCheckpoint(b,'doc','r'); a.record('a',{text:'译A',tag:'bing'}); c.record('b',{text:'译B',tag:'google'}); assert.equal(c.get('a',valid).text,'译A'); assert.equal(a.get('b',valid).text,'译B'); });
test('writes a batch once and retains another reader’s latest progress', () => {
  const storage = backend();
  let writes = 0;
  const b = { read: storage.read, write(key, value) { writes++; storage.write(key, value); } };
  const first = new TranslationCheckpoint(b, 'doc', 'route');
  const second = new TranslationCheckpoint(b, 'doc', 'route');
  first.record('a', { text: '译A', tag: 'bing' });
  assert.equal(second.get('a', valid).state, 'done');
  first.record('b', { text: '译B', tag: 'google' });
  second.recordMany([
    { source: 'a' },
    { source: 'c', result: { text: '译C', tag: 'youdao' } },
    { source: 'd' },
  ]);
  assert.equal(writes, 3);
  assert.equal(first.get('a', valid).text, '译A');
  assert.equal(first.get('b', valid).text, '译B');
  assert.equal(first.get('c', valid).tag, 'youdao');
  assert.equal(first.get('d', valid).state, 'failed');
});
test('capacity rejects write without deleting old checkpoint',()=>{const b=backend();const a=new TranslationCheckpoint(b,'doc','r');a.record('a',{text:'译A',tag:'bing'});assert.throws(()=>a.record('b',{text:'译'.repeat(2000000),tag:'bing'}),/容量/);assert.equal(a.get('a',valid).text,'译A');});
function options(items, translate, extra={}) { return { items, translate, success:()=>{},failure:()=>{},cancelled:()=>false,isCancellation:()=>false,maxConsecutiveFailures:3,...extra }; }
test('isolated failed paragraph retries once without retranslating successes',async()=>{const calls=[];const result=await runParagraphPass(options(['a','b','c'],async x=>{calls.push(x);if(x==='b'&&calls.filter(v=>v==='b').length===1)throw Error('bad');return x;}));assert.deepEqual(calls,['a','b','c','b']);assert.deepEqual(result,{done:3,failed:0,pending:0,paused:false});});
test('consecutive failures pause remaining requests and retain partial result',async()=>{const calls=[],saved=[];const result=await runParagraphPass(options(['a','b','c','d'],async x=>{calls.push(x);if(x!=='a')throw Error('429');return x;},{maxConsecutiveFailures:2,success:x=>saved.push(x)}));assert.deepEqual(calls,['a','b','c']);assert.deepEqual(saved,['a']);assert.deepEqual(result,{done:1,failed:2,pending:1,paused:true});});
test('a retry policy can leave a rejected paragraph for manual retry without replaying requests', async () => {
  const calls = [];
  const result = await runParagraphPass(options(['rejected', 'valid'], async item => {
    calls.push(item);
    if (item === 'rejected') throw Error('validation');
    return item;
  }, { shouldRetry: () => false }));
  assert.deepEqual(calls, ['rejected', 'valid']);
  assert.deepEqual(result, { done: 1, failed: 1, pending: 0, paused: false });
});
test('all failed does not start a second pass',async()=>{let n=0;const result=await runParagraphPass(options(['a','b'],async()=>{n++;throw Error('bad');}));assert.equal(n,2);assert.equal(result.failed,2);});
test('cancellation does not record late responses as success or failure',async()=>{let cancelled=false,success=0,failure=0;await assert.rejects(runParagraphPass(options(['a','b'],async()=>{cancelled=true;return 'late';},{cancelled:()=>cancelled,success:()=>success++,failure:()=>failure++})),/取消/);assert.equal(success+failure,0);});
test('resume only sends unsuccessful or new paragraphs',async()=>{const b=backend();const a=new TranslationCheckpoint(b,'doc','r');a.record('a',{text:'译A',tag:'bing'});a.record('b');const resumed=new TranslationCheckpoint(b,'doc','r');const calls=[];await runParagraphPass(options(['a','b','c'].filter(x=>resumed.get(x,valid)?.state!=='done'),async x=>{calls.push(x);return '译'+x;},{success:(x,text)=>resumed.record(x,{text,tag:'bing'})}));assert.deepEqual(calls,['b','c']);assert.equal(resumed.get('c',valid).state,'done');});
test('file-backed checkpoint survives a fresh Node process',async()=>{const {mkdtempSync,readFileSync,writeFileSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {spawnSync}=await import('node:child_process');const dir=mkdtempSync(join(tmpdir(),'br-checkpoint-'));try{const file=join(dir,'checkpoint.json');const b={read:()=>{try{return readFileSync(file,'utf8');}catch{return undefined;}},write:(_k,v)=>writeFileSync(file,v)};new TranslationCheckpoint(b,'doc','r').record('a',{text:'译A',tag:'bing'});const moduleURL=new URL('../src/translationCheckpoint.ts',import.meta.url).href;const code=`import {TranslationCheckpoint} from ${JSON.stringify(moduleURL)};import {readFileSync} from 'node:fs';const cp=new TranslationCheckpoint({read:()=>readFileSync(process.argv[1],'utf8'),write:()=>{}},'doc','r');process.stdout.write(cp.get('a',()=>true).text);`;const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,file],{encoding:'utf8'});assert.equal(child.status,0,child.stderr);assert.equal(child.stdout,'译A');}finally{rmSync(dir,{recursive:true,force:true});}});

test("newly visible queued work runs before older work and retries run after foreground", async () => {
  const order = [];
  let next = 0;
  const result = await runParagraphPass({
    items: [0, 1, 2, 3],
    prioritize: queue => next++ === 1 ? queue.splice(queue.indexOf(3), 1)[0] : queue.shift(),
    translate: async (item, retry) => {
      order.push([item, retry]);
      if (!item && !retry) throw new Error("simulated timeout");
      return item;
    },
    success: () => {},
    failure: (_item, _error, willRetry) => assert.equal(willRetry, true),
    cancelled: () => false,
    isCancellation: () => false,
    maxConsecutiveFailures: 3,
  });
  assert.deepEqual(order, [[0, false], [3, false], [1, false], [2, false], [0, true]]);
  assert.equal(result.done, 4);
});
