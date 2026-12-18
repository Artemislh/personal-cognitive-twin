import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from '../dist/server/index.js';
import {validateExport} from '../scripts/restore-local.mjs';

test('model catalog: private, revision-guarded, typed selections and synthetic local-only probes',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const DB={prepare:q=>({bind:(...a)=>({first:async()=>db.prepare(q).get(...a),all:async()=>({results:db.prepare(q).all(...a)}),run:async()=>({meta:{changes:db.prepare(q).run(...a).changes}})})})};
  const trials=[],env={DB,TWIN_OFFLINE:true,TWIN_OLLAMA_PROBE:async(...v)=>{trials.push(v);return true;},
    TWIN_PROVIDER_DEMO_KEY:'synthetic-secret-do-not-expose',TWIN_MODEL_CATALOG:JSON.stringify([
      {id:'embed-local',provider:'ollama',type:'embedding',model:'nomic-embed-text'},
      {id:'speech-hosted',provider:'hosted',type:'speech',model:'demo',secretBinding:'TWIN_PROVIDER_DEMO_KEY'},
      {id:'malicious-url',provider:'ollama',type:'dialogue',model:'demo',url:'https://fixture.invalid'}
    ])};
  const call=(p,owner='one',path='/api/model-catalog',extra={})=>worker.fetch(new Request('https://fixture.invalid'+path,{
    method:p?'POST':'GET',headers:{...(owner?{'oai-authenticated-user-id':owner}:{}),...(p?{'content-type':'application/json','x-twin-request':'1'}:{}),...extra},
    ...(p?{body:JSON.stringify(p)}:{})}),env);
  assert.equal((await call(null,'')).status,401);
  const current=await (await call()).json();
  assert.deepEqual(current.entries.map(v=>v.status),['local-unverified','binding-missing']);
  assert.doesNotMatch(JSON.stringify(current),/secret|malicious/u);
  const update={action:'select',expectedRevision:0,confirm:true,selected:{embedding:'embed-local'}};
  assert.equal((await call(update,'one','/api/model-catalog',{origin:'https://foreign.invalid'})).status,403);
  assert.equal((await call({...update,selected:{vision:'embed-local'}})).status,400);
  assert.equal((await call(update)).status,200);
  assert.equal((await call(update)).status,409);
  assert.deepEqual((await (await call(null,'two')).json()).selected,{});
  const entry=db.prepare('SELECT id FROM note_versions WHERE source_key=?').get('~model-catalog-v1');
  assert.equal((await call(null,'one','/api/source/'+entry.id)).status,404);
  assert.equal(validateExport(await (await call(null,'one','/api/export')).json())[0].source_key,'~model-catalog-v1');
  assert.equal((await call({action:'probe',id:'embed-local',confirm:true,query:'private fixture'})).status,400);
  assert.equal((await (await call({action:'probe',id:'embed-local',confirm:true})).json()).status,'synthetic-probe-passed');
  assert.equal((await (await call({action:'probe',id:'speech-hosted',confirm:true})).json()).status,'probe-not-available');
  assert.deepEqual(trials,[['embedding','nomic-embed-text']]);
});

test('Ollama probe contract: only bounded synthetic POST reaches fixed loopback endpoint',async t=>{
  const {createServer}=await import('node:http');
  const {probeLocalOllama,createOllamaRuntime}=await import('../standalone/ollama-probe.mjs');
  const seen=[];
  const server=createServer(async(req,res)=>{
    let body='';for await(const part of req)body+=part;
    seen.push({path:req.url,method:req.method,body:body?JSON.parse(body):null});
    if(req.url==='/api/tags')res.end(JSON.stringify({models:[
      {name:'sample-model',digest:'a'.repeat(64),size:1024,details:{format:'gguf'}},
      {name:'sample-cloud',digest:'b'.repeat(64),size:1024,details:{format:'gguf'}},
      {name:'remote-proxy',digest:'c'.repeat(64),size:1024,remote_host:'https://fixture.invalid',details:{format:'gguf'}}
    ]}));
    else if(req.url==='/api/embed')res.end(JSON.stringify({embeddings:[[0.5,0.8]]}));
    else if(req.url==='/api/chat'&&JSON.parse(body).model==='sample-model'&&JSON.parse(body).messages[0].role==='system')
      res.end(JSON.stringify({done:true,message:{content:'测试答复'}}));
    else {res.writeHead(302,{location:'http://127.0.0.1:11434/forbidden'});res.end();}
  });
  try{
    await new Promise((r,j)=>{server.once('error',j);server.listen(11434,'127.0.0.1',r);});
  }catch(e){if(e.code==='EADDRINUSE')return t.skip('Port 11434 reserved; no live endpoint touched');throw e;}
  try{
    assert.equal(await probeLocalOllama('embedding','sample-model'),true);
    assert.equal(await probeLocalOllama('dialogue','sample-model'),false);
    assert.equal(await probeLocalOllama('vision','sample-model'),false);
    assert.deepEqual(seen.map(v=>v.path),['/api/embed','/api/chat']);
    assert.equal(seen[0].body.input,'synthetic connection test');
    const runtime=createOllamaRuntime();
    const [entry]=await runtime.list();
    assert.deepEqual(await runtime.list(),[{model:'sample-model',digest:'a'.repeat(64)}]);
    await assert.rejects(runtime.embed('sample-cloud','b'.repeat(64),['不应发送']));
    assert.equal(await runtime.chat(entry.model,entry.digest,[{role:'system',content:'固定测试'}]),'测试答复');
    assert.deepEqual(await runtime.embed(entry.model,entry.digest,['固定测试']),[[0.5,0.8]]);
    assert.deepEqual(seen.slice(2).map(item=>item.path),['/api/tags','/api/chat','/api/embed']);
  }finally{await new Promise(r=>server.close(r));}
});
