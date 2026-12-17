import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {toNotes} from '../web/archive.js';
import worker from '../dist/server/index.js';
const time='2024-05-21T06:36:18.000Z';
function fixture(){
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const DB={prepare:q=>({bind:(...a)=>({first:async()=>sql.prepare(q).get(...a),
    all:async()=>({results:sql.prepare(q).all(...a)}),run:async()=>({meta:{changes:sql.prepare(q).run(...a).changes}})})})};
  const call=async(path,p,owner='tester')=>{
    const headers={'oai-authenticated-user-id':owner,'Content-Type':'application/json','X-Twin-Request':'1'};
    const r=await worker.fetch(new Request('https://fixture.invalid'+path,{method:p===undefined?'GET':'POST',headers,body:p===undefined?undefined:JSON.stringify(p)}),{DB});
    const data=await r.json();assert.ok(r.ok,path+': '+JSON.stringify(data));return data;
  };
  const seed=async(id,messages,{owner='tester',branchKnown=true}={})=>{
    const [part]=await toNotes({provider:'ChatGPT',id,title:'模拟地理小测 '+id,created:time,archived:true,branchKnown,
      messages:messages.map(([role,text,branch=false])=>({role,text,branch:branchKnown?branch:null,time}))});
    return {id:(await call('/api/import',{...part,raw_only:true},owner)).id,part};
  };
  const ask=(message,owner)=>call('/api/agent/chat',{id:crypto.randomUUID(),message,useModel:false,useContext:false},owner);
  return {sql,call,seed,ask};
}

test('Historical answer: Egyptian capital paraphrases cite the actual answer rather than the quiz question',async()=>{
  const f=fixture();
  try{
    const a=await f.seed('quiz',[
      ['user','请用世界首都小测验练一练。'],
      ['assistant','好的，请问埃及的首都在哪里？'],
      ['user','不知道。'],
      ['assistant','埃及的首都是开罗。再来一个问题，请问澳大利亚的首都是哪里？']
    ]);
    await f.seed('noise',[
      ['assistant','古埃及的首都是底比斯。'],
      ['assistant','我猜埃及首都可能是别处。'],
      ['assistant','埃及的首都是亚历山大。',true]
    ]);
    const srcLine=a.part.body.split('\n').findIndex(l=>l.startsWith('埃及的首都是开罗。'))+1;
    for(const q of ['埃及首都在哪儿','埃及的首都在哪里？','请问埃及首都是什么城市？']){
      const r=await f.ask(q);
      assert.match(r.reply,/埃及的首都是开罗。/);
      assert.match(r.reply,/历史助手回复.*未重新核实/su);
      assert.doesNotMatch(r.reply,/再来一个问题|底比斯|亚历山大|请问埃及的首都在哪里/);
      assert.deepEqual(r.sources.map(x=>[x.id,x.line]),[[a.id,srcLine]]);
      const state=await f.call('/api/agent/state',{});
      assert.deepEqual(state.turns.at(-1).archiveAnswerCitations,[{source:a.id,line:srcLine}]);
    }
    const futureQuiz=await f.ask('澳大利亚首都在哪里？');
    assert.match(futureQuiz.reply,/没有找到可引用的历史答案/);
    assert.doesNotMatch(futureQuiz.reply,/开罗/);
    assert.equal((await f.call('/api/graph')).facts.length,0);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE source_key GLOB '~memory-*'").get().n,0);
    f.sql.prepare('DELETE FROM note_versions WHERE id=?').run(a.id);
    const removed=(await f.call('/api/agent/state',{})).turns.find(t=>t.user==='埃及首都在哪儿');
    assert.match(removed.reply,/原资料已不可用/u);
    assert.equal(removed.archiveAnswerCitations,undefined);
  }finally{f.sql.close();}
});

test('Historical answer: no archived answer, conflicting answers, and unrelated geography stay distinct',async()=>{
  const f=fixture();
  try{
    await f.seed('question-only',[['assistant','加拿大首都是什么？']]);
    await f.seed('other-account',[['assistant','加拿大的首都是渥太华。']],{owner:'somebody-else'});
    let r=await f.ask('加拿大首都在哪儿？');
    assert.match(r.reply,/没有找到可引用的历史答案/);assert.deepEqual(r.sources,[]);
    await f.seed('cap-north',[['assistant','加拿大的首都是渥太华。']]);
    r=await f.ask('加拿大首都在哪？');assert.match(r.reply,/渥太华/);
    await f.seed('cap-conflict',[['assistant','加拿大的首都是某城。']]);
    r=await f.ask('加拿大首都在哪儿？');
    assert.match(r.reply,/历史答案不一致/);assert.equal(r.sources.length,2);
    assert.match(r.reply,/渥太华/);assert.match(r.reply,/某城/);
  }finally{f.sql.close();}
});
