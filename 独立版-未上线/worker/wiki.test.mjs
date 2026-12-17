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
test('Wiki draft, explicit confirmation, owner isolation and pagination shape',async()=>{
  const {call}=fixture();
  assert.equal((await call('/wiki',undefined,null))[0],401);
  assert.match((await call('/wiki'))[1],/Wiki/);
  assert.equal((await call('/api/wiki',{action:'list'},'owner',{Origin:'https://alien.invalid'}))[0],403);
  const [status,{id:source}]=await call('/api/import',{source:'fixture',title:'测试笔记',raw_only:true,body:'虚构第一条\n虚构第二条'});
  assert.equal(status,201);
  const request={action:'draft',title:'测试 Wiki',refs:[{id:source,from:2,to:2}]};
  assert.equal((await call('/api/wiki',request,'another'))[0],404);
  const [draftCode,draft]=await call('/api/wiki',request);assert.equal(draftCode,200,JSON.stringify(draft));
  assert.equal(draft.state,'draft');
  const {id}=draft;
  assert.equal((await call('/api/wiki',{action:'read',id},'another'))[0],404);
  const [,read]=await call('/api/wiki',{action:'read',id});
  assert.equal(read.evidence[0].quote,'虚构第二条');assert.equal(read.evidence[0].revision,1);
  assert.equal((await call('/api/wiki',{action:'confirm',id,expected:1}))[0],400);
  const [,confirmed]=await call('/api/wiki',{action:'confirm',id,expected:1,confirm:true});
  assert.equal(confirmed.state,'confirmed');
  assert.equal((await call('/api/wiki',{action:'confirm',id,expected:1,confirm:true}))[0],409);
  const [,list]=await call('/api/wiki',{action:'list',query:'测试'});
  assert.deepEqual(list.pages.map(x=>x.id),[id]);assert.equal(list.more,false);
  const [,linked]=await call('/api/wiki',{...request,title:'延伸',links:[id]});
  assert.deepEqual((await call('/api/wiki',{action:'read',id:linked.id}))[1].links,[{id,title:'测试 Wiki'}]);
  const [,backup]=await call('/api/export');
  assert.doesNotThrow(()=>validateBackup(backup));
  assert.equal((await call('/api/wiki',{action:'withdraw',id,expected:2,confirm:true}))[0],200);
  assert.equal((await call('/api/wiki',{action:'read',id}))[0],404);
  assert.deepEqual((await call('/api/wiki',{action:'read',id:linked.id}))[1].links,[]);
  assert.match((await call('/api/source/'+source))[1].body,/虚构第二条/);
});
test('Wiki security: no copied evidence, sensitive lines rejected, deletion and outdated versions',async()=>{
  const {sql,call}=fixture();
  const [,note]=await call('/api/import',{source:'fixture',title:'测试笔记',raw_only:true,body:'虚构内容\npassword: fixture-value'});
  const input={title:'测试 Wiki',action:'draft',refs:[{id:note.id,from:1,to:1}]};
  assert.equal((await call('/api/wiki',{...input,refs:[{id:note.id,from:2,to:2}]}))[0],409);
  const [,draft]=await call('/api/wiki',input);assert.ok(draft.id);
  const raw=sql.prepare("SELECT body FROM note_versions WHERE source_key GLOB '~wiki-*'").get().body;
  assert.doesNotMatch(raw,/虚构内容/);
  await call('/api/import',{source:'fixture',title:'测试笔记',raw_only:true,body:'新版虚构内容'});
  assert.equal((await call('/api/wiki',{action:'read',id:draft.id}))[1].evidence[0].quote,'虚构内容');
  assert.equal((await call('/api/governor/policy',{enabled:false,confirm:true,expected:0}))[0],200);
  assert.equal((await call('/api/wiki',{action:'confirm',id:draft.id,expected:1,confirm:true}))[0],403);
  assert.equal((await call('/api/governor/policy',{enabled:true,confirm:true,expected:1}))[0],200);
  sql.prepare('DELETE FROM note_versions WHERE id=?').run(note.id);
  assert.equal((await call('/api/wiki',{action:'read',id:draft.id}))[1].complete,false);
  assert.equal((await call('/api/wiki',{action:'confirm',id:draft.id,expected:1,confirm:true}))[0],409);
  assert.equal((await call('/api/wiki',{action:'withdraw',id:draft.id,expected:1,confirm:true}))[0],200);
  const [,backup]=await call('/api/export');assert.doesNotThrow(()=>validateBackup(backup));
});

test('Trailing quote labels preserve authorship, scope and exact evidence without adopting the quoted decision',async()=>{
  const {sql,call}=fixture();
  const {toNotes}=await import('../web/archive.js');
  const {archiveRecords}=await import('../web/archive-format.mjs');
  const {trailingQuoteFrame,memoryCandidates}=await import('../web/memory-clause-format.mjs');
  try{
    const raw=[
      '我已决定：widgets 线上入口：只保留 POST /widgets/lookup，旧 GET 已删。',
      '以上是另一个 AI 给的整改总结。',
      '我自己的要求是每项同类操作只保留一个入口，通用详情采用 GET /resources/detail/{id}。',
      '先评审，是否适用于 widgets 还没决定。'
    ].join('\r\n');
    const labels=['external-quote','quote-label','owner-requirement','pending-applicability'];
    assert.deepEqual(trailingQuoteFrame(raw),{labels,needsReview:true});
    assert.equal(trailingQuoteFrame('前文\n```txt\n以上是另一个 AI 给的整改总结。\n```\n我自己的要求是最后一句。'),null);
    assert.equal(trailingQuoteFrame('以上是另一个 AI 给的整改总结。\n我自己的要求是最后一句。'),null);
    assert.equal(trailingQuoteFrame('前文\n以上是另一个 AI 给的整改总结。\n其他文字\n以上是另一个 AI 给的整改总结。'),null);
    assert.deepEqual(memoryCandidates(raw,false),[]);
    assert.equal(memoryCandidates(raw,false,new Set(),true,true).length,1); // Preserve older backup validation only.
    const [part]=await toNotes({provider:'ChatGPT',id:'quote-attribution-fixture',title:'模拟接口评审',
      created:'',archived:true,branchKnown:true,messages:[{role:'user',time:'2026-12-01T00:00:00.000Z',text:raw,branch:false}]});
    const start=archiveRecords(part.body)[0].line;
    const [code,source]=await call('/api/import',{...part,raw_only:true});
    assert.equal(code,201);
    const [,props]=await call('/api/twin/propose',{source:source.id});
    assert.equal(props.choices.length,0);
    const [dc,draft]=await call('/api/wiki',{action:'draft',title:'模拟要求与范围',refs:[{id:source.id,from:start,to:start+3}]});
    assert.equal(dc,200,JSON.stringify(draft));
    const [,wiki]=await call('/api/wiki',{action:'read',id:draft.id});
    assert.deepEqual(wiki.evidence[0].annotations,labels.map((kind,i)=>({line:start+i,kind})));
    assert.deepEqual(wiki.evidence[0].quote.split('\n'),raw.split('\r\n'));
    const [wc,confirmed]=await call('/api/wiki',{action:'confirm',id:draft.id,confirm:true,expected:1});
    assert.equal(wc,200,JSON.stringify(confirmed));assert.equal(confirmed.state,'confirmed');
    const [,onlyUser]=await call('/api/twin/ask',{query:'/widgets/lookup',evidenceRole:'user'});
    assert.equal(onlyUser.known,false);
    const [,all]=await call('/api/twin/ask',{query:'/widgets/lookup',evidenceRole:'all'});
    assert.equal(all.evidence[0].sourceFrame,'external-quote');
    const [,requirement]=await call('/api/twin/ask',{query:'通用详情采用',evidenceRole:'user'});
    assert.equal(requirement.evidence[0].sourceFrame,'owner-requirement');
    const [,pending]=await call('/api/twin/ask',{query:'还没决定',evidenceRole:'user'});
    assert.equal(pending.evidence[0].sourceFrame,'pending-applicability');
    const chat=(message)=>call('/api/agent/chat',{id:crypto.randomUUID(),message});
    const [,mixed]=await chat(raw);
    assert.match(mixed.reply,/不能证明线上现状/u);
    assert.equal(mixed.choices,0);
    const [,routes]=await chat('/widgets/lookup 线上到底走哪个方法？');
    assert.match(routes.reply,/不能替你补全/u);
    assert.doesNotMatch(routes.reply,/POST|GET|\[来源/u);
    // Scoped requirements may be surfaced, not as live proof, and no longer render if their source is removed.
    const [,scoped]=await chat('通用详情采用');
    assert.match(scoped.reply,/你提出的通用要求（不代表已落地）/u);
    assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM note_versions WHERE source_key GLOB '~memory-*' OR source_key GLOB '~learn-*'").get().count,0);
    assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM note_versions WHERE facts <> '[]'").get().count,0);
    sql.prepare('DELETE FROM note_versions WHERE id=?').run(source.id);
    const [,state]=await call('/api/agent/state',{});
    const refreshed=state.turns.find(t=>t.id===scoped.id);
    assert.match(refreshed.reply,/原资料已不可用/u);assert.doesNotMatch(refreshed.reply,/GET \/resources/u);
    const [,retired]=await call('/api/wiki',{action:'read',id:draft.id});
    assert.equal(retired.complete,false);
    assert.deepEqual(retired.evidence,[{available:false}]);
  }finally{sql.close();}
});
