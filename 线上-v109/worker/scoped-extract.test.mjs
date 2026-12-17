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
test('Scoped extraction respects base/owner membership, recall, governance, explicit selection and deletion',async()=>{
  const {call,sql}=fixture(),api='/api/scoped-knowledge';
  const callAction=async(action,fields,owner='owner')=>call(api,{action,...fields},owner);
  const [,space0]=await callAction('create-space',{confirm:true,name:'合成空间'});
  const spaceId=space0.space.id;
  const [,base0]=await callAction('create-base',{spaceId,confirm:true,name:'A库'});
  const [,base1]=await callAction('create-base',{spaceId,confirm:true,name:'B库'});
  const baseId=base0.base.id,otherBase=base1.base.id;
  const context={spaceId,baseId};
  await callAction('policy',{spaceId,confirm:true,revision:1,capture:true,recall:true});
  const [,one]=await callAction('capture-message',{...context,confirm:true,text:'服务甲 → 写入 → 任意记录\n服务乙依赖于消息队列。'});
  const [,two]=await callAction('capture-message',{...context,baseId:otherBase,confirm:true,text:'另一个库的原文。'});
  const params={...context,kind:'graph',ids:[one.message.id],title:'合成关系'};
  const [code,p]=await callAction('curation-preview',params);
  assert.equal(code,200,JSON.stringify(p));assert.equal(p.items.length,2);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM note_versions WHERE source_key GLOB '~scope-curation-*'").get().n,0);
  assert.equal((await callAction('curation-preview',{...params,ids:[two.message.id]}))[0],404);
  assert.equal((await callAction('curation-preview',params,'another'))[0],404);
  assert.equal((await callAction('curation-save',{...params,digest:p.digest,selected:[0]}))[0],409);
  const args={...params,digest:p.digest,selected:[0],confirm:true};
  assert.equal((await callAction('curation-save',args))[0],200);
  const [,entry]=await callAction('curation-list',context);assert.equal(entry.results[0].items.length,1);
  assert.equal(entry.results[0].items[0].quote,'服务甲 → 写入 → 任意记录');
  assert.deepEqual((await callAction('curation-list',{...context,baseId:otherBase}))[1].results,[]);
  assert.equal((await call('/api/graph'))[1].facts.length,0);
  assert.equal((await call('/api/wiki',{action:'list'}))[1].pages.length,0);
  const wikiParams={...params,kind:'wiki',title:'合成草稿'};
  const [,wiki]=await callAction('curation-preview',wikiParams);
  assert.equal(wiki.items.length,2);
  assert.equal((await callAction('curation-save',{...wikiParams,digest:wiki.digest,selected:[1],confirm:true}))[0],200);
  await callAction('policy',{spaceId,confirm:true,revision:2,capture:true,recall:false});
  assert.equal((await callAction('curation-list',context))[0],403);
  await callAction('policy',{spaceId,confirm:true,revision:3,capture:true,recall:true});
  assert.equal((await callAction('curation-save',args))[0],409);
  assert.equal((await callAction('remove-message',{...context,id:one.message.id,confirm:true}))[0],200);
  assert.deepEqual((await callAction('curation-list',context))[1].results,[]);
  const [,backup]=await call('/api/export');
  assert.doesNotThrow(()=>validateBackup(backup));
});
