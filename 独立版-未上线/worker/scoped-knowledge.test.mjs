import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import worker from '../dist/server/index.js';
import {restoreLocal,validateExport} from '../scripts/restore-local.mjs';
const schema=readFileSync(new URL('../drizzle/0000_knowledge.sql',import.meta.url),'utf8');
const D1=sql=>({prepare(query){return {bind(...args){return {
  first:async()=>sql.prepare(query).get(...args),
  all:async()=>({results:sql.prepare(query).all(...args)}),
  run:async()=>({meta:{changes:sql.prepare(query).run(...args).changes}})
};}};}});
async function send(sql,path,owner,body,extra={}){
  const response=await worker.fetch(new Request('https://scope.invalid'+path,{
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
    headers:{...(owner?{'oai-authenticated-user-id':owner}:{}),...(body?{'Content-Type':'application/json','X-Twin-Request':'1'}:{}),...extra}
  }),{DB:D1(sql)});
  return [response.status,response.headers.get('content-type').includes('json')?await response.json():await response.text()];
}
test('scoped knowledge prevents cross-space and cross-owner reads, preserves evidence and restores private data',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(schema);
  const dir=mkdtempSync(join(tmpdir(),'scope-restore-'));
  try{
    const call=async(action,p={},owner='owner',headers={})=>send(sql,'/api/scoped-knowledge',owner,{action,...p},headers);
    const ok=async(...args)=>{const [code,value]=await call(...args);assert.equal(code,200,JSON.stringify(value));return value;};
    assert.equal((await send(sql,'/scoped-knowledge',''))[0],401);
    assert.match((await send(sql,'/scoped-knowledge','owner'))[1],/私有 · 空间所有者/u);
    assert.equal((await call('create-space',{confirm:true,name:'假空间'},'owner',{Origin:'https://other.invalid'}))[0],403);
    assert.equal((await call('create-space',{name:'未确认'}))[0],400);
    const first=(await ok('create-space',{confirm:true,name:'甲空间'})).space;
    const second=(await ok('create-space',{confirm:true,name:'乙空间'})).space;
    assert.equal(first.capture,false);assert.equal(first.recall,false);
    const makeBase=async(space,name)=>(await ok('create-base',{spaceId:space.id,name,confirm:true})).base;
    const a=await makeBase(first,'支持');const b=await makeBase(first,'执行');const c=await makeBase(second,'外部');
    const scope={spaceId:first.id,baseId:a.id};
    assert.equal((await ok('bases',{spaceId:first.id})).bases.length,2);
    assert.equal((await call('bases',{spaceId:first.id},'other'))[0],404);
    assert.equal((await call('capture-message',{...scope,text:'验证码绝密原文',confirm:true}))[0],403);
    const active=(await ok('policy',{spaceId:first.id,revision:1,capture:true,recall:true,confirm:true})).space;
    assert.equal((await call('policy',{spaceId:first.id,revision:1,capture:false,recall:false,confirm:true}))[0],409);
    const text='  A 库证据共享关键词 \n保留空格  ';
    const message=(await ok('capture-message',{...scope,text,confirm:true})).message;
    assert.equal(message.text,text);
    assert.equal((await call('create-faq',{...scope,baseId:b.id,question:'共享关键词',answer:'别的库',source:message.id,confirm:true}))[0],404);
    const faq=(await ok('create-faq',{...scope,question:'共享关键词',answer:'正式答案',source:message.id,confirm:true})).faq;
    const result=await ok('search',{...scope,query:'共享关键词'});
    assert.deepEqual(result.faqs.map(x=>x.id),[faq.id]);assert.equal(result.messages[0].text,text);
    const answer=await ok('ask',{...scope,question:'共享关键词？'});
    assert.equal(answer.kind,'faq');assert.equal(answer.faq.source,message.id);
    for(let i=0;i<40;i++)await ok('create-faq',{...scope,question:'补充问题 '+i,answer:'补充答复',confirm:true});
    assert.equal((await ok('ask',{...scope,question:'共享关键词！'})).faq.id,faq.id);
    const evidence=await ok('ask',{...scope,question:'相关证据呢？',keyword:'保留空格'});
    assert.equal(evidence.kind,'evidence');assert.equal(evidence.evidence[0].text,text);
    assert.deepEqual(await ok('ask',{...scope,baseId:b.id,question:'共享关键词？',keyword:'保留空格'}),{kind:'no-answer'});

    assert.equal((await ok('search',{spaceId:first.id,baseId:b.id,query:'共享关键词'})).messages.length,0);
    assert.equal((await ok('search',{spaceId:second.id,baseId:c.id,query:'共享关键词'})).faqs.length,0);
    assert.equal((await call('search',{spaceId:second.id,baseId:a.id,query:'共享关键词'}))[0],404);
    assert.equal((await call('source',{...scope,id:message.id},'other'))[0],404);
    assert.equal((await call('source',{...scope,baseId:b.id,id:message.id}))[0],404);
    const row=sql.prepare('SELECT id FROM note_versions WHERE source_key=?').get('~scope-msg-'+message.id);
    assert.equal((await send(sql,'/api/source/'+row.id,'owner'))[0],404);
    assert.deepEqual((await send(sql,'/api/search?q=共享关键词','owner'))[1].matches,[]);
    assert.equal((await call('remove-message',{...scope,id:message.id,confirm:true}))[0],409);
    await ok('policy',{spaceId:first.id,revision:active.revision,capture:false,recall:false,confirm:true});
    const paused=await ok('browse',scope);
    assert.equal(paused.messages.length,0);assert.equal(paused.faqs[0].source,null);
    assert.equal((await ok('ask',{...scope,question:'共享关键词？'})).faq.source,null);
    assert.deepEqual(await ok('ask',{...scope,question:'相关原文呢？',keyword:'保留空格'}),{kind:'no-answer'});

    assert.equal((await call('source',{...scope,id:message.id}))[0],403);
    const snapshot=(await send(sql,'/api/export','owner'))[1];
    const path=join(dir,'restored.sqlite');
    assert.equal(restoreLocal(snapshot,path),snapshot.records.length);
    const restored=new DatabaseSync(path);
    try{
      const [,data]=await send(restored,'/api/scoped-knowledge','local-owner',{action:'browse',...scope});
      const [,answer]=await send(restored,'/api/scoped-knowledge','local-owner',{action:'ask',...scope,question:'共享关键词'});
      assert.equal(answer.faq.answer,'正式答案');assert.equal(data.messages.length,0);
    }finally{restored.close();}
    const forged=structuredClone(snapshot);
    const faqRow=forged.records.find(x=>x.source_key==='~scope-faq-'+faq.id);
    faqRow.body=JSON.stringify({...JSON.parse(faqRow.body),spaceId:second.id,baseId:c.id});
    assert.throws(()=>validateExport(forged),/FAQ 原文不属于该库/u);
    await ok('remove-faq',{...scope,id:faq.id,confirm:true});
    await ok('remove-message',{...scope,id:message.id,confirm:true});
    assert.ok(!(await send(sql,'/api/export','owner'))[1].records.some(r=>r.source_key==='~scope-msg-'+message.id));
  }finally{sql.close();rmSync(dir,{recursive:true,force:true});}
});
test('Site identity receipt grants exact viewer only with revocation, no writes, no cross-scope reads, and no access on restore',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(schema);
  try{
    const s=(action,p={},who='owner')=>send(sql,'/api/scoped-knowledge',who,{action,...p});
    const a=(action,p={},who='owner',header={})=>send(sql,'/api/scoped-viewer',who,{action,...p},header);
    const result=async PromiseResponse=>{const [status,value]=await PromiseResponse;assert.equal(status,200,JSON.stringify(value));return value;};
    assert.equal((await send(sql,'/scoped-viewer',''))[0],401);
    assert.match((await send(sql,'/scoped-viewer','reader'))[1],/只读/u);
    const space=(await result(s('create-space',{confirm:true,name:'仅定向授权'}))).space;
    const other=(await result(s('create-space',{confirm:true,name:'其他空间'}))).space;
    const {base}=await result(s('create-base',{spaceId:space.id,name:'只读库',confirm:true}));
    const otherBase=(await result(s('create-base',{spaceId:other.id,name:'另一个库',confirm:true}))).base;
    const p={spaceId:space.id,baseId:base.id};
    await result(s('policy',{...p,revision:space.revision,capture:true,recall:true,confirm:true}));
    const msg=(await result(s('capture-message',{...p,text:'试验记录',confirm:true}))).message;
    const faq=(await result(s('create-faq',{...p,question:'试验',answer:'本库答复',source:msg.id,confirm:true}))).faq;
    assert.equal((await a('identity-receipt',{confirm:true},null))[0],401);
    assert.equal((await a('identity-receipt',{confirm:false},'reader'))[0],400);
    assert.equal((await a('grant',{...p,confirm:true,receipt:'0'.repeat(64)}))[0],400);
    const {receipt}=await result(a('identity-receipt',{confirm:true,owner:'not-verified'},'reader'));
    assert.equal((await a('grant',{...p,confirm:true,receipt},'different-owner'))[0],404);
    const {grantId}=await result(a('grant',{...p,confirm:true,receipt}));
    const g={...p,grantId};
    assert.equal((await a('grant',{spaceId:other.id,confirm:true,receipt}))[0],409);
    assert.equal((await a('viewer-browse',g,'reader',{'Origin':'https://foreign.invalid'}))[0],403);
    assert.equal((await a('viewer-browse',g,'different-reader'))[0],404);
    assert.equal((await a('viewer-browse',{...g,baseId:otherBase.id},'reader'))[0],404);
    assert.equal((await a('viewer-bases',{...g,spaceId:other.id},'reader'))[0],404);
    assert.equal((await s('bases',{...g},'reader'))[0],404);
    assert.equal((await a('capture-message',{...g,text:'不允许写入'},'reader'))[0],404);
    assert.equal((await a('revoke',{...g,confirm:true},'reader'))[0],404);
    assert.equal((await result(a('viewer-browse',g,'reader'))).faqs[0].id,faq.id);
    assert.equal((await result(a('viewer-source',{...g,id:msg.id},'reader'))).message.text,'试验记录');
    assert.equal((await result(a('grants',p))).grants.length,1);
    for(const who of ['owner','reader']){
      const snapshot=(await send(sql,'/api/export',who))[1];
      assert.ok(!snapshot.records.some(r=>r.source_key.startsWith('~scope-access-')));
      assert.ok(!JSON.stringify(snapshot).includes(receipt));
    }
    await result(a('revoke',{...g,confirm:true}));
    assert.equal((await a('viewer-browse',g,'reader'))[0],404);
    assert.equal((await a('grant',{...p,confirm:true,receipt}))[0],409);
    assert.deepEqual((await result(a('grants',p))).grants,[]);
  }finally{sql.close();}
});
