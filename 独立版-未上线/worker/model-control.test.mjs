import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from '../dist/server/index.js';
import {validateExport} from '../scripts/restore-local.mjs';
test('model settings are private, revision guarded, exportable and prevent a cloud call on opted-in requests',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync(new URL('../drizzle/0000_knowledge.sql',import.meta.url),'utf8'));
  const DB={prepare(sql){return {bind(...p){return {
    first:async()=>db.prepare(sql).get(...p),all:async()=>({results:db.prepare(sql).all(...p)}),
    run:async()=>({meta:{changes:db.prepare(sql).run(...p).changes}})
  };}};}};
  const env={DB,OPENAI_MODEL:'fixture-model',OPENAI_API_KEY:'fake-fixture-do-not-send'};
  const endpoint='/api/model-control';
  const call=(url=endpoint,payload,owner='one',extra={})=>worker.fetch(new Request('https://fixture.invalid'+url,{
    method:payload===undefined?'GET':'POST',
    headers:{...(owner?{'oai-authenticated-user-id':owner}:{}),...(payload!==undefined?{'content-type':'application/json','x-twin-request':'1'}:{}),...extra},
    ...(payload!==undefined?{body:JSON.stringify(payload)}:{})
  }),env);
  assert.equal((await call(endpoint,undefined,'')).status,401);
  const initial=await (await call()).json();
  assert.equal(initial.revision,0);assert.equal(initial.activeModel,'fixture-model');
  assert.equal(initial.cloudStatus,'configured-not-verified');assert.equal(initial.externalDefault,false);
  assert.doesNotMatch(JSON.stringify(initial),/fake-fixture/);
  const change={confirm:true,expectedRevision:0,allowCloud:false};
  assert.equal((await call(endpoint,{...change,credential:'fake'})).status,400);
  assert.equal((await call(endpoint,change,'one',{origin:'https://wrong.invalid'})).status,403);
  assert.equal((await call(endpoint,change)).status,200);
  assert.equal((await call(endpoint,change)).status,409);
  assert.equal((await (await call()).json()).allowCloud,false);
  assert.equal((await (await call(endpoint,undefined,'two')).json()).allowCloud,true);
  const controlId=db.prepare('SELECT id FROM note_versions WHERE owner=?').get('one').id;
  assert.equal((await call('/api/source/'+controlId)).status,404);
  const backup=await (await call('/api/export')).json();
  assert.equal(validateExport(backup)[0].source_key,'~model-control-v1');
  assert.doesNotMatch(JSON.stringify(backup),/fake-fixture/);
  const before=await (await call('/api/agent/state',{})).json();
  assert.equal(before.modelReady,false);assert.equal(before.cloudStatus,'owner-disabled');
  const previousFetch=globalThis.fetch;let hits=0;
  globalThis.fetch=async()=>{hits++;throw Error('Provider must not be called');};
  try{
    const r=await call('/api/agent/chat',{
      id:'da0128ab-0121-47e4-8762-faee43abcc56',message:'仅为验收的合成问题。',useModel:true,useContext:true
    });
    assert.equal(r.ok,true);
    const out=await r.json();assert.equal(out.cloudIssue,'owner-disabled');assert.equal(out.mode,'evidence');
  }finally{globalThis.fetch=previousFetch;}
  assert.equal(hits,0);
});
