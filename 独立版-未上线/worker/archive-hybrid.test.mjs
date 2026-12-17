import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {toNotes} from '../web/archive.js';
import worker from '../dist/server/index.js';
import {createLocalHybrid,localHybridOptions} from '../standalone/hybrid-local.mjs';

test('hybrid engine refuses remote URLs and is opt-in',()=>{
  assert.equal(localHybridOptions({}),null);
  assert.throws(()=>createLocalHybrid({meili:'https://example.invalid',qdrant:'http://127.0.0.1:6333'},'/tmp/lab'),/127\.0\.0\.1/u);
});
test('real local Meilisearch + Qdrant + BGE: lexical/semantic recall, provenance, edits, and owner scope',
  {skip:process.env.TWIN_HYBRID!=='1',timeout:110000},async()=>{
  const config=localHybridOptions();
  const temp=mkdtempSync(join(tmpdir(),'twin-hybrid-fixture-'));
  const eng=createLocalHybrid(config,temp);
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const DB={prepare:q=>({bind:(...a)=>({first:async()=>sql.prepare(q).get(...a),all:async()=>({results:sql.prepare(q).all(...a)}),
    run:async()=>({meta:{changes:sql.prepare(q).run(...a).changes}})})})};
  const time='2024-05-21T06:36:18.000Z';
  let trace=[];
  const active={status:eng.status,search:async(q,docs)=>{trace.push({docs,result:await eng.search(q,docs)});return trace.at(-1).result;}};
  const call=async(path,p,owner='tester')=>{
    const headers={'oai-authenticated-user-id':owner,'Content-Type':'application/json','X-Twin-Request':'1'};
    const r=await worker.fetch(new Request('https://fixture.invalid'+path,{method:p===undefined?'GET':'POST',headers,
      body:p===undefined?undefined:JSON.stringify(p)}),{DB,TWIN_OFFLINE:true,TWIN_LOCAL_HYBRID:active});
    const data=await r.json();assert.ok(r.ok,path+': '+JSON.stringify(data));return data;
  };
  const seed=async(id,messages,owner='tester')=>{
    const [part]=await toNotes({provider:'ChatGPT',id,title:'合成资料'+id,created:time,archived:true,branchKnown:true,
      messages:messages.map(([role,text,branch=false])=>({role,text,branch,time}))});
    return {id:(await call('/api/import',{...part,raw_only:true},owner)).id,part};
  };
  const ask=message=>call('/api/agent/chat',{id:crypto.randomUUID(),message,useModel:false,useContext:false});
  try{
    const geo=await seed('geo',[
      ['assistant','请问埃及的首都是哪里？'],
      ['user','答不出来。'],
      ['assistant','埃及的首都是开罗。再来一个问题，请问澳大利亚的首都是哪里？'],
      ['assistant','埃及的首都是亚历山大。',true]
    ]);
    const dp=await seed('delivery',[['assistant','连续投递失败时，应该逐步拉长两次尝试之间的间隔，例如从一秒增加到两秒、四秒。']]);
    await seed('decoy',[['assistant','客户报表每半个小时刷新一次。']]);
    const code=await seed('java',[['assistant','IoTLeaseGuardV2 用于校验任务租约，过期时拒绝写入。']]);
    await seed('foreign',[['assistant','澳大利亚的首都是堪培拉。']],'foreign-owner');
    await seed('question',[['assistant','葡萄牙的首都是哪里？']]);
    const r=await ask('埃及首都在哪儿？');
    assert.match(r.reply,/埃及的首都是开罗/u);
    assert.doesNotMatch(r.reply,/亚历山大|澳大利亚/u);
    const mix=trace.at(-1);
    assert.ok(mix.result?.keyword.some(id=>id.startsWith(geo.id+'_')),JSON.stringify(mix.result));
    assert.ok(mix.result?.vector.some(id=>id.startsWith(geo.id+'_')),JSON.stringify(mix.result));
    assert.equal(mix.docs.some(d=>d.text.includes('堪培拉')||d.text.includes('亚历山大')||d.text.includes('葡萄牙')),false);
    const para=await ask('指数退避怎样安排重试？');
    const second=trace.at(-1).result;
    assert.ok(second.vector.some(id=>id.startsWith(dp.id+'_')),JSON.stringify(second));
    assert.equal(second.keyword.some(id=>id.startsWith(dp.id+'_')),false);
    assert.match(para.reply,/逐步拉长/u);
    const state=await call('/api/agent/state',{});
    assert.equal(state.hybridStatus,'available');
    const pin=state.turns.at(-1).archiveHybridCitations?.[0];
    assert.equal(pin?.source,dp.id);
    assert.match((await call('/api/source/'+pin.source)).body,/逐步拉长/u);
    const exact=await ask('IoTLeaseGuardV2 怎么用？');
    assert.match(exact.reply,/IoTLeaseGuardV2/u);
    assert.ok(trace.at(-1).result.keyword.some(id=>id.startsWith(code.id+'_')));
    const unrelated=await ask('数据库怎么设计？');
    assert.doesNotMatch(unrelated.reply,/逐步拉长|客户报表|开罗/u);
    const missing=await ask('葡萄牙首都在哪里？');
    assert.match(missing.reply,/没有找到可引用/u);
    const cross=await ask('澳大利亚首都在哪里？');
    assert.match(cross.reply,/没有找到可引用/u);
    assert.doesNotMatch(cross.reply,/堪培拉/u);
    await seed('geo-conflict',[['assistant','埃及的首都是某城。']]);
    const conflicts=await ask('埃及首都在哪儿？');
    assert.match(conflicts.reply,/历史答案不一致/u);
    assert.match(conflicts.reply,/开罗/u);
    assert.match(conflicts.reply,/某城/u);
    sql.prepare('DELETE FROM note_versions WHERE id=?').run(dp.id);
    const removed=(await call('/api/agent/state',{})).turns.find(t=>t.user==='指数退避怎样安排重试？');
    assert.match(removed.reply,/原资料已不可用/u);
    assert.equal(removed.archiveHybridCitations,undefined);
    await ask('指数退避怎样安排重试？');
    assert.ok(!trace.at(-1).result.vector.some(id=>id.startsWith(dp.id+'_')));
    assert.equal((await call('/api/graph')).facts.length,0);
    console.log('real collector modes: dual route, vector-only paraphrase, question-only, cross-owner, deleted source');
  }finally{eng.close();sql.close();rmSync(temp,{recursive:true,force:true});}
});

test('Extracted independent app offers mixed retrieval through its real authenticated dialogue API',
  {skip:process.env.TWIN_HYBRID!=='1',timeout:45000},async()=>{
  const temp=mkdtempSync(join(tmpdir(),'twin-hybrid-standalone-'));
  let running;
  try{
    const app=join(temp,'app');mkdirSync(app);
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',app]);
    const {startLocal}=await import(pathToFileURL(join(app,'start.mjs')).href);
    running=await startLocal({dataDir:join(temp,'data'),hybridOptions:localHybridOptions()});
    const html=readFileSync(running.htmlPath,'utf8');
    const at=new URL(/action="([^"]+)"/u.exec(html)[1]);
    const code=/name="code" value="([^"]+)"/u.exec(html)[1];
    let cookie;
    const req=(path,body,type='json')=>new Promise((done,no)=>{
      const form=type==='form';
      const r=request({hostname:'127.0.0.1',port:at.port,path,method:body?'POST':'GET',
        headers:{Host:at.host,...(cookie?{Cookie:cookie}:{}),...(body?{Origin:form?'null':at.origin,
          'Content-Type':form?'application/x-www-form-urlencoded':'application/json','X-Twin-Request':'1',
          'Sec-Fetch-Site':'same-origin'}:{})}},response=>{
        response.setEncoding('utf8');let raw='';response.on('data',d=>raw+=d);
        response.on('end',()=>done({status:response.statusCode,headers:response.headers,raw}));
      });
      r.on('error',no);r.end(body?(form?new URLSearchParams(body).toString():JSON.stringify(body)):undefined);
    });
    const denied=await req('/api/agent/state',{});assert.equal(denied.status,401);
    const gate=await req('/unlock',{code},'form');assert.equal(gate.status,200);
    cookie=gate.headers['set-cookie'][0].split(';')[0];
    const [part]=await toNotes({provider:'ChatGPT',id:'synthetic-standalone-01',title:'独立套件模拟',branchKnown:true,
      messages:[{role:'assistant',text:'连续投递失败时，应该逐步拉长两次尝试之间的间隔，例如从一秒增加到两秒、四秒。',branch:false}]});
    const record=await req('/api/import',{...part,raw_only:true});assert.equal(record.status,201,record.raw);
    const response=await req('/api/agent/chat',{id:crypto.randomUUID(),message:'指数退避怎样安排重试？',useModel:false,useContext:false});
    assert.equal(response.status,200,response.raw);
    const value=JSON.parse(response.raw);
    assert.equal(value.retrievalStatus,'hybrid');
    assert.match(value.reply,/逐步拉长/u);
    const proof=value.sources[0];assert.ok(proof.line>0);
    assert.match(JSON.parse((await req('/api/source/'+proof.id)).raw).body,/逐步拉长/u);
    const call=async(path,p)=>{
      const out=await req(path,p);
      assert.equal(out.status,200,out.raw);
      return JSON.parse(out.raw);
    };
    const kb=async(action,p={})=>call('/api/scoped-knowledge',{action,...p});
    const {space}=await kb('create-space',{name:'仅用于验收',confirm:true});
    const scoped={spaceId:space.id};
    let live=(await kb('policy',{...scoped,revision:space.revision,capture:true,recall:true,confirm:true})).space;
    const keys=[];
    for(const label of ['一秒','九秒']){
      const {base}=await kb('create-base',{...scoped,name:'同名资料',confirm:true});
      const params={...scoped,baseId:base.id};
      await kb('capture-message',{...params,text:'旧版建议：连续投递失败时，应该逐步拉长重试间隔，先等'+label+'。\n\n'+'补充内容仅核对分块。'.repeat(25),confirm:true});
      assert.equal((await kb('index-status',params)).phase,'not-indexed');
      assert.equal((await req('/api/scoped-knowledge',{action:'index-rebuild',...params,revision:0})).status,409);
      assert.equal((await kb('index-rebuild',{...params,revision:0,confirm:true})).phase,'ready');
      keys.push(params);
    }
    const ask=(params)=>kb('ask',{...params,question:'指数退避应当怎样安排重试？',keyword:null});
    const a=await ask(keys[0]);assert.equal(a.kind,'hybrid');assert.equal(a.index.phase,'ready');
    assert.match(a.evidence[0].text,/一秒/u);assert.doesNotMatch(a.evidence[0].text,/九秒/u);
    const hit=a.evidence[0], msg=(await kb('source',{...keys[0],id:hit.source})).message;
    assert.equal(hit.text,msg.text.slice(hit.start,hit.end));assert.equal(hit.startLine,1);
    assert.equal((await req('/api/scoped-knowledge',{action:'source',...keys[1],id:hit.source})).status,404);
    const setting=await call('/api/material-admin/settings',{...keys[0],profile:{parser:'lines',target:160,overlap:20},confirm:true});
    const old=await ask(keys[0]);assert.equal(old.index.phase,'previous');
    assert.match(old.evidence[0].text,/一秒/u);
    assert.equal((await kb('index-status',keys[1])).phase,'ready');
    assert.equal((await kb('index-rebuild',{...keys[0],revision:setting.revision,confirm:true})).phase,'ready');
    const newHit=(await ask(keys[0])).evidence[0];assert.ok(newHit.end-newHit.start<=160);
    await kb('remove-message',{...keys[0],id:hit.source,confirm:true});
    assert.equal((await ask(keys[0])).kind,'no-answer');
    assert.match((await ask(keys[1])).evidence[0].text,/九秒/u);
    live=(await kb('policy',{...scoped,revision:live.revision,capture:true,recall:false,confirm:true})).space;
    assert.equal(live.recall,false);
    assert.equal((await kb('index-status',keys[1])).phase,'paused');
    assert.equal((await ask(keys[1])).kind,'no-answer');

  }finally{await running?.close();rmSync(temp,{recursive:true,force:true});}
});
