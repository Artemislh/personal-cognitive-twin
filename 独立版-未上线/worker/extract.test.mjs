import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import worker from '../dist/server/index.js';
import {validateBackup} from '../web/backup-validation.mjs';
function fixture(){
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const DB={prepare:q=>({bind:(...a)=>({first:async()=>sql.prepare(q).get(...a),all:async()=>({results:sql.prepare(q).all(...a)}),
    run:async()=>({meta:{changes:sql.prepare(q).run(...a).changes}})})})};
  return {sql,async call(path,p,owner='owner',extra={}){
    const headers=owner?{'oai-authenticated-user-id':owner}:{};
    if(p!==undefined)Object.assign(headers,{'Content-Type':'application/json','X-Twin-Request':'1'});
    Object.assign(headers,extra);
    const r=await worker.fetch(new Request('https://test.invalid'+path,{method:p===undefined?'GET':'POST',headers,body:p===undefined?undefined:JSON.stringify(p)}),{DB});
    return [r.status,r.headers.get('content-type').includes('json')?await r.json():await r.text()];
  }};
}
test('Wiki proposal scope, structured requirements, literal focus and no auto-write',async()=>{
  const {sql,call}=fixture();
  const [,doc]=await call('/api/import',{source:'test',title:'虚构资料',raw_only:true,body:'图谱一\n图谱二\n图谱三\n其他内容\npassword: fixture-value'});
  const args={action:'suggest',ids:[doc.id],focus:'图谱',requirements:'compact'};
  assert.equal((await call('/api/wiki',args,'other'))[0],404);
  const [status,reply]=await call('/api/wiki',args);
  assert.equal(status,200,JSON.stringify(reply));assert.equal(reply.mode,'deterministic');
  assert.deepEqual(reply.pages[0].excerpts.map(x=>x.quote),['图谱一','图谱二']);
  assert.deepEqual(reply.pages[0].refs.map(x=>x.from),[1,2]);
  const [,byLine]=await call('/api/wiki',{...args,requirements:'detailed',granularity:'line'});
  assert.equal(byLine.pages.length,3);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM note_versions WHERE source_key GLOB '~wiki-*'").get().n,0);
  assert.equal((await call('/extract'))[0],200);
});
test('Graph previews and owner-approved subset with exact evidence; stale edit and backup',async()=>{
  const {call}=fixture();
  const raw={source:'test',title:'虚构关系',raw_only:true,body:'订单 Worker 依赖于 PostgreSQL。\n订单 Worker → 写入 → 订单日志\n订单 Worker 依赖于 Redis 吗？\n```\n调试工具 → 写入 → 样例\n```'};
  const [,doc]=await call('/api/import',raw);
  const opts={action:'preview',ids:[doc.id],library:'测试范围'};
  const [code,preview]=await call('/api/graph/extract',opts);
  assert.equal(code,200,JSON.stringify(preview));assert.equal(preview.edges.length,2);
  const [,before]=await call('/api/graph');assert.equal(before.facts.length,0);
  assert.equal((await call('/api/graph/extract',opts,'other'))[0],404);
  const confirm={...opts,action:'confirm',selected:[0],digest:preview.digest,confirm:true};
  assert.equal((await call('/api/graph/extract',{...confirm,confirm:false}))[0],409);
  const [savedCode,saved]=await call('/api/graph/extract',confirm);assert.equal(savedCode,200,JSON.stringify(saved));assert.equal(saved.saved,1);
  const [,graph]=await call('/api/graph');assert.equal(graph.facts[0].version_id,doc.id);
  assert.equal(graph.facts[0].line_no,1);assert.equal(graph.facts[0].object,'PostgreSQL');
  const [,explore]=await call('/api/graph/explore',{mode:'neighbors',start:'PostgreSQL'});
  assert.equal(explore.facts.length,1);
  const [,exported]=await call('/api/export');assert.doesNotThrow(()=>validateBackup(exported));
  const [,repeat]=await call('/api/graph/extract',confirm);assert.equal(repeat.unchanged,true);
  await call('/api/import',{...raw,body:'修改资料。'});
  assert.equal((await call('/api/graph/extract',confirm))[0],409);
  const [,changed]=await call('/api/graph');assert.equal(changed.facts.length,0);
  const [,history]=await call('/api/graph?history=1');assert.equal(history.facts.length,1);
  await call('/api/delete',{id:doc.id,confirm:true});
  const [,removed]=await call('/api/graph?history=1');assert.equal(removed.facts.length,0);
});
