import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import worker from '../dist/server/index.js';
import {validateBackup} from '../web/backup-validation.mjs';
function fixture({beforeFirst=()=>{}}={}){
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const DB={prepare:q=>({bind:(...a)=>({first:async()=>{beforeFirst(sql,q,a);return sql.prepare(q).get(...a);},all:async()=>({results:sql.prepare(q).all(...a)}),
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

test('Wiki and graph flag conflicting selected settings, replay once, and withhold stale evidence without blocking original lookup',async()=>{
  const {call,sql}=fixture(),api='/api/scoped-knowledge';
  const act=(action,fields={})=>call(api,{action,...fields});
  const ok=async(action,fields={})=>{
    const [code,result]=await act(action,fields);
    assert.equal(code,200,JSON.stringify(result));return result;
  };
  async function scope(name){
    const {space}=await ok('create-space',{confirm:true,name});
    await ok('policy',{spaceId:space.id,confirm:true,revision:space.revision,capture:true,recall:true});
    const {base}=await ok('create-base',{spaceId:space.id,confirm:true,name:'同名知识库'});
    return {spaceId:space.id,baseId:base.id};
  }
  const a=await scope('合成空间甲'),b=await scope('合成空间乙');
  const capture=async(ctx,text)=>(await ok('capture-message',{...ctx,confirm:true,text})).message.id;
  const ten='北辰服务 → 刷新间隔 → 10 分钟',five='北辰服务 → 刷新间隔 → 5 分钟';
  const first=await capture(a,ten),second=await capture(a,ten);
  const bItem=await capture(b,'北辰服务 → 刷新间隔 → 9 分钟');
  const prep=async(kind,ids,ctx=a)=>{
    const params={...ctx,kind,ids,title:'北辰服务设置'};
    return [params,await ok('curation-preview',params)];
  };
  const save=([p,r],selected=[0,1])=>ok('curation-save',{...p,digest:r.digest,selected,confirm:true});
  try{
    const graph=await prep('graph',[first,second]), wiki=await prep('wiki',[first,second]);
    assert.deepEqual(graph[1].conflicts,[]);assert.deepEqual(wiki[1].conflicts,[]);
    const savedGraph=await save(graph),savedWiki=await save(wiki);
    assert.equal((await save(await prep('graph',[second,first]))).id,savedGraph.id);
    assert.equal((await save(wiki)).id,savedWiki.id);
    assert.equal((await ok('curation-list',a)).results.length,2);
    assert.equal((await save(await prep('graph',[bItem],b),[0])).saved,1);
    const replacement=await capture(a,five);
    const [params,conflict]=await prep('graph',[second,replacement]);
    assert.deepEqual(new Set(conflict.conflicts[0].values),new Set(['10 分钟','5 分钟']));
    assert.equal((await act('curation-save',{...params,digest:conflict.digest,selected:[0],confirm:true}))[0],409);
    const [,wikiConflict]=await prep('wiki',[second,replacement]);
    assert.deepEqual(new Set(wikiConflict.conflicts[0].values),new Set(['10 分钟','5 分钟']));
    const lookup=await ok('ask',{...a,question:'之前怎么设的？',keyword:'5 分钟'});
    assert.equal(lookup.evidence[0].text,five);
    const [staleP,stale]=await prep('graph',[first,second]);
    await ok('remove-message',{...a,id:first,confirm:true});
    assert.equal((await act('curation-save',{...staleP,digest:stale.digest,selected:[0,1],confirm:true}))[0],409);
    const partial=await ok('curation-list',a);
    assert.equal(partial.unavailableCount,2);assert.ok(partial.results.every(x=>x.missingEvidence===1));
    assert.ok(partial.results.every(x=>x.items.every(i=>i.source!==first)));
    const corroborated=await capture(a,five);
    const candidate=await prep('graph',[replacement,corroborated]);
    assert.equal(candidate[1].conflicts.length,0);
    assert.equal((await ok('curation-list',a)).results.length,2,'preview does not activate results');
    await save(candidate);await save(await prep('wiki',[replacement,corroborated]));
    const unaffected=await ok('curation-list',b);
    assert.equal(unaffected.results.length,1);assert.equal(unaffected.results[0].items[0].source,bItem);
    const [,backup]=await call('/api/export');assert.doesNotThrow(()=>validateBackup(backup));
  }finally{sql.close();}
});


test('scoped curation cannot commit after an unselected preview input changes during save',async()=>{
  let victim=null;
  const {call,sql}=fixture({beforeFirst(db,query){
    if(victim&&query.includes('ON CONFLICT(owner,source_key,rev) DO UPDATE SET source_key')){
      db.prepare('DELETE FROM note_versions WHERE owner=? AND source_key=?').run('owner','~scope-msg-'+victim);
      victim=null;
    }
  }});
  const act=(action,fields)=>call('/api/scoped-knowledge',{action,...fields});
  const ok=async(action,fields)=>{
    const [code,result]=await act(action,fields);
    assert.equal(code,200,JSON.stringify(result));return result;
  };
  try{
    const {space}=await ok('create-space',{name:'测试并发',confirm:true});
    const {base}=await ok('create-base',{spaceId:space.id,name:'资料',confirm:true});
    const ctx={spaceId:space.id,baseId:base.id};
    await ok('policy',{...ctx,confirm:true,revision:space.revision,capture:true,recall:true});
    const ids=[];
    for(const text of ['选用的原文','不保存但参加预览的原文'])
      ids.push((await ok('capture-message',{...ctx,text,confirm:true})).message.id);
    const params={...ctx,kind:'wiki',ids,title:'并发预览'};
    const preview=await ok('curation-preview',params);
    const selected=preview.items.findIndex(i=>i.source===ids[0]);assert.ok(selected>=0);
    victim=ids[1];
    assert.equal((await act('curation-save',{...params,confirm:true,selected:[selected],digest:preview.digest}))[0],409);
    assert.equal(victim,null);
    assert.equal((await ok('curation-list',ctx)).results.length,0);
  }finally{sql.close();}
});
