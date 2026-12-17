import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {toNotes} from '../web/archive.js';
import worker from '../dist/server/index.js';

function fixture(){
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const DB={prepare:q=>({bind:(...a)=>({first:async()=>sql.prepare(q).get(...a),
    all:async()=>({results:sql.prepare(q).all(...a)}),run:async()=>({meta:{changes:sql.prepare(q).run(...a).changes}})})})};
  const env={DB,OPENAI_MODEL:'synthetic-not-used',OPENAI_API_KEY:'synthetic-not-used'};
  const call=async(path,p,owner='owner')=>{
    const h={'oai-authenticated-user-id':owner,'Content-Type':'application/json','X-Twin-Request':'1'};
    const res=await worker.fetch(new Request('https://fixture.invalid'+path,{method:p===undefined?'GET':'POST',headers:h,body:p===undefined?undefined:JSON.stringify(p)}),env);
    const data=await res.json();assert.ok(res.ok,path+': '+JSON.stringify(data));return data;
  };
  const chat=async(message,props={},owner='owner')=>{
    const id=crypto.randomUUID();
    return {id,reply:await call('/api/agent/chat',{id,message,useModel:false,useContext:false,...props},owner)};
  };
  const archive=async(id,title,messages,{owner='owner',created='2026-12-01T00:00:00.000Z',branchKnown=true}={})=>{
    const parts=await toNotes({provider:'ChatGPT',id,title,created,archived:true,branchKnown,
      messages:messages.map(x=>({time:created,branch:branchKnown?false:null,...x}))});
    const ids=[];
    for(const x of parts)ids.push((await call('/api/import',{...x,raw_only:true},owner)).id);
    return {parts,ids};
  };
  return {sql,call,chat,archive};
}

test('Title lookup groups current parts, opens exact user lines, and never needs graph relationships or a model',async()=>{
  const f=fixture();
  try{
    const title='北斗演练文档';
    const {parts,ids}=await f.archive('split',title,[{role:'assistant',text:'模拟占位'.repeat(4200)},{role:'user',text:'桔灯隔离方案先在测试环境验证。'}]);
    const part=parts.findIndex(x=>x.body.includes('桔灯隔离'));
    assert.ok(part>0,'the supporting line is not in the first part');
    const {reply}=await f.chat('帮我找历史聊天《'+title+'》',{useModel:true,useContext:true});
    assert.equal(reply.mode,'evidence');
    assert.match(reply.reply,/按标题找到了这段历史聊天/);
    assert.match(reply.reply,/桔灯隔离方案/);
    assert.equal(reply.sources[0].id,ids[part]);assert.equal(reply.choices,0);
    assert.equal(reply.scopeOptions,undefined);
    const state=await f.call('/api/agent/state',{});
    assert.deepEqual(state.turns.at(-1).archiveTitleCitation,{source:ids[part],line:reply.sources[0].line});
    assert.equal((await f.call('/api/graph')).facts.length,0);
    const direct=await f.chat('帮我找 '+title);assert.equal(direct.reply.sources[0].id,ids[part]);
    assert.equal((await f.chat(title)).reply.sources[0].id,ids[part]);
    const copied=await f.chat('找历史聊天：'+parts[part].title);assert.equal(copied.reply.sources[0].id,ids[part]);
    assert.doesNotMatch((await f.chat('查历史聊天《完全不存在的标题》')).reply.reply,/桔灯隔离/);
    assert.match((await f.chat('查历史聊天《完全不存在的标题》')).reply.reply,/没有找到这个完整标题/);
    await f.archive('assistant-only','仅助手的聊天',[{role:'assistant',text:'助手提出这个结论。'}]);
    assert.match((await f.chat('历史聊天：仅助手的聊天')).reply.reply,/找到了这段历史聊天的标题，但没有/);
    await f.archive('unknown','分支未核对的聊天',[{role:'user',text:'这里不能作为当前原话。'}],{branchKnown:false});
    assert.match((await f.chat('历史聊天：分支未核对的聊天')).reply.reply,/但没有可安全核对的原话/);
    f.sql.prepare('DELETE FROM note_versions WHERE id=?').run(ids[part]);
    const refreshed=await f.call('/api/agent/state',{});
    assert.match(refreshed.turns.find(x=>x.id===reply.id).reply,/原资料已不可用/);
    assert.equal(refreshed.turns.find(x=>x.id===reply.id).archiveTitleCitation,undefined);
  }finally{f.sql.close();}
});

test('Same archive title with different identifiers requires a turn-bound choice; stale and foreign choices fail closed',async()=>{
  const f=fixture();
  try{
    const title='同名演练会谈';
    const a=await f.archive('alpha',title,[{role:'user',text:'北组先做缓存验证。'}]);
    const b=await f.archive('beta',title,[{role:'user',text:'南组先做队列验证。'}],{created:'2026-12-02T00:00:00.000Z'});
    await f.archive('other-owner',title,[{role:'user',text:'此为另一账户，不能被引用。'}],{owner:'other'});
    let {id,reply}=await f.chat('查历史聊天《'+title+'》');
    assert.match(reply.reply,/找到了同名的历史聊天/);
    assert.doesNotMatch(reply.reply,/队列|缓存/);
    assert.deepEqual(reply.sources,[]);
    assert.equal(reply.scopeOptions.titles.length,2);
    assert.match(reply.scopeOptions.titles[0],/2026-12-02/);
    assert.match(reply.scopeOptions.titles[1],/2026-12-01/);
    const payload={id,choice:1,stamp:reply.scopeOptions.stamp,confirm:true};
    assert.equal((await f.call('/api/agent/scope-choice',payload,'other')).status,'unavailable');
    const picked=await f.call('/api/agent/scope-choice',payload);
    assert.equal(picked.source,b.ids[0]);assert.match(picked.text,/南组/);
    assert.doesNotMatch(JSON.stringify(picked),/北组|另一账户/);
    f.sql.prepare('DELETE FROM note_versions WHERE id=?').run(b.ids[0]);
    assert.equal((await f.call('/api/agent/scope-choice',payload)).status,'unavailable');
    const next=await f.chat('查历史聊天《'+title+'》');assert.equal(next.reply.sources[0].id,a.ids[0]);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE source_key GLOB '~memory-*' OR facts <> '[]'").get().n,0);
  }finally{f.sql.close();}
});
