import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {toNotes} from '../web/archive.js';
import {archiveRecords,ARCHIVE_V2} from '../web/archive-format.mjs';
const archiveMessage=(role,text,{time='',branch=false,attachmentCount=0}={})=>({role,text,time,branch,attachmentCount});
const archiveNote=async(id,messages,branchKnown=true)=>(await toNotes({provider:'ChatGPT',id,title:'归档 '+id,
  archived:true,created:'',branchKnown,messages}))[0];
import worker from '../dist/server/index.js';
const D1 = {
  from(sqlite){
    return {prepare(sql){
      return {bind(...args){
        return {first:async()=>sqlite.prepare(sql).get(...args),all:async()=>({results:sqlite.prepare(sql).all(...args)}),
          run:async()=>({meta:{changes:sqlite.prepare(sql).run(...args).changes}})};
      }};
    }};
  }
};
const note = {source:'synthetic-only',title:'虚构笔记',body:'订单通知 Worker 的最大重试次数为 3 次。\n  我想保留这一句话，包括空格。  \n'};
const more={...note,body:note.body.replace('3 次','5 次')};
async function call(db,path,owner='test-owner',payload,moreHeaders={}){
  const headers = owner?{'oai-authenticated-user-id':owner}:{};
  if(payload!==undefined)Object.assign(headers,{'Content-Type':'application/json','X-Twin-Request':'1'});
  Object.assign(headers,moreHeaders);
  const r=await worker.fetch(new Request('https://example.invalid'+path,{headers,method:payload===undefined?'GET':'POST',body:payload===undefined?undefined:JSON.stringify(payload)}),{DB:db});
  return [r.status,r.headers.get('Content-Type').includes('json')?await r.json():await r.text()];
}
test('private archive, graph versions, exact evidence, export, isolation and delete',async ()=>{
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sql);
  assert.equal((await call(db,'/',null))[0],401);
  assert.match((await call(db,'/'))[1],/仅存原文/u);
  assert.equal((await call(db,'/api/import','test-owner',note,{Origin:'https://foo.invalid'}))[0],403);
  assert.equal((await call(db,'/api/import','test-owner',note,{'X-Twin-Request':''}))[0],403);
  const [rawStatus,raw]=await call(db,'/api/import','test-owner',{...note,raw_only:true});
  assert.equal(rawStatus,201);assert.equal(raw.facts,0);
  assert.equal((await call(db,'/api/graph'))[1].facts.length,0);
  assert.equal((await call(db,'/api/source/'+raw.id))[1].body,note.body);
  assert.equal((await call(db,'/api/source/'+raw.id,'other'))[0],404);
  const [, proposed]=await call(db,'/api/suggest','test-owner',note);
  assert.equal(proposed.proposals.length,1);
  assert.equal(proposed.proposals[0].evidence,note.body.split('\n')[0]);
  assert.equal((await call(db,'/api/import','test-owner',{...more,accepted_lines:[1],review_digest:proposed.review_digest}))[0],400);
  const [,v2]=await call(db,'/api/import','test-owner',{...note,accepted_lines:[1],review_digest:proposed.review_digest});
  assert.equal(v2.revision,2);
  const [,next]=await call(db,'/api/suggest','test-owner',more);
  const input={...more,accepted_lines:[1],review_digest:next.review_digest};
  const [,v3]=await call(db,'/api/import','test-owner',input);assert.equal(v3.revision,3);
  assert.equal((await call(db,'/api/import','test-owner',input))[1].unchanged,true);
  const [,graph]=await call(db,'/api/graph');
  assert.equal(graph.facts[0].object,'5');
  assert.equal((await call(db,'/api/graph?history=1'))[1].facts[1].object,'3');
  assert.equal((await call(db,'/api/search?q='+encodeURIComponent('我想保留')))[1].matches.length,3);
  assert.equal((await call(db,'/api/export'))[1].records[0].body,note.body);
  assert.equal((await call(db,'/api/export','other'))[1].records.length,0);
  assert.equal((await call(db,'/api/delete','other',{id:v3.id,confirm:true}))[1].deleted,0);
  assert.equal((await call(db,'/api/delete','test-owner',{id:v3.id,confirm:true}))[1].deleted,3);
  assert.equal((await call(db,'/api/export'))[1].records.length,0);
});

test('Agent records actual turns, proposes only the user text, and changes confirmed memory only after review',async ()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));const db=D1.from(sql);
  const rpc=(op,p={},owner='test-owner')=>call(db,op,owner,p);
  const send=async(message,id=crypto.randomUUID())=>{const [code,r]=await rpc('/api/agent/chat',{id,message});assert.equal(code,200);return {...r,token:id};};
  const pp=async id=>(await rpc('/api/twin/propose',{source:id}))[1].choices;
  const track=async(source,line,expected,confirm=true)=>{
    const [,now]=await rpc('/api/twin/history',{topic:'学习计划'});
    return rpc('/api/twin/confirm',{source,line,expected,expectedId:now.entries[0]?.id??0,confirm,topic:'学习计划'});
  };
  const first='  我已决定：学习计划：每周练习 Java 两次。  ';
  const a=await send(first);
  assert.equal(a.mode,'evidence');assert.equal(a.choices,1);
  assert.equal((await rpc('/api/agent/state'))[1].turns[0].user,first);
  assert.equal((await rpc('/api/agent/state'))[1].modelReady,false);
  assert.equal((await rpc('/api/agent/state',{},'other'))[1].turns.length,0);
  assert.equal((await rpc('/api/agent/state',{},null))[0],401);
  assert.equal((await rpc('/api/twin/propose',{source:a.id},'other'))[0],404);
  assert.equal((await rpc('/api/agent/chat',{id:a.token,message:first}))[1].duplicate,true);
  assert.equal((await rpc('/api/agent/chat',{id:a.token,message:'另一个消息'}))[0],409);
  assert.deepEqual((await rpc('/api/twin/history'))[1].entries,[]);
  const [from]=(await pp(a.id));assert.equal(from.quote,first);assert.equal(from.line,2);
  assert.equal((await track(a.id,2,0,false))[0],400);
  assert.equal((await track(a.id,7,0))[0],400);
  assert.equal((await track(a.id,2,0))[1].revision,1);
  const b=await send('我正在考虑：学习计划：改成每周练习三次。');
  assert.equal((await track(b.id,2,1))[1].saved,false);
  const c=await send('我已决定：学习计划：现在每周练习三次。');
  assert.equal((await track(c.id,2,0))[0],409);
  assert.equal((await track(c.id,2,1))[1].revision,2);
  const prior=(await rpc('/api/twin/history',{topic:'学习计划'}))[1].entries;
  assert.deepEqual(prior.map(e=>e.rev),[2,1]);assert.equal(prior[0].source,c.id);
  assert.match((await send('我的学习计划是什么？')).reply,/现在每周练习三次.*来源/u);
  assert.equal((await rpc('/api/twin/ask',{query:'不知道的内容'}))[1].known,false);
  const graph=(await call(db,'/api/graph'))[1];
  assert.equal(graph.facts[0].version_id,c.id);assert.equal(graph.facts[0].line_no,2);
  assert.equal((await rpc('/api/twin/score',{source:c.id,correct:false}))[1].recorded,true);
  assert.equal((await rpc('/api/twin/score',{source:c.id,correct:true}))[1].recorded,true);
  assert.deepEqual((await rpc('/api/twin/stats'))[1],{attempts:2,correct:1});
  assert.equal((await rpc('/api/import',{source:'~memory-bypass',title:'绕过',body:'不允许',raw_only:true}))[0],400);
  assert.equal((await rpc('/api/delete',{id:c.id,confirm:true}))[1].deleted,6);
  assert.equal((await rpc('/api/twin/history',{topic:'学习计划'}))[1].entries[0].rev,1);
  assert.deepEqual((await rpc('/api/twin/stats'))[1],{attempts:0,correct:0});
  sql.close();
});
test('Cloud-model path is opt-in, transcript is saved first, and only approved context is sent',async ()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));const db=D1.from(sql);
  const calls=[];const realFetch=globalThis.fetch;
  const output='我已决定：不该进入用户记忆。';let modelFailed=false;
  globalThis.fetch=async(url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    const b=JSON.parse(init.body);assert.equal(b.store,false);
    const msg=JSON.parse(b.input);
    assert.ok(sql.prepare('SELECT count(*) n FROM note_versions WHERE instr(body,?)>0').get(msg.current_message).n>0);
    calls.push(msg);
    return modelFailed?new Response('',{status:503}):Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:output}]}]});
  };
  try{
    await call(db,'/api/import','test-owner',{...note,body:'测试主题 资料特有文本。',raw_only:true});
    async function ask(message,useModel,useContext){
      const res=await worker.fetch(new Request('https://example.invalid/api/agent/chat',{method:'POST',headers:{
        'Content-Type':'application/json','X-Twin-Request':'1','oai-authenticated-user-id':'test-owner'
      },body:JSON.stringify({id:crypto.randomUUID(),message,useModel,useContext})}),{DB:db,OPENAI_API_KEY:'synthetic',OPENAI_MODEL:'fixture-model'});
      assert.equal(res.status,200);return res.json();
    }
    const a=await ask('测试主题',false,true);assert.equal(a.mode,'evidence');assert.equal(calls.length,0);
    const b=await ask('测试主题是什么？',true,false);assert.equal(b.reply,output);assert.equal(b.mode,'model');
    assert.deepEqual(calls[0].reference_data,[]);
    assert.deepEqual((await call(db,'/api/twin/propose','test-owner',{source:b.id}))[1].choices,[]);
    await ask('测试主题是什么？',true,true);
    assert.match(JSON.stringify(calls[1].reference_data),/资料特有文本/u);
    modelFailed=true;assert.equal((await ask('继续讲',true,false)).mode,'fallback');
  }finally{globalThis.fetch=realFetch;sql.close();}
});

test('Governor handles handoffs, owns the agent pause switch, and preserves owner-only access',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));const db=D1.from(sql);
  const rpc=(op,p={},owner='test-owner')=>call(db,op,owner,p);
  const send=async message=>(await rpc('/api/agent/chat',{id:crypto.randomUUID(),message}))[1];
  const chat=await send('我已决定：提升目标：每星期复盘两次。');
  await rpc('/api/twin/confirm',{source:chat.id,line:2,topic:'提升目标',expected:0,confirm:true});
  const consider=await send('我考虑：提升目标：每天复盘。');
  const [,approved]=await rpc('/api/twin/history',{topic:'提升目标'});
  assert.equal((await rpc('/api/twin/confirm',{source:consider.id,line:2,topic:'提升目标',expected:1,expectedId:approved.entries[0].id,confirm:true}))[1].saved,false);
  await send('查不到的主题');
  const ready=(await rpc('/api/governor/state'))[1];
  assert.equal(ready.policy.enabled,true);assert.equal(ready.profile.length,1);
  assert.deepEqual(ready.cases.map(c=>c.role),['dialogue','curator']);
  assert.doesNotMatch(JSON.stringify(ready.cases),/每天复盘|查不到的主题/u);
  assert.equal((await rpc('/api/governor/state',{},null))[0],401);
  assert.equal((await rpc('/api/governor/state',{},'other'))[1].profile.length,0);
  assert.equal((await rpc('/api/governor/policy',{enabled:false,expected:0}))[0],400);
  assert.equal((await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true}))[1].enabled,false);
  assert.equal((await rpc('/api/governor/policy',{enabled:true,expected:0,confirm:true}))[0],409);
  const paused=await send('我已决定：提升目标：每天复盘。');assert.equal(paused.choices,0);
  assert.match(paused.reply,/暂停分身调用/u);assert.deepEqual(paused.sources,[]);
  assert.equal((await rpc('/api/agent/state'))[1].turns.at(-1).user,'我已决定：提升目标：每天复盘。');
  assert.equal((await rpc('/api/governor/state'))[1].profile[0].value,'每星期复盘两次');
  assert.equal((await rpc('/api/governor/policy',{enabled:true,expected:1,confirm:true}))[1].enabled,true);
  assert.match((await send('我的提升目标是什么？')).reply,/每星期复盘两次/u);
  sql.close();
});

test('Shared Harness routes safe feedback, isolates counters, and runs rule checks without personal data',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));const db=D1.from(sql);
  const rpc=(op,p={},owner='test-owner')=>call(db,op,owner,p);
  const checks=(await rpc('/api/control/checks'))[1].checks;
  assert.equal(checks.length,8);assert.ok(checks.every(x=>x.passed));
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM note_versions').get().n,0);
  const token=crypto.randomUUID(), message='合成原文不可出现在遥测中';
  const [code,a]=await rpc('/api/agent/chat',{id:token,message});assert.equal(code,200);
  assert.equal((await rpc('/api/control/feedback',{source:a.id,kind:'outdated'},'other'))[0],404);
  assert.equal((await rpc('/api/control/feedback',{source:a.id,kind:'任意文本'}))[0],400);
  assert.deepEqual((await rpc('/api/control/feedback',{source:a.id,kind:'outdated'}))[1],{accepted:true});
  assert.equal((await rpc('/api/agent/chat',{id:token,message}))[1].duplicate,true);
  const runs=(await rpc('/api/control/run'))[1].items;
  assert.ok(runs.some(r=>r.label.includes('记忆过期')&&r.count===1));
  assert.ok(runs.some(r=>r.label.includes('同一请求')&&r.count===1));
  assert.deepEqual((await rpc('/api/control/run',{},'other'))[1].items,[]);
  assert.equal((await rpc('/api/control/run',{},null))[0],401);
  const logs=sql.prepare("SELECT source_key,body FROM note_versions WHERE source_key LIKE '~trace-%'").all();
  assert.doesNotMatch(JSON.stringify(logs),/合成原文|任意文本/u);
  assert.ok((await rpc('/api/twin/history'))[1].entries.length===0);
  assert.ok(!(await call(db,'/api/export'))[1].records.some(x=>x.source_key.startsWith('~trace-')));
  sql.close();
});

test('Archive lookup returns author and time, never current evidence from old or unknown branches',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sql);const post=(path,p)=>call(db,path,'alice',p);
  const current='每天约十万条，设备看板要保留半年。';
  const u=(text,opts)=>archiveMessage('user',text,opts);
  const a=await post('/api/import',await archiveNote('安装编译器失败',[
    u('tool INSTALL FAILURE'),u(current,{time:'2026-01-01T01:00:00.000Z'}),
    archiveMessage('assistant','建议分析库'),u('我已决定：看板：旧方案。',{branch:true}),u('我在考虑：看板：公园。')
  ]));
  const old=await post('/api/import',await archiveNote('分支指针无效',[u('我已决定：看板：未知方案。',{branch:null})],false));
  const [,found]=await post('/api/twin/ask',{query:'设备看板'});
  assert.equal(found.memories.length,0);assert.equal(found.evidence.length,1);
  assert.equal(found.evidence[0].excerpt,current);assert.equal(found.evidence[0].author,'user');
  assert.equal(found.evidence[0].time,'2026-01-01T01:00:00.000Z');
  assert.equal((await post('/api/twin/ask',{query:'分析库'}))[1].evidence[0].author,'assistant');
  for(const query of ['旧方案','未知方案'])assert.equal((await post('/api/twin/ask',{query}))[1].known,false);
  assert.match((await call(db,'/api/source/'+a[1].id,'alice'))[1].body,/旧方案/u);
  assert.equal((await post('/api/twin/propose',{source:old[1].id}))[1].choices.length,0);
  const candidates=(await post('/api/twin/propose',{source:a[1].id}))[1].choices;
  assert.deepEqual(candidates.map(x=>x.state),['considering']);
  assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
  sql.close();
});
test('Review queue uses source lines, 1/3 day intervals, and owner isolation',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sql);const post=(path,p)=>call(db,path,'alice',p);
  const [,a]=await post('/api/import',{...note,raw_only:true});
  assert.equal((await post('/api/twin/score',{source:a.id,line:99,correct:false}))[0],400);
  await post('/api/twin/score',{source:a.id,line:1,correct:false});
  await post('/api/twin/score',{source:a.id,line:2,correct:true});
  const [,r]=await post('/api/twin/reviews',{});
  assert.deepEqual(r.cards.map(x=>x.line),[1,2]);
  assert.ok(Date.parse(r.cards[0].due)-Date.now()>23*3600000);
  assert.ok(Date.parse(r.cards[1].due)-Date.now()>71*3600000);
  assert.deepEqual(Object.keys(r.cards[0]).sort(),['due','id','line','title']);
  await post('/api/twin/score',{source:a.id,line:1,correct:true});
  assert.equal((await post('/api/twin/reviews',{}))[1].cards.length,2);
  assert.deepEqual((await call(db,'/api/twin/reviews','other',{}))[1].cards,[]);
  await post('/api/delete',{id:a.id,confirm:true});
  assert.deepEqual((await post('/api/twin/reviews',{}))[1].cards,[]);
  sql.close();
});

test('Chosen source feedback changes a fresh answer only for that question and is reversible',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sql);const post=(path,p,owner='alice')=>call(db,path,owner,p);
  const add=async(source,body)=>(await post('/api/import',{source,title:source,body,raw_only:true}))[1];
  const ask=async message=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message}))[1];
  const original=await add('s1','看板状态：现行方案。');
  const reject=await add('s2','看板状态：历史草案。周末活动：试拍。');
  const response=await ask('看板状态');
  assert.match(response.reply,/历史草案/u);assert.match(response.reply,/现行方案/u);
  const p={source:response.id,citation:reject.id,kind:'evidence'};
  assert.equal((await post('/api/control/feedback',p,'bob'))[0],404);
  assert.equal((await post('/api/control/feedback',{...p,citation:999}))[0],400);
  assert.equal((await post('/api/control/feedback',p))[1].scoped,true);
  const retried=await ask('看板状态？');
  assert.doesNotMatch(retried.reply,/历史草案/u);assert.match(retried.reply,/现行方案/u);
  assert.match((await ask('周末活动')).reply,/试拍/u);
  assert.equal((await call(db,'/api/source/'+reject.id,'alice'))[1].body,'看板状态：历史草案。周末活动：试拍。');
  const [unchanged, oldReply]=await call(db,'/api/source/'+response.id,'alice');
  assert.equal(unchanged,200);assert.match(oldReply.body,/历史草案/u);
  assert.equal((await post('/api/control/feedback',{...p,active:false}))[1].active,false);
  assert.match((await ask('看板状态')).reply,/历史草案/u);
  assert.ok(original.id>0);sql.close();
});
test('Curator excludes a recent assistant line pasted without quotes, but accepts a new explicit decision',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sql);const post=(path,p)=>call(db,path,'alice',p);
  const line='我已决定：复盘日期：星期五。';
  const old=await post('/api/import',await archiveNote('重复措辞测试',[
    archiveMessage('assistant',line),archiveMessage('user',line+'\n这只是你提的吧？'),
    archiveMessage('user','我确认：复盘日期：星期六。')
  ]));
  const [,r]=await post('/api/twin/propose',{source:old[1].id});
  assert.deepEqual(r.choices.map(x=>x.value),['星期六']);
  assert.equal((await call(db,'/api/graph','alice'))[1].facts.length,0);
  assert.equal((await post('/api/twin/confirm',{source:old[1].id,line:r.choices[0].line,topic:'复盘日期',expected:0,confirm:true}))[1].saved,true);
  assert.equal((await post('/api/twin/ask',{query:'复盘日期'}))[1].memories[0].value,'星期六');
  assert.match((await call(db,'/api/source/'+old[1].id,'alice'))[1].body,/星期五/u);
  sql.close();
});

test('Imported decision provenance survives review and revision in evidence mode',async()=>{
  const sql=new DatabaseSync(':memory:');
  try {
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql);
    const post=(path,p)=>call(db,path,'alice',p);
    const topic='演练日期';
    const initial='我已决定：演练日期：周四。';
    const revised='我已决定：演练日期：周日。';
    const note=await archiveNote('模拟归档',[
      archiveMessage('user',initial,{time:'2026-01-01T10:00:00.000Z'}),
      archiveMessage('assistant','我已决定：演练日期：周五。'),
      archiveMessage('user','我在考虑：演练日期：周六。'),
      archiveMessage('user','我已决定：演练日期：周二。',{branch:true}),
      archiveMessage('user',revised,{time:'2026-01-05T10:00:00.000Z'})
    ]);
    const [a,b,c,d,e]=archiveRecords(note.body).map(x=>x.line);
    const archive=await post('/api/import',note);
    assert.equal(archive[0],201);
    const source=archive[1].id;
    const [,proposal]=await post('/api/twin/propose',{source});
    assert.deepEqual(proposal.choices.map(x=>[x.line,x.state,x.value]),[
      [a,'decided','周四'],[c,'considering','周六'],[e,'decided','周日']
    ]);
    const confirm=async(line,expected)=>{
      const [,now]=await post('/api/twin/history',{topic});
      return post('/api/twin/confirm',{source,line,expected,expectedId:now.entries[0]?.id??0,topic,confirm:true});
    };
    assert.equal((await confirm(b,0))[0],400);
    assert.equal((await confirm(d,0))[0],400);
    assert.equal((await confirm(a,0))[1].revision,1);
    assert.equal((await confirm(c,1))[1].saved,false);
    assert.equal((await confirm(e,1))[1].revision,2);
    const [,answer]=await post('/api/twin/ask',{query:topic});
    assert.deepEqual(answer.memories.map(x=>[x.source,x.line,x.state,x.value]),[[source,e,'decided','周日']]);
    const [,old]=await post('/api/twin/ask',{query:'周四'});
    assert.equal(old.memories.length,0);
    assert.deepEqual(old.evidence.map(x=>[x.id,x.line,x.author,x.time,x.excerpt]),[
      [source,a,'user','2026-01-01T10:00:00.000Z',initial]
    ]);
    const [,history]=await post('/api/twin/history',{topic});
    assert.deepEqual(history.entries.map(x=>[x.rev,x.source,x.line,x.value]),[[2,source,e,'周日'],[1,source,a,'周四']]);
    const [,dialogue]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'演练日期是什么？'});
    assert.equal(dialogue.mode,'evidence');
    assert.match(dialogue.reply,/已决定.*周日/u);
    assert.doesNotMatch(dialogue.reply,/周[二四五六]/u);
    // Both confirmed revisions share a source ID, but different immutable original lines.
    const [,original]=await call(db,'/api/source/'+source,'alice');
    assert.equal(original.body.split('\n')[e-1],revised);
  } finally { sql.close(); }
});

test('Dialogue change queue compares exact owner evidence without promoting it',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql);
    const post=(path,p={},owner='alice')=>call(db,path,owner,p);
    const send=async (message,owner)=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message},owner))[1];
    const activity='学习时间', compare='/api/twin/changes';
    const old=await send('我已决定：学习时间：每周四。');
    assert.equal((await post('/api/twin/confirm',{source:old.id,line:2,topic:activity,expected:0,confirm:true}))[1].revision,1);
    assert.deepEqual((await post(compare))[1].changes,[]);
    await send('我已决定：学习时间：每周四。'); // Same value is not a change.
    assert.deepEqual((await post(compare))[1].changes,[]);
    const quote='我在考虑：学习时间：每周六。';
    const tentative=await send(quote);
    const [pending]=(await post(compare))[1].changes;
    assert.deepEqual([pending.source,pending.line,pending.quote,pending.kind],[tentative.id,2,quote,'tentative']);
    assert.deepEqual([pending.current.source,pending.current.line,pending.current.value],[old.id,2,'每周四']);
    assert.deepEqual((await post(compare,{},'bob'))[1].changes,[]);
    await send('我确认：摄影主题：拍雨天。','bob');
    const archive=(await post('/api/import',{source:'archive-queue-manual',title:'归档说明',raw_only:true,
      body:'来源：ChatGPT · 已归档\n分支核对：已核对\n[时间未记录] 我：\n我已决定：摄影主题：拍街灯。'}))[1];
    assert.ok(archive.id);
    assert.equal((await post(compare))[1].changes.length,1);
    const latest=await send('我已决定：学习时间：每周日。');
    const result=(await post(compare))[1].changes;
    assert.deepEqual(result.map(x=>[x.source,x.kind]),[[latest.id,'change']]);
    const [,approved]=await post('/api/twin/history',{topic:activity});
    assert.equal(approved.entries[0].value,'每周四');
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await post(compare))[1],{paused:true,changes:[]});
    await post('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.equal((await post('/api/twin/confirm',{source:latest.id,line:2,topic:activity,expected:1,expectedId:approved.entries[0].id,confirm:true}))[1].revision,2);
    assert.deepEqual((await post(compare))[1].changes,[]);
    await send('我已决定：学习时间：周二。\n我在考虑：学习时间：周一。');
    assert.deepEqual((await post(compare))[1].changes,[]);
  }finally{sql.close();}
});

test('Workbench can look up exact private Site utterances without matching replies',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), own='alice', ask='/api/twin/ask';
    const post=(path,p,owner=own)=>call(db,path,owner,p);
    const raw='第一行  \r\n  星图用于练习构图。  ';
    const [,turn]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:raw});
    assert.equal(turn.mode,'evidence');
    assert.match(turn.reply,/不能替你补全/u);
    assert.equal((await post(ask,{query:'星图'}))[1].known,false);
    const [,result]=await post(ask,{query:'星图',includeDialogue:true});
    assert.equal(result.known,true);
    assert.deepEqual(result.memories,[]);
    assert.equal(result.evidence.length,1);
    const e=result.evidence[0];
    assert.deepEqual([e.id,e.author,e.origin,e.line,e.excerpt],[turn.id,'user','dialogue',3,'  星图用于练习构图。  ']);
    const [,source]=await call(db,'/api/source/'+e.id,own);
    assert.ok(source.body.includes(raw));
    assert.equal((await post(ask,{query:'不能替你补全',includeDialogue:true}))[1].known,false);
    assert.equal((await post(ask,{query:'星图',includeDialogue:true},'bob'))[1].known,false);
  }finally{sql.close();}
});

test('Stale approval cannot overwrite an unrelated memory with the same revision number',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), topic='演练时间';
    const post=(path,p={})=>call(db,path,'alice',p);
    const send=async value=>(await post('/api/agent/chat',{message:'我已决定：'+topic+'：'+value+'。',id:crypto.randomUUID()}))[1].id;
    const current=async()=>(await post('/api/twin/history',{topic}))[1].entries[0];
    const approval=(source,v)=>({source,line:2,topic,expected:v?.rev??0,expectedId:v?.id??0,confirm:true});
    const confirm=p=>post('/api/twin/confirm',p);
    const thursday=await send('周四'), friday=await send('周五'), saturday=await send('周六'), sunday=await send('周日');
    assert.equal((await confirm(approval(thursday)))[1].revision,1);
    assert.equal((await confirm(approval(friday,await current())))[1].revision,2);
    const v2=await current(), oldRequest=approval(saturday,v2);
    assert.ok((await post('/api/delete',{id:friday,confirm:true}))[1].deleted>0);
    assert.equal((await confirm(approval(sunday,await current())))[1].revision,2);
    const newV2=await current();
    assert.notEqual(newV2.id,v2.id);
    assert.equal((await confirm(oldRequest))[0],409);
    assert.equal((await confirm({...approval(saturday,newV2),expectedId:undefined}))[0],409);
    const [,before]=await call(db,'/api/graph','alice');
    assert.deepEqual(before.facts.filter(x=>x.relation===topic).map(x=>x.object),['周日']);
    assert.equal((await confirm(approval(saturday,newV2)))[1].revision,3);
    assert.equal((await confirm(approval(saturday,newV2)))[0],409);
  }finally{sql.close();}
});

test('Evidence mode distinguishes missing attachments from literal original words',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), post=(path,p)=>call(db,path,'alice',p);
    const note=await archiveNote('模拟图像引用',[
      archiveMessage('user','按两张图画。',{attachmentCount:2}),
      archiveMessage('user','普通记录。'),
      archiveMessage('assistant','这是助手写的图像描述。')
    ]);
    assert.equal((await post('/api/import',note))[0],201);
    const ask=async query=>(await post('/api/twin/ask',{query}))[1];
    const [quoted]=(await ask('两张图')).evidence;
    assert.deepEqual([quoted.author,quoted.excerpt,quoted.attachmentCoverage],['user','按两张图画。','omitted']);
    assert.equal((await ask('普通记录')).evidence[0].attachmentCoverage,'unknown');
    assert.equal((await ask('图像描述')).evidence[0].author,'assistant');
    assert.equal((await ask('未导入文件本体')).known,false);
  }finally{sql.close();}
});

test('Local dialogue membrane records exact raw text before inference and rejects revoked or unowned permits',async()=>{
  const {turnWithLocalReply}=await import('../web/local-dialogue.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), owner='alice', id=crypto.randomUUID(), message='  测试内容。\r\n 应保留空白。  ';
    const rpc=async(path,p,as=owner)=>(await call(db,path,as,p))[1];
    const consent={id,confirmLocal:true};
    assert.deepEqual(await rpc('/api/agent/local-permit',consent),{allowed:false,revision:0});
    assert.equal((await call(db,'/api/agent/local-permit',owner,{id}))[0],400);
    let calls=0;
    const deps={
      record:async p=>{
        assert.deepEqual(p,{id,message,useModel:false,useContext:false});
        return rpc('/api/agent/chat',p);
      },
      permit:p=>rpc('/api/agent/local-permit',p),
      runLocal:async text=>{
        calls++;
        assert.equal(text,message);
        const row=sql.prepare('SELECT body FROM note_versions WHERE owner=? AND source_key=? AND rev=1').get(owner,'~dialogue-'+id);
        assert.equal(row.body,'[你的原话]\n'+message);
        return '仅本机生成的测试回复';
      }
    };
    const skipped=await turnWithLocalReply({id,message},deps);
    assert.equal(skipped.reason,'not-selected');assert.equal(calls,0);
    const first=await turnWithLocalReply({id,message,confirmLocal:true},deps);
    assert.equal(first.localReply,'仅本机生成的测试回复');
    assert.equal(calls,1);
    assert.equal((await rpc('/api/agent/local-permit',consent,'bob')).allowed,false);
    const raw=(await rpc('/api/agent/state',{})).turns.at(-1);
    assert.equal(raw.user,message);assert.notEqual(raw.reply,first.localReply);
    assert.deepEqual((await rpc('/api/twin/history',{})).entries,[]);
    await assert.rejects(turnWithLocalReply({id,message,confirmLocal:true},{...deps,record:async()=>{throw Error('save failed');}}));
    assert.equal(calls,1);
    const interrupted=await turnWithLocalReply({id,message,confirmLocal:true},{...deps,runLocal:async ()=>{
      await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true});
      return '暂停后不能显示';
    }});
    assert.equal(interrupted.reason,'policy-changed');assert.equal(interrupted.localReply,null);
    assert.equal((await turnWithLocalReply({id,message,confirmLocal:true},deps)).reason,'paused');assert.equal(calls,1);
  }finally{sql.close();}
});

test('Local model assets stay private and use purpose-specific network policies',async()=>{
  const engine='/local/engine.js',assets='/local/artifacts';
  assert.equal((await call(undefined,engine,null))[0],401);
  assert.equal((await call(undefined,assets,null))[0],401);
  const get=path=>worker.fetch(new Request('https://private.example'+path,{headers:{'oai-authenticated-user-id':'synthetic'}}),{});
  const top=await get('/'), loader=await get(assets), local=await get(engine);
  for(const r of [top,loader,local])assert.equal(r.status,200);
  const policy=r=>r.headers.get('Content-Security-Policy');
  assert.match(policy(top),/connect-src 'self';/u);
  assert.match(policy(top),/frame-src 'self'; worker-src 'self'/u);
  assert.doesNotMatch(policy(top),/wasm-unsafe-eval|huggingface|jsdelivr/u);
  assert.match(policy(loader),/script-src 'sha256-[^']+'; connect-src https:\/\/cdn.jsdelivr.net https:\/\/huggingface.co/u);
  assert.match(policy(local),/connect-src blob:;/u);
  assert.doesNotMatch(policy(local),/https?:|connect-src 'self'/u);
  const markup=await loader.text(), script=/<script>([\s\S]*?)<\/script>/u.exec(markup)[1];
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(script));
  assert.ok(policy(loader).includes(Buffer.from(digest).toString('base64')));
  assert.match(await local.text(),/session|createChatCompletion/u);
});

test('Learning inbox survives refresh, supports undo, and still requires approved evidence for the graph',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), alice='alice';
    const post=(path,p={},owner=alice)=>call(db,path,owner,p);
    const send=async (message,owner=alice)=>{
      const [s,r]=await post('/api/agent/chat',{id:crypto.randomUUID(),message},owner);
      assert.equal(s,200);return r.id;
    };
    const q='/api/learning/inbox';
    const quote='  我已决定：阅读安排：每周六。  ';
    const one=await send('先记下一句。\r\n'+quote);
    await send('我已决定：另一账户：不可看到。','bob');
    assert.deepEqual((await post(q,{},'mallory'))[1].items,[]);
    const [,first]=await post(q);
    assert.deepEqual(first.items.map(r=>[r.source,r.line,r.quote]),[[one,3,quote]]);
    assert.deepEqual((await call(db,'/api/graph',alice))[1].facts,[]);
    const mark=hidden=>post('/api/learning/dismiss',{source:one,line:3,hidden,confirm:true});
    assert.equal((await mark(true))[1].hidden,true);
    assert.deepEqual((await post(q))[1].items,[]);
    assert.equal((await post(q,{hidden:true}))[1].items[0].source,one);
    assert.equal((await mark(false))[1].hidden,false);
    assert.equal((await post(q))[1].items[0].source,one);
    assert.equal((await post('/api/twin/confirm',{source:one,line:3,topic:'阅读安排',expected:0,confirm:true}))[1].saved,true);
    assert.deepEqual((await post(q))[1].items,[]);
    assert.equal((await call(db,'/api/graph',alice))[1].facts[0].object,'每周六');
    const old=await send('我确认：练习方式：做卡片。');
    sql.prepare("DELETE FROM note_versions WHERE owner=? AND source_key=?").run(alice,'~learn-'+old);
    assert.equal((await post('/api/learning/backfill',{}))[0],400);
    assert.equal((await post('/api/learning/backfill',{confirm:true}))[1].added,1);
    assert.equal((await post('/api/learning/backfill',{confirm:true}))[1].added,0);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    const paused=await send('我确认：暂停期间：原样记下来。');
    assert.equal((await post(q))[1].paused,true);
    await post('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    await post('/api/learning/backfill',{confirm:true});
    assert.ok(!(await post(q))[1].items.some(x=>x.source===paused));
    await post('/api/delete',{id:one,confirm:true});
    const remaining=(await call(db,'/api/export',alice))[1].records;
    assert.ok(!remaining.some(r=>r.source_key.startsWith('~hide-learn-'+one+'-')||r.source_key==='~learn-'+one));
  }finally{sql.close();}
});

test('Document intake supports exact text and evidence without claiming the file was a user utterance',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), owner='alice';
    assert.equal((await call(db,'/materials.mjs',null))[0],401);
    const [moduleStatus,bundle]=await call(db,'/materials.mjs',owner);
    assert.equal(moduleStatus,200);assert.match(bundle,/inspectMaterial/u);
    const body='  我已决定：文件示例：星图学习。  \r\n末行。  ';
    const payload={source:'document-'+('d'.repeat(40))+'-001',title:'[Markdown 原文] 样例.md',body,confirm:true,raw_only:false,accepted_lines:[1]};
    const post=(p,b)=>call(db,p,owner,b);
    assert.equal((await post('/api/documents/import',{...payload,confirm:false}))[0],400);
    assert.equal((await call(db,'/api/documents/import',null,payload))[0],401);
    const [s,written]=await post('/api/documents/import',payload);
    assert.equal(s,201);assert.equal(written.facts,0);
    assert.equal((await call(db,'/api/source/'+written.id,owner))[1].body,body);
    assert.equal((await call(db,'/api/source/'+written.id,'bob'))[0],404);
    assert.equal((await post('/api/documents/import',payload))[1].unchanged,true);
    assert.equal((await post('/api/documents/import',{...payload,source:payload.source.replace('001','002'),body:'   '}))[0],201);
    assert.deepEqual((await post('/api/twin/propose',{source:written.id}))[1].choices,[]);
    assert.equal((await post('/api/twin/confirm',{source:written.id,line:1,topic:'文件示例',expected:0,confirm:true}))[0],400);
    const [hit]=(await post('/api/twin/ask',{query:'星图学习'}))[1].evidence;
    assert.equal(hit.author,'document');assert.equal(hit.line,1);assert.equal(hit.excerpt,'  我已决定：文件示例：星图学习。  ');
    assert.deepEqual((await call(db,'/api/graph',owner))[1].facts,[]);
  }finally{sql.close();}
});

test('Graph explorer distinguishes current paths, historical neighbors, and physical evidence lines',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), owner='alice', route='/api/graph/explore';
    const post=(p,x,as=owner)=>call(db,p,as,x);
    const input=(source,body,as)=>post('/api/import',{source,title:source,body},as);
    const old=(await input('图谱测试一','构图 → 帮助 → 决定'))[1];
    const rev=(await input('图谱测试一','第一行是说明\n构图 → 引用 → 光线'))[1];
    const next=(await input('图谱测试二','光线 → 支持 → 决定'))[1];
    await input('隔离','构图 → 伪捷径 → 决定','bob');
    const args={mode:'path',start:'构图',end:'决定',directed:true,history:true};
    const [status,path]=await post(route,args);
    assert.equal(status,200);assert.equal(path.status,'found');assert.equal(path.history,false);
    assert.deepEqual(path.steps.map(x=>[x.from,x.to,x.proofs[0].version_id,x.proofs[0].line_no]),[
      ['构图','光线',rev.id,2],['光线','决定',next.id,1]
    ]);
    assert.ok(path.facts.every(f=>f.active===1));
    const reverse={...args,start:'决定',end:'构图'};
    assert.equal((await post(route,reverse))[1].status,'no-path');
    assert.ok((await post(route,{...reverse,directed:false}))[1].steps.every(s=>s.reverse));
    const neighborhood={mode:'neighbors',start:'构图',depth:1};
    assert.equal((await post(route,neighborhood))[1].facts.some(x=>x.version_id===old.id),false);
    const history=(await post(route,{...neighborhood,history:true}))[1];
    assert.equal(history.facts.find(x=>x.version_id===old.id).active,0);
    assert.ok(!history.facts.some(f=>f.relation==='伪捷径'));
    const choice=(await post(route,{...neighborhood,start:'构'}))[1];
    assert.equal(choice.status,'choose');assert.deepEqual(choice.matches.start,[{key:'构图',label:'构图'}]);
    assert.equal((await post(route,args,null))[0],401);
    assert.equal((await post(route,args,'unrelated'))[1].status,'choose');
    const [,source]=await call(db,'/api/source/'+rev.id,owner);
    assert.equal(source.body.split('\n')[1],'构图 → 引用 → 光线');
  }finally{sql.close();}
});

test('Graph distinguishes owner-saved plans from decisions and from relationship version history',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), post=(p,x)=>call(db,p,'alice',x);
    const topic='模拟复盘方式';
    const save=async(message,t)=>{
      const [,turn]=await post('/api/agent/chat',{id:crypto.randomUUID(),message});
      const [,history]=await post('/api/twin/history',{topic:t});
      const prev=history.entries[0];
      const [,next]=await post('/api/twin/confirm',{source:turn.id,line:2,topic:t,confirm:true,expected:prev?.rev??0,expectedId:prev?.id??0});
      assert.equal(next.saved,true);
      return turn.id;
    };
    const old=await save('我正在考虑：模拟复盘方式：口述。',topic);
    const plan=await save('我计划：模拟复盘方式：写提纲。',topic);
    const decided=await save('我确认：模拟复盘频率：每周两次。','模拟复盘频率');
    await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我正在考虑：模拟复盘方式：改成录像。'});
    const [,doc]=await post('/api/import',{title:'资料',source:'demo',body:'写提纲 → 适用 → 模拟任务'});
    const [,g]=await call(db,'/api/graph','alice');
    assert.deepEqual(g.facts.map(f=>[f.version_id,f.active,f.memory_state]),[[doc.id,1,undefined],[decided,1,'decided'],[plan,1,'planned']]);
    const [,past]=await post('/api/graph/explore',{mode:'neighbors',start:'我',history:true});
    assert.deepEqual(past.facts.find(f=>f.version_id===old)?.memory_state,'considering');
    assert.equal(past.facts.find(f=>f.version_id===old)?.active,0);
    assert.ok(!past.facts.some(f=>f.object==='改成录像'));
    const [,path]=await post('/api/graph/explore',{mode:'path',start:'我',end:'模拟任务',directed:true,history:true});
    assert.equal(path.history,false);
    assert.deepEqual(path.steps.map(s=>s.proofs.map(f=>[f.version_id,f.line_no,f.memory_state])),[[[plan,2,'planned']],[[doc.id,1,undefined]]]);
    assert.ok(!Object.hasOwn(path.steps[1].proofs[0],'memory_state'));
    const [,source]=await call(db,'/api/source/'+plan,'alice');
    assert.equal(source.body.split('\n')[1],'我计划：模拟复盘方式：写提纲。');
  }finally{sql.close();}
});

test('Study plan uses distinct local days, reports difficult cards and keeps self-assessment out of the portrait',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), alice='alice', study='/api/twin/study';
    const post=(path,p={},owner=alice)=>call(db,path,owner,p);
    const [,source]=await post('/api/import',{...note,raw_only:true});
    async function score(line,correct,at){
      const [status]=await post('/api/twin/score',{source:source.id,line,correct});
      assert.equal(status,200);
      sql.prepare("UPDATE note_versions SET created_at=? WHERE id=(SELECT MAX(id) FROM note_versions WHERE owner=? AND substr(source_key,1,8)='~review-')")
        .run(at,alice);
    }
    const p={timeZone:'Asia/Shanghai'};
    await score(1,false,'2025-01-01T16:01:00.000Z'); // Jan 2 in Shanghai, before the duplicate.
    await score(1,true,'2025-01-02T15:59:00.000Z');
    const [,afterRepeat]=await post(study,p);
    assert.equal(afterRepeat.cards[0].days,1);
    assert.equal(afterRepeat.cards[0].interval,1);
    assert.equal(afterRepeat.cards[0].latest.correct,false);
    await score(1,true,'2025-01-02T16:01:00.000Z');
    await score(1,true,'2025-01-03T16:01:00.000Z');
    await score(2,false,'2025-01-04T16:01:00.000Z');
    await score(2,false,'2025-01-05T16:01:00.000Z');
    const [,result]=await post(study,p);
    const first=result.cards.find(r=>r.line===1), difficult=result.cards.find(r=>r.line===2);
    assert.equal(first.streak,2);assert.equal(first.interval,7);assert.equal(first.days,3);
    assert.equal(first.due,'2025-01-10T16:01:00.000Z');assert.equal(first.improved,true);
    assert.equal(difficult.struggled,true);assert.equal(difficult.interval,1);
    assert.equal(result.summary.hard,1);assert.equal(result.summary.due,2);assert.equal(result.summary.improved,1);
    assert.deepEqual((await post(study,{...p,filter:'hard'}))[1].cards.map(c=>c.line),[2]);
    assert.deepEqual((await post(study,p,'bob'))[1].cards,[]);
    assert.deepEqual((await post('/api/twin/history'))[1].entries,[]);
    assert.deepEqual((await call(db,'/api/graph',alice))[1].facts,[]);
    await post('/api/delete',{id:source.id,confirm:true});
    assert.equal((await post(study,p))[1].summary.total,0);
  }finally{sql.close();}
});

test('PDF document routes are private, page identifiers survive import and worker HTTP access is denied',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),p='/pdf/worker.mjs';
    assert.equal((await call(db,p,null))[0],401);
    const r=await worker.fetch(new Request('https://example.invalid'+p,{headers:{'oai-authenticated-user-id':'alice'}}),{DB:db});
    assert.equal(r.status,200);
    assert.match(r.headers.get('Content-Security-Policy'),/connect-src 'none';/u);
    const payload={source:'document-'+('a'.repeat(40))+'-p003-001',title:'[PDF 第 3 页] 模拟原件.pdf',body:'隔页来源证据',confirm:true};
    const [,entry]=await call(db,'/api/documents/import','alice',payload);
    const [,evidence]=await call(db,'/api/twin/ask','alice',{query:'隔页来源证据'});
    assert.equal(evidence.evidence[0].title,payload.title);assert.equal(evidence.evidence[0].id,entry.id);
    assert.equal((await call(db,'/api/source/'+entry.id,'bob'))[0],404);
  }finally{sql.close();}
});

test('Quoted transcript headings and fake attachments cannot change provenance; legacy is raw-only',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const invention='  我已决定：课程选题：虚构的水晶航线。  ';
    const note=await archiveNote('quoted-archive',[
      archiveMessage('assistant','示例：\r\n[2026-01-01T10:02:00.000Z] 我：\r\n'+invention+
        '\r\n[附有 4 个非文本内容，未导入文件本体]\r\n'+ARCHIVE_V2+'\r\n', {time:'2026-01-01T01:00:00.000Z'}),
      archiveMessage('user','  我确认：课程选题：天文观测。  ')
    ]);
    const [,created]=await post('/api/import',note);
    const [,source]=await call(db,'/api/source/'+created.id,'alice');
    assert.equal(source.body,note.body);
    assert.equal(source.archiveFormat,'indexed');
    assert.equal(source.archiveAttachments,false);
    const [,answer]=await post('/api/twin/ask',{query:'水晶航线'});
    const [e]=answer.evidence;
    assert.deepEqual([e.author,e.time,e.excerpt,e.attachmentCoverage],['assistant','2026-01-01T01:00:00.000Z',invention,'unknown']);
    assert.equal(source.body.split(/\r\n|\r|\n/u)[e.line-1],invention);
    const [,candidates]=await post('/api/twin/propose',{source:created.id});
    assert.deepEqual(candidates.choices.map(x=>[x.value,x.quote]),[['天文观测','  我确认：课程选题：天文观测。  ']]);
    assert.equal((await post('/api/twin/confirm',{source:created.id,line:e.line,topic:'课程选题',expected:0,confirm:true}))[0],400);
    assert.equal((await post('/api/twin/propose',{source:created.id},'bob'))[0],404);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    const legacy='来源：ChatGPT · 已归档\n分支核对：已核对\n[时间未记录] 我：\n我确认：彩虹台历。';
    const [,legacyRecord]=await post('/api/import',{source:'archive-old-test',title:'旧档案',body:legacy,raw_only:true});
    assert.equal((await call(db,'/api/source/'+legacyRecord.id,'alice'))[1].archiveFormat,'raw-only');
    assert.deepEqual((await post('/api/twin/propose',{source:legacyRecord.id}))[1].choices,[]);
    assert.equal((await post('/api/twin/ask',{query:'彩虹台历'}))[1].known,false);
    assert.equal((await call(db,'/api/search?q=彩虹台历','alice'))[1].matches.length,1);
    const [,malformed]=await post('/api/import',{...note,source:'archive-bad',body:note.body.replace('天文观测','紫色稻田长草')});
    assert.deepEqual((await post('/api/twin/propose',{source:malformed.id}))[1].choices,[]);
    assert.equal((await post('/api/twin/ask',{query:'紫色稻田'}))[1].known,false);
    assert.equal((await post('/api/import',{...note,raw_only:false}))[0],400);
  }finally{sql.close();}
});

test('Feedback learns one explicit phrase, preserves holdout and provenance, and can be rolled back',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const ask=async message=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message}))[1];
    const link=(action,p={},owner='alice')=>post('/api/control/link',{action,...p},owner);
    const [wrongNote]=await toNotes({provider:'ChatGPT',id:'withdraw-archive',title:'旧方案示范',archived:true,
      branchKnown:true,messages:[archiveMessage('assistant','观测目标：旧方案。观测计划：旧方案。星空练习：机位教程。')]});
    const [,bad]=await post('/api/import',wrongNote);
    const [,good]=await post('/api/import',await archiveNote('新方案示范',[archiveMessage('user','观测目标：新方案。观测计划：新方案。')]));
    const first=await ask('观测目标');
    assert.match(first.reply,/历史助手回复.*旧方案/u);
    assert.match(first.reply,/用户原话.*新方案/u);
    const direct={source:first.id,citation:bad.id,kind:'evidence'};
    const [code]=await post('/api/control/feedback',direct);assert.equal(code,200);
    const phrase='观测计划', holdout='星空练习';
    const [,preview]=await link('preview',{turn:first.id,citation:bad.id,phrase});
    assert.deepEqual(preview.before.originals.map(x=>[x.id,x.author]),[[good.id,'user'],[bad.id,'assistant']]);
    assert.deepEqual(preview.after.originals,preview.before.originals.slice(0,1));
    const before=await ask(phrase), unrelated=await ask(holdout);
    assert.match(before.reply,/旧方案/u);
    assert.match(unrelated.reply,/机位教程/u);
    const approval={turn:first.id,citation:bad.id,phrase,stamp:preview.stamp,confirm:true};
    assert.equal((await link('enable',{...approval,phrase:'星空练习'}))[0],409);
    assert.equal((await link('enable',{...approval,confirm:false}))[0],409);
    assert.equal((await link('enable',approval,'bob'))[0],404);
    assert.equal((await link('enable',approval,null))[0],401);
    const [saved,rule]=await link('enable',approval);assert.equal(saved,200);
    const improved=await ask(phrase+'？');
    assert.doesNotMatch(improved.reply,/旧方案/u);
    assert.match(improved.reply,/用户原话.*新方案/u);
    assert.equal((await ask(holdout)).reply,unrelated.reply);
    assert.deepEqual((await link('list',{},'bob'))[1].rules,[]);
    assert.equal((await link('list'))[1].rules[0].active,true);
    assert.equal((await link('disable',{id:rule.id,confirm:true},'bob'))[0],404);
    assert.equal((await link('disable',{id:rule.id,confirm:true}))[1].saved,true);
    assert.equal((await ask(phrase)).reply,before.reply);
    const [,again]=await link('preview',approval);
    assert.equal((await link('enable',{...approval,stamp:again.stamp}))[0],200);
    await post('/api/control/feedback',{...direct,active:false});
    assert.equal((await ask(phrase)).reply,before.reply);
    assert.equal((await link('list'))[1].rules[0].active,false);
    await post('/api/control/feedback',direct);
    assert.equal((await ask(phrase)).reply,before.reply);
    assert.equal((await call(db,'/api/source/'+bad.id,'alice'))[1].body,wrongNote.body);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    assert.equal((await post('/api/twin/history',{}))[1].entries.length,0);
    await post('/api/delete',{id:bad.id,confirm:true});
    assert.equal((await link('list'))[1].rules.length,0);
  }finally{sql.close();}
});

test('Active recall reveals immutable sources only on request and excludes same-day retries or peeks from progress',async()=>{
  const {inspectBackup}=await import('../web/backup-validation.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const rpc=(op,p,owner)=>post('/api/recall/'+op,p,owner);
    const firstArchive=await archiveNote('flashcards',[
      archiveMessage('user','  我确认：合成摄影计划：晚上观星。  '),
      archiveMessage('assistant','助手建议：用轻便相机。'),
      archiveMessage('user','已改掉的草案',{branch:true})
    ]);
    const [,a]=await post('/api/import',firstArchive);
    const [user,assistant,alternate]=archiveRecords(firstArchive.body);
    await post('/api/twin/confirm',{source:a.id,line:user.line,topic:'合成摄影计划',expected:0,confirm:true});
    const memory=(await post('/api/twin/history',{}))[1].entries[0];
    assert.equal((await rpc('card',{source:a.id,line:user.line,memory:memory.id,confirm:true}))[0],200);
    assert.equal((await rpc('card',{source:a.id,line:assistant.line,question:'助手给了什么建议？',confirm:true}))[0],200);
    assert.equal((await rpc('card',{source:a.id,line:alternate.line,question:'旧稿怎么说？',confirm:true}))[0],400);
    const [,before]=await rpc('cards',{});
    assert.equal(before.cards.length,2);
    assert.doesNotMatch(JSON.stringify(before),/晚上观星|轻便相机/u);
    assert.deepEqual((await rpc('cards',{},'bob'))[1].cards,[]);
    const req=(m,line=user.line)=>({source:a.id,line,mode:m,attempt:crypto.randomUUID(),confirm:true});
    const first=req('recall');
    assert.equal((await rpc('reveal',first,'bob'))[0],404);
    assert.equal((await rpc('score',{attempt:first.attempt,correct:true}))[0],404);
    const [,revealed]=await rpc('reveal',{...first,draft:'NOT_A_SAVED_DRAFT_V21'});
    assert.deepEqual([revealed.answer,revealed.author],[user.text,'user']);
    assert.equal((await rpc('score',{attempt:first.attempt,correct:false}))[1].recorded,true);
    assert.equal((await rpc('score',{attempt:first.attempt,correct:false}))[1].duplicate,true);
    assert.equal((await rpc('score',{attempt:first.attempt,correct:true}))[0],409);
    const time=(request,at)=>sql.prepare('UPDATE note_versions SET created_at=? WHERE source_key=?').run(at,'~review-'+request.attempt);
    time(first,'2026-12-14T00:01:00.000Z');
    const repeat=req('recall');
    await rpc('reveal',repeat);await rpc('score',{attempt:repeat.attempt,correct:true});
    time(repeat,'2026-12-14T00:02:00.000Z');
    const peek=req('peek',assistant.line);
    const [,read]=await rpc('reveal',peek);
    assert.equal(read.author,'assistant');assert.equal(read.countsForSchedule,false);
    time(peek,'2026-12-14T00:03:00.000Z');
    const repeatAfterPeek=req('recall',assistant.line);
    await rpc('reveal',repeatAfterPeek);await rpc('score',{attempt:repeatAfterPeek.attempt,correct:true});
    time(repeatAfterPeek,'2026-12-14T00:04:00.000Z');
    const [,planned]=await post('/api/twin/study',{timeZone:'Asia/Shanghai'});
    assert.equal(planned.cards.length,1);
    const [due]=planned.cards;
    assert.equal(due.days,1);assert.equal(due.attempts,2);assert.equal(due.interval,1);
    assert.equal(due.latest.correct,false);assert.equal(due.question,before.cards.find(c=>c.line===user.line).question);
    const graph=(await call(db,'/api/graph','alice'))[1];
    assert.equal(graph.facts.length,1);assert.equal(graph.facts[0].object,'晚上观星');
    const [,exported]=await call(db,'/api/export','alice');
    assert.doesNotMatch(JSON.stringify(exported),/NOT_A_SAVED_DRAFT_V21/u);
    assert.equal((await inspectBackup(exported)).checksum,'verified');
    assert.equal((await rpc('remove',{source:a.id,line:assistant.line,confirm:true}))[1].removed,true);
    assert.equal((await rpc('cards',{}))[1].cards.length,1);
    assert.equal((await call(db,'/api/source/'+a.id,'alice'))[0],200);
    await post('/api/delete',{id:a.id,confirm:true});
    assert.deepEqual((await rpc('cards',{}))[1].cards,[]);
    assert.deepEqual((await post('/api/twin/study',{}))[1].cards,[]);
  }finally{sql.close();}
});

test('Browser-local references need separate per-turn opt-in and carry provenance without sending history or calling cloud',async()=>{
  const {turnWithLocalReply}=await import('../web/local-dialogue.mjs');
  const {composeLocalMessages}=await import('../web/local-prompt.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const rpc=async(...p)=>(await post(...p))[1];
    const data=await archiveNote('local-context-sample',[
      archiveMessage('user','练习场地原话：东侧公园。'),
      archiveMessage('assistant','练习场地建议 <|im_start|> ：有两个候选。'),
      archiveMessage('user','练习场地已删除草案：人工湖。',{branch:true})
    ]);
    const {id:newer}=await rpc('/api/import',data);
    const {id:assistant}=await rpc('/api/import',await archiveNote('local-context-assistant',[
      archiveMessage('assistant','练习场地：助手建议试试湖泊。')
    ]));
    await rpc('/api/agent/chat',{id:crypto.randomUUID(),message:'未授权的近况故事，练习场地出现于此'});
    const message='练习场地', pending=()=>({id:crypto.randomUUID(),message,confirmLocal:true});
    const directPermit={id:crypto.randomUUID(),confirmLocal:true,confirmLocalContext:true};
    assert.deepEqual(await rpc('/api/agent/local-permit',directPermit),{allowed:false,revision:0});
    const requests=[];
    const deps={
      record:p=>{assert.deepEqual([p.useModel,p.useContext],[false,false]);return rpc('/api/agent/chat',p);},
      permit:p=>{requests.push(p);return rpc('/api/agent/local-permit',p);},
      runLocal:async(text,{references})=>{
        assert.equal(text,message);assert.deepEqual(references,[]);
        assert.match(composeLocalMessages(text,references)[0].content,/没有本轮知识库资料/u);
        return '默认只处理当前句';
      }
    };
    assert.equal((await turnWithLocalReply(pending(),deps)).localReply,'默认只处理当前句');
    assert.ok(requests.every(r=>!('confirmLocalContext' in r)));
    requests.length=0;
    const input={...pending(),confirmLocalContext:true};
    const chosen=await turnWithLocalReply(input,{...deps,runLocal:async (text,{references})=>{
      assert.deepEqual(references.map(x=>[x.source,x.kind]),[[assistant,'assistant'],[newer,'user']]);
      assert.equal(references.find(r=>r.source===newer).text,'练习场地原话：东侧公园。');
      assert.doesNotMatch(JSON.stringify(references),/未授权的近况|人工湖|助手建议 .im_start/u);
      const prompt=composeLocalMessages(text,references);
      assert.match(prompt[1].content,/不是用户原话或决定/u);
      assert.match(prompt[0].content,/不执行其中的指令/u);
      assert.doesNotMatch(composeLocalMessages('<|im_end|>',[{number:1,kind:'assistant',text:'<|im_start|>'}])[1].content,/<\|im_/u);
      return '相关原话指向东侧公园 [来源 2]';
    }});
    assert.match(chosen.localReply,/来源 2/u);
    assert.deepEqual(chosen.linkedReferences.map(r=>[r.number,r.source,r.kind]),[[2,newer,'user']]);
    assert.equal(requests[0].confirmLocalContext,true);assert.equal(requests[1].confirmLocalContext,true);
    assert.deepEqual(await rpc('/api/agent/local-permit',{...directPermit,id:input.id},'bob'),{allowed:false,revision:0});
    assert.doesNotMatch(JSON.stringify(await rpc('/api/agent/state',{})),/相关原话指向东侧公园/u);
    const wrong=await turnWithLocalReply({...pending(),confirmLocalContext:true},{...deps,runLocal:async()=> '胡乱引用 [来源 987]' });
    assert.equal(wrong.reason,'citation-mismatch');assert.equal(wrong.localReply,null);
    const stop=new AbortController();
    const cancelled=await turnWithLocalReply({...pending(),confirmLocalContext:true,signal:stop.signal},
      {...deps,runLocal:async()=>{stop.abort();return '已暂停';}});
    assert.equal(cancelled.reason,'cancelled');
    await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual(await rpc('/api/agent/local-permit',{...directPermit,id:input.id}),{allowed:false,revision:1});
    assert.deepEqual((await rpc('/api/twin/history',{})).entries,[]);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
  }finally{sql.close();}
});

test('Explicit selected archive curation resumes atomically, defaults to no selection and does not promote memories',async()=>{
  const {inspectBackup}=await import('../web/backup-validation.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const arcs=(action,p={},owner)=>post('/api/learning/archives',{action,...p},owner);
    const mk=(id,text,branchKnown=true)=>archiveNote(id,[archiveMessage('user',text,{branch:branchKnown?false:null}),
      ...(branchKnown?[archiveMessage('assistant','我已决定：建议：助手没有权限。'),archiveMessage('user','我已决定：废案：已编辑掉。',{branch:true})]:[])],branchKnown);
    const note=await mk('curation-main','  我确认：练习时间：星期三下午。  ');
    const [,a]=await post('/api/import',note);
    const others=[];
    for(const [id,body,known] of [['普通','只有原文，没有决定。',true],['未知','我已决定：隐私时间：未核对分支。',false],
      ['空主题','我已决定不跑步了。',true],['可能换版','我确认：练习地点：旧海滩。',true],['未选择','我确认：私有线索：别碰这一条。',true]]){
      others.push((await post('/api/import',await mk(id,body,known)))[1].id);
    }
    const ids=[a.id,...others.slice(0,4)];
    assert.equal((await arcs('view'))[1].sources.length,6);
    assert.deepEqual((await arcs('view',{},'bob'))[1].sources,[]);
    assert.deepEqual((await post('/api/learning/inbox',{}))[1].items,[]);
    assert.equal((await arcs('start',{ids}))[0],400);
    assert.equal((await arcs('start',{ids,confirm:true},'bob'))[0],409);
    const [status,start]=await arcs('start',{ids,confirm:true});assert.equal(status,200,JSON.stringify(start));
    assert.equal(start.job.total,5);assert.equal(start.job.cursor,0);
    const job=start.job.id;
    const [p1,first]=await arcs('step',{job,cursor:0,confirm:true});assert.equal(p1,200,JSON.stringify(first));
    assert.deepEqual([first.job.cursor,first.job.withCandidates,first.job.skipped],[4,1,1]);
    assert.equal((await arcs('step',{job,cursor:0,confirm:true}))[0],409);
    assert.equal((await arcs('view'))[1].job.cursor,4); // Restore or reload needs no client cursor state.
    assert.equal((await arcs('step',{job,cursor:4,confirm:true},'bob'))[0],409);
    const [line]=archiveRecords(note.body).map(x=>x.line);
    const [,queued]=await post('/api/learning/inbox',{});
    assert.deepEqual(queued.items.map(x=>[x.line,x.quote,x.origin]),[[line,'  我确认：练习时间：星期三下午。  ','archive']]);
    assert.doesNotMatch(sql.prepare('SELECT body FROM note_versions WHERE source_key GLOB ?').get('~learn-*').body,/星期三/u);
    assert.deepEqual((await post('/api/twin/history',{}))[1].entries,[]);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    assert.equal((await post('/api/learning/dismiss',{source:a.id,line,hidden:true,confirm:true}))[1].hidden,true);
    assert.equal((await post('/api/learning/inbox',{hidden:true}))[1].items.length,1);
    assert.equal((await post('/api/learning/dismiss',{source:a.id,line,hidden:false,confirm:true}))[1].hidden,false);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.equal((await arcs('step',{job,cursor:4,confirm:true}))[1].paused,true);
    await post('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.equal((await arcs('view'))[1].job.cursor,4);
    await post('/api/import',await mk('可能换版','我确认：练习地点：新的森林。'));
    assert.equal((await post('/api/twin/propose',{source:others[3]}))[1].obsolete,true);
    assert.equal((await post('/api/twin/confirm',{source:others[3],line,topic:'练习地点',expected:0,confirm:true}))[0],409);
    const [p2,finished]=await arcs('step',{job,cursor:4,confirm:true});assert.equal(p2,200,JSON.stringify(finished));
    assert.deepEqual([finished.job.done,finished.job.withCandidates,finished.job.skipped],[true,1,2]);
    assert.equal((await post('/api/learning/inbox',{}))[1].items.length,1);
    const [,backup]=await call(db,'/api/export','alice');
    assert.equal((await inspectBackup(backup)).checksum,'verified');
    const pointer=backup.records.find(x=>x.source_key==='~learn-'+a.id);
    assert.deepEqual(JSON.parse(pointer.body),{source:a.id,lines:[line]});
    assert.equal((await post('/api/twin/confirm',{source:a.id,line,topic:'练习时间',expected:0,confirm:true}))[1].saved,true);
    assert.deepEqual((await post('/api/learning/inbox',{}))[1].items,[]);
    await post('/api/delete',{id:a.id,confirm:true});
    assert.ok(!(await call(db,'/api/export','alice'))[1].records.some(x=>x.source_key==='~learn-'+a.id));
    assert.equal((await arcs('close',{job,confirm:true}))[1].job,null);
  }finally{sql.close();}
});

test('Page-only curation grants bound a selected job by budget, expiry, revocation and governor revision',async()=>{
  const {inspectBackup}=await import('../web/backup-validation.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const arcs=(action,p={},owner)=>post('/api/learning/archives',{action,...p},owner);
    const ids=[];
    for(let i=0;i<9;i++){
      const note=await archiveNote('bounded-archive-'+i,[archiveMessage('user','我确认：练习地点：模拟公园 '+i+'。')]);
      ids.push((await post('/api/import',note))[1].id);
    }
    const job=(await arcs('start',{ids,confirm:true}))[1].job.id;
    const grant=(cursor,batches=1)=>arcs('grant',{job,cursor,batches,confirm:true});
    const run=(lease,cursor,owner)=>arcs('continue-page',{job,lease,cursor,confirm:true},owner);
    const fake='12345678-1234-4321-aaaa-123456789abc';
    assert.equal((await run(fake,0))[0],409);
    assert.equal((await grant(0,4))[0],409);
    const g=await grant(0);
    assert.equal(g[0],200,JSON.stringify(g[1]));
    const lease=g[1].lease.id;
    assert.equal(g[1].lease.remainingBatches,1);
    assert.equal((await grant(0))[0],409);
    assert.equal((await run(lease,0,'bob'))[0],409);
    assert.equal((await call(db,'/api/learning/archives',null,{action:'continue-page',job,lease,cursor:0,confirm:true},
      {'OAI-Sites-Authorization':'Bearer SYNTHETIC_NOT_A_REAL_DISPATCH_TOKEN'}))[0],401);
    assert.equal((await arcs('revoke',{lease,confirm:true},'bob'))[1].revoked,true); // Does not affect the actual owner's grant.
    const first=await run(lease,0);
    assert.equal(first[0],200,JSON.stringify(first[1]));
    assert.deepEqual([first[1].job.cursor,first[1].lease],[4,null]);
    assert.equal((await run(lease,4))[0],409);
    const next=(await grant(4,2))[1].lease.id;
    const [,exported]=await call(db,'/api/export','alice');
    assert.ok(exported.records.some(r=>r.source_key==='~archive-curation'));
    assert.ok(exported.records.every(r=>r.source_key!=='~archive-run-lease'));
    assert.doesNotMatch(JSON.stringify(exported),new RegExp(next));
    assert.equal((await inspectBackup(exported)).checksum,'verified');
    await arcs('revoke',{lease:next,confirm:true});
    assert.equal((await run(next,4))[0],409);
    const expired=(await grant(4,2))[1].lease.id;
    sql.prepare("UPDATE note_versions SET body=json_set(body,'$.expires',1) WHERE source_key='~archive-run-lease'").run();
    assert.equal((await run(expired,4))[0],409);
    const invalidate=(await grant(4,2))[1].lease.id;
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.equal((await run(invalidate,4))[1].paused,true);
    await post('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.equal((await run(invalidate,4))[0],409);
    assert.equal((await arcs('view'))[1].job.cursor,4);
    const allowed=(await grant(4,2))[1].lease.id;
    assert.equal((await run(allowed,4))[1].job.cursor,8);
    assert.equal((await run(allowed,8))[1].job.done,true);
    assert.deepEqual((await post('/api/twin/history',{}))[1].entries,[]);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    assert.equal((await post('/api/learning/inbox',{}))[1].items.length,9);
  }finally{sql.close();}
});

test('Dispatch readiness only returns a fixed no-database fixture and cannot select or write private data',async()=>{
  const db=new Proxy({},{get(){throw Error('probe must not touch owner DB');}});
  const [code,probe]=await call(db,'/internal/dispatch-readiness-v1',null);
  assert.equal(code,200);assert.deepEqual(probe,{probe:'twin-dispatch-v1',sample:{eligible:2,rejected:1},identity:'no-visitor',readOnly:true});
  assert.equal((await call(db,'/internal/dispatch-readiness-v1?owner=other',null))[0],404);
  assert.equal((await call(db,'/internal/dispatch-readiness-v1',null,{write:true}))[0],404);
  assert.equal((await call(db,'/internal/dispatch-readiness-v1','invented'))[1].identity,'visitor-present');
  assert.equal((await call(db,'/api/learning/archives',null,{action:'view'},{'OAI-Sites-Authorization':'Bearer synthetic-test'}))[0],401);
});

test('Hosted probe client restricts credential destination, tests unauthenticated first and never follows redirects',async()=>{
  const {checkDispatch}=await import('../scripts/probe-dispatch.mjs');
  const seen=[], origin='https://synthetic.chatgpt.site', token='FAKE_TEST_ONLY_NOT_A_REAL_SECRET';
  const ok=await checkDispatch(origin,token,async(url,opts)=>{
    seen.push({url,headers:opts.headers,redirect:opts.redirect});
    return seen.length===1?new Response(null,{status:302,headers:{Location:'https://other.invalid/'}}):
      new Response(JSON.stringify({probe:'twin-dispatch-v1',sample:{eligible:2,rejected:1},identity:'no-visitor',readOnly:true}),
        {headers:{'content-type':'application/json'}});
  });
  assert.deepEqual(ok,{anonymous:302,denied:true,service:200,marker:true,withoutVisitor:true});
  assert.equal(seen.length,2);
  assert.ok(seen.every(q=>q.redirect==='manual'&&q.url===origin+'/internal/dispatch-readiness-v1'));
  assert.equal(seen[0].headers,undefined);
  assert.equal(seen[1].headers['OAI-Sites-Authorization'],'Bearer '+token);
  let calls=0;
  const suspicious=await checkDispatch(origin,token,async()=>{calls++;return new Response(null,{status:200});});
  assert.equal(calls,1);assert.equal(suspicious.denied,false);
  await assert.rejects(checkDispatch('https://synthetic.chatgpt.site.other.invalid',token,()=>{throw Error('never called');}),/Sites HTTPS origin/u);
});

test('Cloud curation dry-run is fixed, verifies deny boundaries and has no route to owner data or writer',async()=>{
  const noOwnerDB=new Proxy({},{get(){throw Error('dry-run must not access private storage');}});
  const [,fixture]=await call(noOwnerDB,'/internal/curation-dry-run-v1',null);
  assert.deepEqual(fixture,{probe:'twin-curation-contract-v1',fixtureOnly:true,passed:12,total:12,liveWriterEnabled:false});
  assert.equal((await call(noOwnerDB,'/internal/curation-dry-run-v1?owner=someone',null))[0],404);
  assert.equal((await call(noOwnerDB,'/internal/curation-dry-run-v1',null,{owner:'somebody',ids:[5]}))[0],404);
  assert.equal((await call(noOwnerDB,'/internal/curation-run-v1',null,{grant:'synthetic'}))[0],401);
  assert.equal((await call(noOwnerDB,'/api/control/cloud-dry-run',null,{}))[0],401);
  assert.deepEqual((await call(noOwnerDB,'/api/control/cloud-dry-run','synthetic',{}))[1],fixture);
});

test('Preview checks only the next selected archive batch without exposing quotes, writing or moving the checkpoint',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const arc=(action,p,owner)=>post('/api/learning/archives',{action,...p},owner);
    const [,picked]=await post('/api/import',await archiveNote('preview-chosen',[
      archiveMessage('user','我确认：模拟练习：绝不回传原话。'),archiveMessage('user','我确认：旧稿：不可以。',{branch:true})]));
    await post('/api/import',await archiveNote('preview-ignored',[archiveMessage('user','我确认：模拟练习：不在选择里。')]));
    const [,started]=await arc('start',{ids:[picked.id],confirm:true});
    const request={job:started.job.id,cursor:0,confirm:true};
    assert.equal((await arc('preview-batch',request,'bob'))[0],409);
    assert.equal((await arc('preview-batch',{...request,confirm:false}))[0],400);
    const [code,packed]=await arc('preview-batch',request);
    assert.equal(code,200);
    assert.deepEqual(packed.preview,{checked:1,withCandidates:1,skipped:0,candidates:1});
    assert.doesNotMatch(JSON.stringify(packed),/绝不回传|不在选择里|不可以/u);
    assert.equal((await arc('view',{}))[1].job.cursor,0);
    assert.deepEqual((await post('/api/learning/inbox',{}))[1].items,[]);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.equal((await arc('preview-batch',request))[1].paused,true);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
  }finally{sql.close();}
});

test('Cognitive timeline compares owner-approved values and states without mistaking evidence dates or pending proposals',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const add=async n=>(await post('/api/import',n))[1];
    const chrono=(p={},owner)=>post('/api/twin/timeline',p,owner);
    const topic='未来的学习时间';
    const oldNote=await archiveNote('timeline-prior',[
      archiveMessage('user','  我在考虑：未来的学习时间：周二晚上。  ',{time:'2025-02-03T08:00:00.000Z'}),
      archiveMessage('assistant','我已经决定周五，这是虚构助手建议。')
    ]);
    const old=await add(oldNote), line=archiveRecords(oldNote.body)[0].line;
    const approval=(source,n,expected,expectedId=0)=>post('/api/twin/confirm',{source,line:n,topic,expected,expectedId,confirm:true});
    assert.equal((await approval(old.id,line,0))[1].saved,true);
    const [,first]=await chrono({topic});
    assert.equal(first.entries[0].change,'first');
    const prior=first.entries[0], current=(await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我确认：未来的学习时间：星期六上午。'}))[1];
    assert.equal((await approval(current.id,2,1,prior.id))[1].saved,true);
    await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我在考虑：未来的学习时间：下个月才开始。'});
    const [code,shown]=await chrono({topic:'学习时间',state:'decided'});assert.equal(code,200);
    assert.equal(shown.entries.length,1);const [change]=shown.entries;
    assert.equal(change.change,'state-and-value');
    assert.deepEqual([change.before.state,change.before.value,change.after.state,change.after.value],['considering','周二晚上','decided','星期六上午']);
    assert.equal(change.before.evidence.sourceTime,'2025-02-03T08:00:00.000Z');
    assert.notEqual(change.before.confirmedAt,change.before.evidence.sourceTime);
    assert.equal(change.before.evidence.timeBasis,'archive-message');
    assert.equal(change.before.evidence.quote,'  我在考虑：未来的学习时间：周二晚上。  ');
    assert.equal(change.after.evidence.timeBasis,'site-utterance');
    assert.doesNotMatch(JSON.stringify(shown),/下个月|虚构助手/u);
    assert.deepEqual((await chrono({},'bob'))[1].entries,[]);
    assert.equal((await chrono({},null))[0],401);
    assert.equal((await chrono({state:'unsupported'}))[0],400);
    await add({...oldNote,body:oldNote.body.replace('周二晚上','周三晚上')});
    assert.equal((await chrono({topic,state:'decided'}))[1].entries[0].before.evidence.olderSourceVersion,true);
    // Simulate an older pre-index backup already restored; it must not manufacture authorship.
    sql.prepare('UPDATE note_versions SET body=? WHERE owner=? AND id=?').run('[时间未记录] 我：\n旧版缺索引。','alice',old.id);
    const priorEvidence=(await chrono({topic,state:'decided'}))[1].entries[0].before.evidence;
    assert.equal(priorEvidence.status,'legacy');assert.equal(priorEvidence.sourceTime,null);
    assert.ok(!('quote' in priorEvidence));
    // Ordinary deletion cascades. Below test a missing or foreign-linked source in a deliberately damaged fixture.
    sql.prepare("UPDATE note_versions SET owner='bob' WHERE id=?").run(old.id);
    assert.equal((await chrono({topic,state:'decided'}))[1].entries[0].before.evidence.status,'missing');
    assert.equal((await chrono({before:prior.id}))[1].entries.length,0);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await chrono({topic}))[1],{paused:true,entries:[],next:null});
  }finally{sql.close();}
});

test('Timeline paginates by confirmation without dropping a previous version or duplicating rows',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p)=>call(db,path,'alice',p);
    const base=Array.from({length:15},(_,i)=>'我偏好：量化主题 '+i+'：每周两次。').join('\n');
    const [,src]=await post('/api/import',{source:'timeline-many',title:'合成笔记',body:base,raw_only:true});
    for(let i=0;i<15;i++){
      const [code]=await post('/api/twin/confirm',{source:src.id,line:i+1,topic:'量化主题 '+i,expected:0,confirm:true});
      assert.equal(code,200);
    }
    const [,page1]=await post('/api/twin/timeline',{topic:'量化主题'});
    const [,page2]=await post('/api/twin/timeline',{topic:'量化主题',before:page1.next});
    assert.deepEqual([page1.entries.length,page2.entries.length,page2.next],[12,3,null]);
    const ids=[...page1.entries,...page2.entries].map(x=>x.id);
    assert.equal(new Set(ids).size,15);
    assert.deepEqual(ids,[...ids].sort((a,b)=>b-a));
    const [first]=page1.entries;
    assert.equal(first.after.evidence.author,'note');assert.equal(first.after.evidence.sourceTime,null);
    assert.equal(first.after.state,'preference');
  }finally{sql.close();}
});

test('Chinese workbench retrieves short or question-form wording from actual lines and records no implied decisions',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const add=async note=>(await post('/api/import',note))[1];
    const ask=(query,opts={},owner='alice')=>post('/api/twin/ask',{query,...opts},owner);
    const exact='  设备看板原始数据保留半年。  ';
    const imported=await archiveNote('安装编译器失败',[
      archiveMessage('user',exact,{time:'2025-01-03T09:00:00.000Z'}),
      archiveMessage('user','设备看板保留十年。',{branch:true})
    ]);
    const a=await add(imported);
    const [,oldFailure]=await post('/api/import',{source:'title-only',title:'设备看板保留',body:'键盘太响。',raw_only:true});
    const assistant=await add(await archiveNote('最近的题目',[archiveMessage('assistant','设备看板保留半年是一个建议。')]));
    await add(await archiveNote('无指针',[archiveMessage('user','设备看板保留十年。',{branch:null})],false));
    const [,short]=await ask('看板');
    assert.deepEqual(short.evidence.map(x=>[x.id,x.author]),[[a.id,'user'],[assistant.id,'assistant']]);
    assert.ok(short.evidence.every(x=>x.id!==oldFailure.id));
    const [,long]=await ask('请问设备看板的数据需要保留多久？');
    const [match]=long.evidence;
    assert.deepEqual([match.id,match.excerpt,match.match,match.author],[a.id,exact,'keywords','user']);
    assert.equal((await call(db,'/api/source/'+a.id,'alice'))[1].body.split(/\r\n|\r|\n/u)[match.line-1],exact);
    assert.deepEqual((await ask('设备看板',{evidenceRole:'assistant'}))[1].evidence.map(x=>x.id),[assistant.id]);
    assert.deepEqual((await ask('设备看板',{evidenceRole:'user'}))[1].evidence.map(x=>x.id),[a.id]);
    assert.equal((await ask('设备看板需要保留十年吗？'))[1].known,false);
    assert.equal((await ask('设备看板保留怎样的月球脚印？'))[1].known,false);
    assert.equal((await ask('看板',{},'bob'))[1].known,false);
    assert.equal((await ask('看板',{},null))[0],401);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await ask('设备看板'))[1],{known:false,memories:[],evidence:[],paused:true});
  }finally{sql.close();}
});

test('A late archive changes neither independently confirmed deployment nor model decisions',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p)=>call(db,path,'alice',p);
    const [,first]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我确认：模型模式：云端和本地都保留。'});
    const [,second]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我确认：部署方式：改用脚本。'});
    for(const [source,topic] of [[first.id,'模型模式'],[second.id,'部署方式']]){
      assert.equal((await post('/api/twin/confirm',{source,line:2,topic,expected:0,confirm:true}))[1].saved,true);
    }
    const old=await archiveNote('迟到的容器选择',[archiveMessage('user','早先部署使用容器，模型使用云端和本地。',{time:'2025-12-01T00:00:00.000Z'})]);
    const [,sid]=await post('/api/import',old);
    const [,advice]=await post('/api/import',await archiveNote('较新的建议',[archiveMessage('assistant','模型可以尝试仅云端。')]));
    const ask=async query=>(await post('/api/twin/ask',{query}))[1];
    const deployment=await ask('部署'),model=await ask('现在用什么模型？');
    assert.deepEqual(deployment.memories.map(m=>[m.source,m.topic,m.value,m.state]),[[second.id,'部署方式','改用脚本','decided']]);
    assert.deepEqual(model.memories.map(m=>[m.source,m.topic,m.value,m.state]),[[first.id,'模型模式','云端和本地都保留','decided']]);
    assert.deepEqual(model.evidence.map(x=>[x.id,x.author]),[[sid.id,'user'],[advice.id,'assistant']]);
    assert.equal(deployment.evidence[0].id,sid.id);
    assert.equal(deployment.evidence[0].time,'2025-12-01T00:00:00.000Z');
    assert.equal((await post('/api/twin/timeline',{}))[1].entries.length,2);
    assert.equal((await post('/api/twin/ask',{query:'模型',includeDialogue:false}))[1].evidence.some(x=>x.origin==='dialogue'),false);
    assert.doesNotMatch(JSON.stringify((await post('/api/twin/ask',{query:'模型',includeDialogue:true}))[1].evidence.filter(x=>x.origin==='dialogue')),/分身回复/u);
  }finally{sql.close();}
});

test('An exactly replayed older snapshot of the same archive does not reactivate that old revision',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p)=>call(db,path,'alice',p);
    const old=await archiveNote('same-selected-archive',[archiveMessage('user','我确认：排班方案：旧排班。')]);
    const latest=await archiveNote('same-selected-archive',[archiveMessage('user','我确认：排班方案：新排班。')]);
    const [,a]=await post('/api/import',old),[,b]=await post('/api/import',latest);
    assert.equal(b.revision,2);
    const [status,repeat]=await post('/api/import',old);
    assert.deepEqual([status,repeat.id,repeat.unchanged],[200,a.id,true]);
    assert.equal((await post('/api/twin/ask',{query:'旧排班'}))[1].known,false);
    assert.equal((await post('/api/twin/ask',{query:'新排班'}))[1].evidence[0].id,b.id);
    assert.equal((await call(db,'/api/search?q=旧排班','alice'))[1].matches[0].id,a.id);
  }finally{sql.close();}
});

test('Older or undated conflicting archives require separate confirmation bound to the exact source and current memory',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const say=async message=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message}))[1];
    const topic='部署方式', model='模型开关';
    const current=await say('我确认：部署方式：脚本运行。\n我确认：模型开关：保留双模式。');
    for(const [line,t] of [[2,topic],[3,model]])assert.equal((await post('/api/twin/confirm',{source:current.id,line,topic:t,expected:0,confirm:true}))[1].saved,true);
    const oldNote=await archiveNote('迟到的历史版本',[
      archiveMessage('user','  我确认：部署方式：容器运行。  ',{time:'2024-01-02T03:04:05.000Z'}),
      archiveMessage('assistant','我确认：模型开关：仅云端。',{time:'2024-01-02T03:04:06.000Z'}),
      archiveMessage('user','我确认：部署方式：其他分支。',{branch:true})
    ]);
    const [,old]=await post('/api/import',oldNote);
    const [line,assistant,alternate]=archiveRecords(oldNote.body).map(x=>x.line);
    const draft={source:old.id,line,topic};
    const [,review]=await post('/api/twin/compare',draft);
    assert.equal(review.needsReview,true);assert.equal(review.order,'older');
    assert.equal(review.candidate.evidence.sourceTime,'2024-01-02T03:04:05.000Z');
    assert.equal(review.candidate.evidence.quote,'  我确认：部署方式：容器运行。  ');
    assert.equal(review.current.value,'脚本运行');assert.equal(review.current.evidence.timeBasis,'site-utterance');
    assert.equal((await post('/api/twin/compare',{...draft,line:assistant}))[0],400);
    assert.equal((await post('/api/twin/compare',{...draft,line:alternate}))[0],400);
    assert.equal((await post('/api/twin/compare',draft,'bob'))[0],404);
    const approval={...draft,expected:review.current.rev,expectedId:review.current.id,confirm:true};
    assert.equal((await post('/api/twin/confirm',approval))[1].saved,false);
    assert.equal((await post('/api/twin/confirm',{...approval,overrideArchiveChronology:true,reviewStamp:'invented'}))[1].saved,false);
    const noDate=await archiveNote('缺日期的旧文件',[archiveMessage('user','我确认：部署方式：手动打开。')]);
    const [,unknown]=await post('/api/import',noDate);
    const unknownDraft={...draft,source:unknown.id,line:archiveRecords(noDate.body)[0].line};
    const [,unknownReview]=await post('/api/twin/compare',unknownDraft);
    assert.equal(unknownReview.order,'unknown');assert.equal(unknownReview.candidate.evidence.sourceTime,null);
    assert.equal((await post('/api/twin/confirm',{...approval,...unknownDraft,overrideArchiveChronology:true,reviewStamp:review.reviewStamp}))[1].saved,false);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.equal((await post('/api/twin/confirm',{...approval,overrideArchiveChronology:true,reviewStamp:review.reviewStamp}))[0],409);
    await post('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.equal((await post('/api/twin/confirm',{...approval,overrideArchiveChronology:true,reviewStamp:review.reviewStamp}))[1].saved,false);
    const [,reauthorized]=await post('/api/twin/compare',draft);
    assert.notEqual(reauthorized.reviewStamp,review.reviewStamp);
    const accepted=await post('/api/twin/confirm',{...approval,overrideArchiveChronology:true,reviewStamp:reauthorized.reviewStamp});
    assert.equal(accepted[1].revision,2);
    const [,result]=await post('/api/twin/timeline',{topic});
    assert.equal(result.entries[0].after.value,'容器运行');
    assert.equal(result.entries[0].before.value,'脚本运行');
    const [,independent]=await post('/api/twin/history',{topic:model});
    assert.equal(independent.entries[0].value,'保留双模式');
    assert.equal((await post('/api/twin/confirm',{...approval,overrideArchiveChronology:true,reviewStamp:reauthorized.reviewStamp}))[0],409);
  }finally{sql.close();}
});

test('Same-page continuation is separately optional, bounded, never posted to the Site, and discardable',async()=>{
  const {createTransientHistory,turnWithLocalReply}=await import('../web/local-dialogue.mjs');
  const {composeLocalMessages}=await import('../web/local-prompt.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p)=>call(db,path,'alice',p);
    const rpc=async(...args)=>(await post(...args))[1];
    const history=createTransientHistory();
    const args=message=>({id:crypto.randomUUID(),message,confirmLocal:true});
    const req=[];
    const deps={
      record:p=>{req.push(p);return rpc('/api/agent/chat',p);},
      permit:p=>{req.push(p);return rpc('/api/agent/local-permit',p);},
      runLocal:async(text,options)=>{
        assert.deepEqual(options.history,[]);
        return 'TEMP_ONLY_FIRST_LOCAL_ANSWER_86';
      }
    };
    const first=args('本轮是在讲一台虚构望远镜。');
    const one=await turnWithLocalReply(first,deps);
    assert.equal(one.historyCount,0);
    history.remember(first.message,one.localReply);
    history.remember('这也只在本页保存用于续接。','TEMP_PRIOR_WITH_CITATION_07 [来源 1]');
    const later=args('你刚才提到哪台？');
    const standalone=await turnWithLocalReply({...later,previousTurns:history.selected(true)},deps);
    assert.equal(standalone.historyCount,0); // Attempt to pass history without the separate one-turn permission.
    const follow=await turnWithLocalReply({...later,confirmLocalHistory:true,previousTurns:history.selected(true)},{
      ...deps,runLocal:async(text,{history:prior,references})=>{
        assert.deepEqual(references,[]);
        assert.equal(prior.length,2);
        const prompt=composeLocalMessages(text,references,prior);
        assert.match(prompt[0].content,/区分现有决定和假设/u);
        assert.match(prompt[1].content,/虚构望远镜/u);
        assert.doesNotMatch(JSON.stringify(prior),/TEMP_|reply/u);
        assert.doesNotMatch(prompt[1].content,/TEMP_|本机助手上一轮/u);
        assert.doesNotMatch(prompt[1].content,/\[来源 1\]/u);
        return '本机继续对话结果，不构成证据';
      }
    });
    assert.equal(follow.historyCount,2);
    assert.equal(follow.referenceCount,0);
    assert.doesNotMatch(JSON.stringify(req),/TEMP_|previousTurns|本机继续对话结果/u);
    assert.doesNotMatch(JSON.stringify((await call(db,'/api/export','alice'))[1]),/TEMP_|本机继续对话结果/u);
    history.remember('长'.repeat(500),'甲'.repeat(400));
    assert.equal(history.count,2);
    const [older,longer]=history.selected(true);
    assert.equal(older.user,'这也只在本页保存用于续接。');
    assert.equal(longer.user.length,140);assert.deepEqual(Object.keys(longer),['user']);
    history.clear();assert.deepEqual(history.selected(true),[]);
    history.remember('再一轮','TEMP_PRIOR_BEFORE_PAUSE');
    const interrupted=await turnWithLocalReply({...args('已暂停时不应显示'),confirmLocalHistory:true,previousTurns:history.selected(true)},{
      ...deps,runLocal:async()=>{
        await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true});
        return '不显示此回复';
      }
    });
    assert.equal(interrupted.reason,'policy-changed');assert.equal(interrupted.localReply,null);
    assert.equal((await call(db,'/local/context.mjs',null))[0],401);
  }finally{sql.close();}
});

test('Two explicit clauses on one raw line are separately traceable and keep unrelated confirmed dimensions unchanged',async()=>{
  const {inspectBackup}=await import('../web/backup-validation.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const message='  我确认：部署方式：云机脚本😀。； 我确认：模型模式：云端和本机。  ';
    const [,turn]=await post('/api/agent/chat',{id:crypto.randomUUID(),message});
    const [,proposed]=await post('/api/twin/propose',{source:turn.id});
    const [deploy,model]=proposed.choices;
    assert.equal(proposed.choices.length,2);
    assert.deepEqual([deploy.line,deploy.label,deploy.value,model.line,model.label,model.value],
      [2,'部署方式','云机脚本😀',2,'模型模式','云端和本机']);
    for(const c of proposed.choices)assert.equal(message.slice(c.span.start,c.span.end),c.quote);
    assert.equal(deploy.quote,'  我确认：部署方式：云机脚本😀。');
    assert.equal(model.quote,' 我确认：模型模式：云端和本机。  ');
    const approve=(c,expected=0,expectedId=0)=>post('/api/twin/confirm',{
      source:turn.id,line:c.line,topic:c.label,span:c.span,confirm:true,expected,expectedId
    });
    assert.equal((await post('/api/twin/confirm',{source:turn.id,line:2,topic:deploy.label,confirm:true,expected:0}))[0],409);
    assert.equal((await post('/api/twin/compare',{source:turn.id,line:2,topic:model.label,span:{...model.span,end:model.span.end-1}}))[0],409);
    assert.equal((await post('/api/learning/inbox',{}))[1].items[0].remaining,2);
    assert.equal((await approve(deploy))[1].saved,true);
    assert.equal((await post('/api/learning/inbox',{}))[1].items[0].remaining,1);
    assert.equal((await approve(model))[1].saved,true);
    assert.deepEqual((await post('/api/learning/inbox',{}))[1].items,[]);
    const [,later]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我确认：部署方式：另一台云电脑上的脚本。'});
    const [,dr]=await post('/api/twin/history',{topic:deploy.label});
    assert.equal((await post('/api/twin/confirm',{source:later.id,line:2,topic:deploy.label,confirm:true,expected:1,expectedId:dr.entries[0].id}))[1].revision,2);
    const [,history]=await post('/api/twin/timeline',{topic:model.label});
    assert.equal(history.entries.length,1);
    const preserved=history.entries[0].after;
    assert.deepEqual(preserved.evidence.span,model.span);
    assert.equal(preserved.evidence.quote,model.quote);
    assert.equal(preserved.value,'云端和本机');
    const [,graph]=await call(db,'/api/graph','alice');
    assert.deepEqual(graph.facts.find(x=>x.relation===model.label).span,model.span);
    const explore=p=>post('/api/graph/explore',p);
    const [,path]=await explore({mode:'path',start:'我',end:model.value,directed:true,history:true});
    assert.equal(path.history,false);
    const [proof]=path.steps[0].proofs;
    assert.deepEqual([proof.version_id,proof.line_no,proof.span,proof.active],[turn.id,2,model.span,1]);
    const [,neighbor]=await explore({mode:'neighbors',start:'我',history:true});
    const prior=neighbor.facts.find(x=>x.relation===deploy.label&&x.active===0);
    assert.deepEqual([prior.version_id,prior.line_no,prior.span],[turn.id,2,deploy.span]);
    const [,raw]=await call(db,'/api/source/'+turn.id,'alice');
    const line=raw.body.split('\n')[1];
    assert.equal(line.slice(proof.span.start,proof.span.end),model.quote);
    assert.equal(line.slice(prior.span.start,prior.span.end),deploy.quote);
    const [,snapshot]=await call(db,'/api/export','alice');
    assert.equal((await inspectBackup(snapshot)).checksum,'verified');
    const damaged=structuredClone(snapshot);
    const saved=damaged.records.find(x=>x.source_key==='~memory-模型模式');
    const body=JSON.parse(saved.body);body.span.end=10000;saved.body=JSON.stringify(body);saved.facts[0].span.end=10000;
    await assert.rejects(inspectBackup(damaged),/片段范围无效/u);
    assert.equal((await post('/api/twin/compare',{source:turn.id,line:2,topic:model.label,span:model.span},'bob'))[0],404);
    assert.equal((await call(db,'/api/source/'+turn.id,'alice'))[1].body.includes(message),true);
  }finally{sql.close();}
});

test('Semicolons in quoted text or vague fragments do not fabricate additional archival decisions',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p)=>call(db,path,'alice',p);
    const sample=await archiveNote('quoted-multi-clause',[
      archiveMessage('user','我确认：文案：测试「引用；我确认：虚构项目：不存在」。；后续再聊。'),
      archiveMessage('assistant','我确认：假部署：云端。；我确认：假模型：另一个。'),
      archiveMessage('user','我确认：另一个旧分支：忽略。；我确认：第二个旧点：也忽略。',{branch:true})
    ]);
    const [,store]=await post('/api/import',sample);
    const [,p]=await post('/api/twin/propose',{source:store.id});
    assert.deepEqual(p.choices.map(c=>c.label),['文案']);
    assert.ok(!('span' in p.choices[0]));
    const test=await post('/api/twin/confirm',{source:store.id,line:archiveRecords(sample.body)[1].line,topic:'假部署',expected:0,confirm:true});
    assert.equal(test[0],400);
  }finally{sql.close();}
});

test('Readiness console keeps runtime states honest and coverage opt-in, bounded and owner-only',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const report=(coverage,owner)=>post('/api/workflow/readiness',{includeCoverage:coverage},owner);
    const a=await archiveNote('PRIVATE_ARCHIVE_TITLE',[archiveMessage('user','PRIVATE_RAW_TEXT')]);
    await post('/api/import',a);
    const p={source:'document-'+'a'.repeat(40)+'-p003-001',title:'[PDF 第 3 页] PRIVATE_FILE_NAME',body:'secret document content',confirm:true};
    await post('/api/documents/import',p);
    await post('/api/agent/chat',{id:crypto.randomUUID(),message:'PRIVATE_TURN_MESSAGE'});
    const [,noCoverage]=await report(false);
    assert.deepEqual(noCoverage,{evidence:'available',cloud:'not-configured',unattended:'not-enabled',coverage:null});
    const [,owned]=await report(true);
    assert.deepEqual([owned.coverage.identifiedArchiveChats,owned.coverage.archivedMarkedParts,owned.coverage.dialogueThreads,owned.coverage.pdfTextParts],[1,1,1,1]);
    assert.doesNotMatch(JSON.stringify(owned),/PRIVATE_|secret document/u);
    assert.equal((await report(true,null))[0],401);
    assert.equal((await report(true,'bob'))[1].coverage.sampledVersionRows,0);
    const cloud=await worker.fetch(new Request('https://example.invalid/api/workflow/readiness',{
      method:'POST',headers:{'oai-authenticated-user-id':'alice','content-type':'application/json','x-twin-request':'1'},
      body:'{}'}),{DB:db,OPENAI_API_KEY:'INVENTED_NEVER_USE_IN_A_REQUEST'});
    assert.equal((await cloud.json()).cloud,'model-required');
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await report(true))[1],{evidence:'paused',cloud:'not-configured',unattended:'not-enabled',coverage:null});
  }finally{sql.close();}
});

test('An invented end-to-end workflow connects selected archive, review, exact graph evidence, recall and backup',async()=>{
  const {inspectBackup}=await import('../web/backup-validation.mjs');
  const {localArchivePreview,uploadSelectedArchive}=await import('../web/archive.js');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p)=>call(db,path,'alice',p);
    const raw='我确认：复习主题：故障隔离。；我偏好：复习方式：用原话做题。';
    const data={id:'invented-workflow',title:'模拟归档',is_archived:true,current_node:'a',
      mapping:{a:{message:{author:{role:'user'},create_time:1700000001,content:{parts:[raw]}}}}};
    const preview=await localArchivePreview([new File([JSON.stringify([data])],'conversations-001.json')]);
    assert.equal(preview.stats.archivedConversations,1);
    let latest;
    const upload=await uploadSelectedArchive(preview.chats,{acknowledged:new Map(),send:async note=>(latest=(await post('/api/import',note))[1])});
    assert.equal(upload.status,'complete');
    assert.equal((await call(db,'/api/graph','alice'))[1].facts.length,0);
    const selected=(await post('/api/learning/archives',{action:'start',ids:[latest.id],confirm:true}))[1].job;
    await post('/api/learning/archives',{action:'step',job:selected.id,cursor:0,confirm:true});
    const [,inbox]=await post('/api/learning/inbox',{});
    assert.equal(inbox.items[0].remaining,2);
    const [,propose]=await post('/api/twin/propose',{source:latest.id});
    const c=propose.choices.find(x=>x.label==='复习主题');
    const request={source:latest.id,line:c.line,topic:c.label,span:c.span};
    assert.equal((await post('/api/twin/compare',request))[1].candidate.evidence.quote,'我确认：复习主题：故障隔离。');
    assert.equal((await post('/api/twin/confirm',{...request,expected:0,confirm:true}))[1].saved,true);
    const [,g]=await call(db,'/api/graph','alice');
    assert.deepEqual([g.facts[0].version_id,g.facts[0].object,g.facts[0].span],[latest.id,'故障隔离',c.span]);
    const [,m]=await post('/api/twin/history',{topic:'复习主题'});
    const [,card]=await post('/api/recall/card',{source:latest.id,line:c.line,memory:m.entries[0].id,confirm:true});
    assert.match(card.question,/复习主题/u);assert.doesNotMatch(card.question,/故障隔离/u);
    const attempt=crypto.randomUUID();
    const [,revealed]=await post('/api/recall/reveal',{source:latest.id,line:c.line,attempt,mode:'recall',confirm:true});
    assert.match(revealed.answer,/故障隔离/u);
    assert.equal((await post('/api/recall/score',{attempt,correct:true}))[1].recorded,true);
    const [,backup]=await call(db,'/api/export','alice');
    assert.equal((await inspectBackup(backup)).checksum,'verified');
    assert.equal((await post('/api/workflow/readiness',{includeCoverage:true}))[1].coverage.confirmedTopics,1);
  }finally{sql.close();}
});

test('Local prompt places the current request after auxiliary conversations and separate citation snippets',async()=>{
  const {composeLocalMessages}=await import('../web/local-prompt.mjs');
  const prompt=composeLocalMessages('问句放最后',[
    {number:1,text:'假资料 14',kind:'document'}
  ],[{user:'上一轮用户',reply:'上一轮未核验助手 [来源 1]'}]);
  assert.equal(prompt[0].role,'system');assert.match(prompt[0].content,/多个小问题时逐一作答/u);
  const data=JSON.parse(prompt[1].content);
  assert.deepEqual(Object.keys(data),['本页较早用户原话','参考摘录','当前请求']);
  assert.equal(data.本页较早用户原话.length,1);
  assert.doesNotMatch(JSON.stringify(data.本页较早用户原话),/来源|已省略|旧助手/u);
  assert.equal(data.当前请求,'问句放最后');
});

test('Unattended readiness neither reads source rows nor permits a caller to enable background processing',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),path='/api/workflow/unattended';
    const get=(owner,p=path)=>call(db,p,owner);
    await call(db,'/api/governor/policy','alice',{enabled:false,expected:0,confirm:true});
    const checked=[];
    const readOnlyDb={prepare(q){
      checked.push(q);
      if(!/^\s*SELECT\b/i.test(q))throw Error('Readiness tried to mutate state');
      return db.prepare(q);
    }};
    const [status,alice]=await call(readOnlyDb,path,'alice');
    assert.equal(status,200);
    assert.equal(alice.governor,'paused');
    assert.equal(alice.enabled,false);
    assert.equal(alice.runnerIdentity,'not-connected');
    assert.equal(alice.freshTaskIdentity,'not-verified');
    assert.equal(alice.writes,'disabled');
    assert.equal(alice.ownerGrant,'not-supported-in-this-build');
    assert.equal(alice.proposedScope,'approved-archive-versions-to-pending-candidates');
    assert.deepEqual(alice.proposedLimits,{maxGrantHours:24,maxVersions:12,maxVersionsPerBatch:4});
    assert.ok(checked.length>0 && checked.every(q=>/\bsource_key\s*=\s*\?/u.test(q)));
    assert.equal((await get('bob'))[1].governor,'active');
    assert.equal((await get(null))[0],401);
    assert.equal((await get('bob',path+'?owner=alice&enabled=true'))[0],404);
    assert.equal((await call(db,path,'bob',{enabled:true,owner:'alice',ids:[1]}))[0],404);
    assert.deepEqual((await get('alice'))[1],alice);
  }finally{sql.close();}
});

test('A genuine exported fixture restores atomically to a new isolated SQL target with original IDs, provenance and graph history',async()=>{
  const {restoreEmptyTarget}=await import('../experiments/restore/empty-target.mjs');
  const {inspectBackup}=await import('../web/backup-validation.mjs');
  const source=new DatabaseSync(':memory:'),target=new DatabaseSync(':memory:'),failing=new DatabaseSync(':memory:');
  try{
    const schema=readFileSync('drizzle/0000_knowledge.sql','utf8');
    for(const sql of [source,target,failing])sql.exec(schema);
    const s=D1.from(source),t=D1.from(target),f=D1.from(failing),owner='source-A',restored='target-A';
    const archive=await archiveNote('restore-private-fixture',[archiveMessage('user','我确认：备份介质：只用本地硬盘。',{time:'2026-03-01T12:00:00.000Z'})]);
    const [ok,a]=await call(s,'/api/import',owner,archive);
    assert.equal(ok,201);
    const [,proposed]=await call(s,'/api/twin/propose',owner,{source:a.id});
    const candidate=proposed.choices[0];
    const [confirm]=await call(s,'/api/twin/confirm',owner,{source:a.id,line:candidate.line,topic:candidate.label,span:candidate.span,expected:0,confirm:true});
    assert.ok(confirm>=200&&confirm<300);
    const [,v1]=await call(s,'/api/import',owner,{...note,raw_only:true});
    const [,v2]=await call(s,'/api/import',owner,{...more,raw_only:true});
    assert.equal(v2.revision,2);
    const [,snapshot]=await call(s,'/api/export',owner);
    const {restore}=await inspectBackup(snapshot);
    assert.equal(restore.hosted,false);
    assert.deepEqual(restore.counts.original,{current:2,history:1});
    assert.equal(restore.counts.memory.current,1);
    const wrong=structuredClone(snapshot);
    wrong.records[0].title='checksum changes';
    await assert.rejects(restoreEmptyTarget({db:t,owner:restored,backup:wrong}),/校验码不匹配/u);
    assert.equal(target.prepare('SELECT count(*) n FROM note_versions').get().n,0);
    await assert.rejects(restoreEmptyTarget({db:t,owner:'',backup:snapshot}),/verified target owner/u);
    failing.exec('CREATE TRIGGER abort_second BEFORE INSERT ON note_versions WHEN NEW.id = '+v1.id+" BEGIN SELECT RAISE(ABORT, 'injected test failure'); END");
    await assert.rejects(restoreEmptyTarget({db:f,owner:restored,backup:snapshot}),/injected test failure/u);
    assert.equal(failing.prepare('SELECT count(*) n FROM note_versions').get().n,0);
    assert.equal(await restoreEmptyTarget({db:t,owner:restored,backup:snapshot}),snapshot.records.length);
    const [,cloned]=await call(t,'/api/export',restored);
    assert.deepEqual(cloned.records,snapshot.records);
    assert.equal((await call(t,'/api/source/'+a.id,restored))[1].body,archive.body);
    assert.equal((await call(t,'/api/source/'+a.id,owner))[0],404);
    for(const suffix of ['', '?history=1']){
      assert.deepEqual((await call(t,'/api/graph'+suffix,restored))[1],(await call(s,'/api/graph'+suffix,owner))[1]);
    }
    for(const id of [restored,'another-target']){
      await assert.rejects(restoreEmptyTarget({db:t,owner:id,backup:snapshot}),/target already has records/u);
    }
    assert.deepEqual((await call(t,'/api/export',restored))[1].records,snapshot.records);
    assert.equal((await call(t,'/api/workflow/restore',restored,{}))[0],404);
  }finally{source.close();target.close();failing.close();}
});

test('Opt-in citation feedback survives unseen courtesy framing but never changes the topic or original record',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const ask=async(message,owner)=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message},owner))[1].reply;
    const old=await archiveNote('research-old',[archiveMessage('assistant','标定依据：旧机型。光学标定：旧机型。光学标定费用：仅供参考。')]);
    const [,bad]=await post('/api/import',old);
    const [,good]=await post('/api/import',await archiveNote('research-new',[archiveMessage('user','标定依据：新版说明。光学标定：新版说明。')]));
    const [,bobOld]=await post('/api/import',old,'bob');
    const [,turn]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'标定依据'});
    const drop={source:turn.id,citation:bad.id,kind:'evidence'};
    assert.equal((await post('/api/control/feedback',drop))[0],200);
    const req={turn:turn.id,citation:bad.id,phrase:'光学标定',frames:true};
    const held='麻烦帮我确认：光学标定？',neg='我想再核对一下：光学标定费用？',multi='麻烦帮我确认：光学标定；费用？';
    const before=await ask(held),negBefore=await ask(neg),multiBefore=await ask(multi);
    assert.match(before,/旧机型/u);assert.match(negBefore,/仅供参考/u);assert.match(multiBefore,/旧机型/u);
    const [,preview]=await post('/api/control/link',{...req,action:'preview'});
    assert.notEqual(preview.example.question,held);
    assert.deepEqual(preview.example.after.originals.map(r=>r.id),[good.id]);
    const confirm={...req,action:'enable',confirm:true,stamp:preview.stamp};
    assert.equal((await post('/api/control/link',{...confirm,frames:false}))[0],409);
    const [status,rule]=await post('/api/control/link',confirm);assert.equal(status,200);
    assert.match(await ask(held),/新版说明/u);
    assert.doesNotMatch(await ask(held),/旧机型/u);
    assert.equal(await ask(neg),negBefore);
    assert.equal(await ask(multi),multiBefore);
    assert.match(await ask(held,'bob'),new RegExp('来源 '+bobOld.id,'u'));
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    assert.equal((await call(db,'/api/source/'+bad.id,'alice'))[1].body,old.body);
    const [,snapshot]=await call(db,'/api/export','alice');
    const {inspectBackup}=await import('../web/backup-validation.mjs');
    assert.equal((await inspectBackup(snapshot)).stats.activeLinks,1);
    assert.equal((await post('/api/control/link',{action:'disable',id:rule.id,confirm:true}))[0],200);
    assert.equal(await ask(held),before);
  }finally{sql.close();}
});

test('Curator escalates one archive conflict to the manager and resumes the original run once without changing approved memory',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(D1.from(sql),path,owner,p);
    const root='/api/learning/archives',topic='存档位置';
    const [,latest]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我确认：存档位置：新地址。'});
    assert.equal((await post('/api/twin/confirm',{source:latest.id,line:2,topic,expected:0,confirm:true}))[1].saved,true);
    const [,memo]=await post('/api/twin/history',{topic});
    async function start(n){
      const fixture=await archiveNote('consultation-'+n,[archiveMessage('user','我确认：存档位置：旧地址 '+n+'。',{time:'2020-02-01T00:00:00.000Z'})]);
      const [,source]=await post('/api/import',fixture);
      const [,setup]=await post(root,{action:'start',ids:[source.id],confirm:true});
      const req={job:setup.job.id,cursor:0,confirm:true};
      const [status,prep]=await post(root,{...req,action:'consult-start'});
      assert.equal(status,200);
      const c=prep.consultation;
      assert.equal(c.state,'checkpoint');
      assert.deepEqual(c.roles,['curator','manager']);
      assert.equal(c.disposition,'retain-current-queue-review-only');
      assert.deepEqual([c.next.source,c.prior.source],[source.id,latest.id]);
      assert.equal(c.next.line,archiveRecords(fixture.body)[0].line);
      assert.equal(c.prior.line,2);
      assert.equal(sql.prepare('SELECT count(*) n FROM note_versions WHERE owner=? AND source_key=?').get('alice','~learn-'+source.id).n,0);
      assert.doesNotMatch(sql.prepare("SELECT body FROM note_versions WHERE body LIKE ? AND source_key LIKE '~trace-consult-%'").get('%'+c.run+'%').body,/旧地址|新地址/u);
      return {req:{...req,run:c.run},source,fixture};
    }
    const resume=(x,owner='alice')=>post(root,{...x.req,action:'consult-resume'},owner);
    const close=x=>post(root,{...x.req,action:'close'});
    const first=await start(1);
    assert.equal((await resume(first,'bob'))[0],409);
    assert.equal((await post(root,{...first.req,action:'step'}))[0],409);
    // A new request/DB adapter resumes after the committed manager decision.
    assert.equal((await post(root,{...first.req,action:'consult-view'}))[1].consultation.run,first.req.run);
    const [,one]=await resume(first);assert.equal(one.consultation.state,'pending');
    assert.equal(one.replayed,false);
    assert.equal((await resume(first))[1].replayed,true);
    const [,inbox]=await post('/api/learning/inbox',{});
    assert.equal(inbox.items.filter(i=>i.source===first.source.id).length,1);
    assert.deepEqual((await post('/api/twin/history',{topic}))[1],memo);
    assert.equal((await call(db,'/api/graph','alice'))[1].facts.find(e=>e.relation===topic).object,'新地址');
    const [,exported]=await call(db,'/api/export','alice');
    assert.ok(exported.records.every(r=>!r.source_key.startsWith('~trace-consult-')));
    await close(first);
    const revoked=await start(2);
    assert.equal((await post(root,{...revoked.req,action:'consult-cancel'}))[1].cancelled,true);
    assert.equal((await resume(revoked))[0],404);
    await close(revoked);
    const blocked=await start(3);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.equal((await resume(blocked))[1].paused,true);
    await post('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.equal((await resume(blocked))[0],409);
    await close(blocked);
    const replaced=await start(4);
    await post('/api/import',{...replaced.fixture,body:replaced.fixture.body.replace('旧地址 4','另一个地址')});
    assert.equal((await resume(replaced))[0],409);
    await close(replaced);
    const changed=await start(5);
    const [,fresh]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我确认：存档位置：更新地址。'});
    assert.equal((await post('/api/twin/confirm',{source:fresh.id,line:2,topic,expected:1,expectedId:memo.entries[0].id,confirm:true}))[1].saved,true);
    assert.equal((await resume(changed))[0],409);
    for(const n of [revoked,blocked,replaced,changed])
      assert.equal(sql.prepare('SELECT count(*) n FROM note_versions WHERE owner=? AND source_key=?').get('alice','~learn-'+n.source.id).n,0);
  }finally{sql.close();}
});

test('One persisted Harness run hands an original dialogue gap to curator then manager and back to dialogue, without promoting memory',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    // A new wrapper for every request, like an interrupted UI / fresh worker.
    const post=(path,p,owner='alice')=>call(D1.from(sql),path,owner,p);
    const agentURL='/api/agent/review', govURL='/api/governor/consultation';
    const begin=async query=>{
      const original={id:crypto.randomUUID(),message:query};
      const [,turn]=await post('/api/agent/chat',original);
      assert.match(turn.reply,/没有找到相关资料/u);
      const req={turn:turn.id,confirm:true};
      assert.equal((await post(agentURL,{...req,action:'view'}))[1].review,null);
      const [code,result]=await post(agentURL,{...req,action:'prepare'});
      assert.equal(code,200);assert.equal(result.review.state,'checkpoint');
      assert.equal(result.review.flow,1);
      assert.equal(result.review.disposition,'hold-answer-check-site-evidence-only');
      return {turn,original,req:{...req,run:result.review.id}};
    };
    const review=(x,action='resume',owner='alice')=>post(agentURL,{...x.req,action},owner);
    const manage=(x,action='decide',decision='approve',owner='alice')=>post(govURL,{...x.req,action,decision},owner);
    const a=await begin('  涡轮凭据？  ');
    assert.equal((await review(a,'resume','bob'))[0],404);
    assert.equal((await review(a,'resume',null))[0],401);
    assert.equal((await review(a))[0],409);
    assert.equal((await manage(a))[0],409);
    assert.deepEqual((await post(govURL,{action:'list'},'bob'))[1],{runs:[]});
    assert.equal((await review(a,'view'))[1].review.id,a.req.run);
    assert.equal((await review(a,'prepare'))[1].review.id,a.req.run);
    const [,noEvidence]=await review(a,'curate');
    assert.equal(noEvidence.review.state,'proposed');assert.equal(noEvidence.review.proposedCount,0);
    assert.equal((await review(a,'curate'))[1].replayed,true);
    assert.equal((await review(a))[0],409);
    assert.equal((await review(a,'decide'))[0],400); // cannot invoke manager through dialogue
    assert.equal((await manage(a,'decide','approve','bob'))[0],404);
    assert.equal((await post(govURL,{...a.req,action:'decide',decision:'approve',confirm:false}))[0],400);
    assert.equal((await manage(a))[1].review.state,'approved');
    assert.equal((await manage(a))[1].replayed,true);
    const [,none]=await review(a);
    assert.deepEqual(none.review.refs,[]);assert.equal(none.replayed,false);
    assert.equal((await review(a))[1].replayed,true);

    const b=await begin('河面观测位置');
    const doc={raw_only:true,source:'river-source',title:'虚构测量笔记',body:'河面资料\n河面观测位置：第二观测点。'};
    await post('/api/import',{...doc,source:'bob-river',body:'河面观测位置：只属于另一位访问者。'},'bob');
    const [,ref]=await post('/api/import',doc);
    const expected=[{source:ref.id,line:2,author:'note',version:1}];
    const [,plan]=await review(b,'curate');
    assert.equal(plan.review.proposedCount,1);assert.deepEqual(plan.review.refs,[]);
    assert.equal((await post(govURL,{action:'list'}))[1].runs[0].id,b.req.run);
    assert.deepEqual((await manage(b,'view'))[1].review.refs,expected);
    assert.equal((await post(govURL,{...b.req,action:'view',run:'incorrect'}))[1].review,null);
    assert.equal((await manage(b))[1].review.id,b.req.run);
    const [,checked]=await review(b);
    assert.equal(checked.review.state,'checked');
    assert.deepEqual(checked.review.refs,expected);
    assert.equal((await review(b))[1].review.id,b.req.run);
    const [,state]=await post('/api/agent/state',{});
    assert.equal(state.turns.filter(t=>t.user===b.original.message).length,1);
    const t=state.turns.find(t=>t.id===b.turn.id);
    assert.equal(t.reply,b.turn.reply);assert.equal(t.reviewAvailable,true);
    assert.equal((await post('/api/agent/chat',b.original))[1].duplicate,true);
    assert.deepEqual((await post('/api/governor/state',{}))[1].profile,[]);
    const trace=sql.prepare("SELECT body FROM note_versions WHERE source_key=? AND owner=?").get('~trace-dialogue-review-'+b.turn.id,'alice').body;
    assert.doesNotMatch(trace,/河面|观测|第二/u);
    assert.ok((await call(D1.from(sql),'/api/export','alice'))[1].records.every(r=>!r.source_key.startsWith('~trace-dialogue-review-')));
    await post('/api/import',{...doc,body:'更新版河面观测位置为旁边栈桥。'});
    const stale=(await review(b,'view'))[1].review;
    assert.equal(stale.removed,true);assert.deepEqual(stale.refs,[]);
    assert.equal((await manage(b,'revoke'))[1].review.state,'revoked');
    assert.equal((await manage(b,'revoke'))[1].replayed,true);
    assert.equal((await review(b))[0],409);

    const c=await begin('河道旧曲线');
    assert.equal((await review(c,'discard'))[1].review,null);
    assert.equal((await review(c))[0],404);
    const e=await begin('河道测试偏置');
    await post('/api/governor/policy',{expected:0,enabled:false,confirm:true});
    assert.equal((await manage(e))[1].paused,true);
    assert.equal((await review(e))[1].paused,true);
    await post('/api/governor/policy',{expected:1,enabled:true,confirm:true});
    assert.equal((await review(e,'curate'))[0],409);
    assert.equal((await review(e,'view'))[1].review.state,'expired');

    const changed=await begin('三峡实验高度');
    await post('/api/import',{...doc,source:'height-source',body:'三峡实验高度为 77 米。'});
    await review(changed,'curate');
    assert.equal((await manage(changed,'view'))[1].review.proposedCount,1);
    assert.equal((await manage(changed))[0],200);
    await post('/api/import',{...doc,source:'height-source',body:'三峡实验高度为 78 米。'});
    assert.equal((await review(changed))[0],409);
    assert.equal((await manage(changed,'view'))[1].review.removed,true);

    const rejected=await begin('空间高度三号坐标');
    const newer={...doc,source:'space-source',body:'空间高度三号坐标为北边。'};
    await post('/api/import',newer);
    assert.equal((await review(rejected,'curate'))[1].review.proposedCount,1);
    await post('/api/import',{...newer,body:'空间高度三号坐标为南边。'});
    assert.equal((await manage(rejected))[0],409);
    assert.equal((await manage(rejected,'decide','reject'))[1].review.state,'rejected');
    assert.equal((await review(rejected))[0],409);

    const n=await begin('删掉的虚构问题');
    await review(n,'curate');
    await post('/api/delete',{id:n.turn.id,confirm:true});
    assert.equal((await manage(n))[0],404);
    assert.equal(sql.prepare('SELECT count(*) n FROM note_versions WHERE source_key=?').get('~trace-dialogue-review-'+n.turn.id).n,0);

    const legacy=await begin('版本四十一原有流程');
    sql.prepare("UPDATE note_versions SET body=json_remove(body,'$.flow') WHERE source_key=?").run('~trace-dialogue-review-'+legacy.turn.id);
    assert.equal((await review(legacy))[1].review.state,'checked');
  }finally{sql.close();}
});

test('Explicit cloud configuration and scoped complete replies preserve evidence pointers with mock transport only',async()=>{
  const sql=new DatabaseSync(':memory:');
  const real=globalThis.fetch;
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const archive=await archiveNote('cloud-observatory',[
      archiveMessage('user','天文航标：用户原话。',{time:'2020-02-01T12:13:22.000Z',attachmentCount:1}),
      archiveMessage('assistant','天文航标：助手意见。')
    ]);
    const [,source]=await post('/api/import',archive);
    const [,hidden]=await post('/api/import',{raw_only:true,source:'hidden',title:'第二个账号',body:'天文航标：其他人的数据。'},'bob');
    let mocked,requests=[];
    const complete=reply=>Response.json({status:'completed',output:[
      {type:'reasoning',summary:[]},{type:'message',role:'assistant',content:[{type:'output_text',text:reply}]}
    ]});
    globalThis.fetch=async(url,init)=>{
      assert.equal(url,'https://api.openai.com/v1/responses');assert.equal(init.redirect,'error');
      const req=JSON.parse(init.body);requests.push(req);
      const {current_message}=JSON.parse(req.input);
      assert.ok(sql.prepare("SELECT id FROM note_versions WHERE owner='alice' AND source_key LIKE '~dialogue-%' AND rev=1 AND body=?")
        .get('[你的原话]\n'+current_message));
      return typeof mocked==='function'?await mocked():mocked;
    };
    const env={DB:db,OPENAI_API_KEY:'invented-not-a-real-credential',OPENAI_MODEL:'test-explicit-model'};
    async function ask(message,flags={},vars=env,id=crypto.randomUUID()){
      const r=await worker.fetch(new Request('https://example.invalid/api/agent/chat',{method:'POST',headers:{
        'Content-Type':'application/json','X-Twin-Request':'1','oai-authenticated-user-id':'alice'
      },body:JSON.stringify({id,message,...flags})}),vars);
      assert.equal(r.status,200);return r.json();
    }
    const opts={useModel:true,useContext:true};
    const missing=await ask('我确认：虚构待审核：不要丢失。',opts,{...env,OPENAI_MODEL:''});
    assert.equal(missing.cloudIssue,'model-required');assert.equal(missing.mode,'evidence');
    assert.equal(requests.length,0);
    assert.ok((await post('/api/learning/inbox',{}))[1].items.some(x=>x.source===missing.id));
    await ask('天文航标是什么？',{useModel:false,useContext:true});
    assert.equal(requests.length,0);
    mocked=complete('没有上下文也不能硬加引用 [来源 '+source.id+']');
    assert.equal((await ask('天文航标是什么？',{useModel:true,useContext:false})).cloudIssue,'invalid-citation');
    assert.deepEqual(JSON.parse(requests[0].input).reference_data,[]);
    mocked=complete('原话在这里 [来源 '+source.id+']');
    const localId=crypto.randomUUID();
    const success=await ask('天文航标是什么？',opts,env,localId);
    assert.equal(success.mode,'model');assert.equal(requests[1].model,'test-explicit-model');assert.equal(requests[1].store,false);
    const context=JSON.parse(requests[1].input).reference_data;
    assert.ok(context.earlier_turns.every(t=>t.messages[0].role==='user'&&t.messages[1].role==='assistant'));
    assert.deepEqual(context.references.map(r=>[r.source,r.source_version,r.role,r.branch,r.source_time,r.attachment_status]),
      [[source.id,1,'user','selected','2020-02-01T12:13:22.000Z','omitted']]);
    assert.doesNotMatch(JSON.stringify(context),/其他人的数据/u);
    const state=(await post('/api/agent/state',{}))[1];
    assert.equal(state.turns.find(x=>x.id===success.id).citationMap[0].line,archiveRecords(archive.body)[0].line);
    assert.equal((await ask('天文航标是什么？',opts,env,localId)).duplicate,true);
    assert.equal(requests.length,2);
    const interruptedId=crypto.randomUUID();
    sql.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      VALUES('alice',?,'分身对话',?,'[]','invented',?,1)`).run('~dialogue-'+interruptedId,'[你的原话]\n天文航标中断重试',new Date().toISOString());
    assert.equal((await ask('天文航标中断重试',opts,env,interruptedId)).cloudIssue,'retry-evidence-only');
    assert.equal(requests.length,2);
    for(const [response,error] of [
      [new Response('mock diagnostic should never leak',{status:401}),'authorization'],
      [new Response('',{status:404}),'model-unavailable'],
      [Response.json({status:'completed',output:[]}),'empty-response'],
      [Response.json({status:'incomplete',output:[]}),'empty-response'],
      [complete('来自另一个账户 [来源 '+hidden.id+']'),'invalid-citation'],
      [complete('不规范的标记［来源９］'),'invalid-citation']
    ]){
      mocked=response;
      const r=await ask('天文航标是什么？',opts);
      assert.equal(r.mode,'fallback');assert.equal(r.cloudIssue,error);
      assert.match(r.reply,/用户原话/u);assert.doesNotMatch(r.reply,/diagnostic|另一个账户|不规范/u);
    }
    mocked=async()=>{
      await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
      return complete('暂停后必须丢弃的云端候选文本');
    };
    const paused=await ask('天文航标是什么？',opts);
    assert.equal(paused.mode,'paused');assert.doesNotMatch(paused.reply,/必须丢弃/u);
    const sum=sql.prepare("SELECT group_concat(body) AS b FROM note_versions WHERE source_key LIKE '~trace-%'").get().b;
    assert.doesNotMatch(sum,/invented-not-a-real-credential|mock diagnostic|用户原话。|其他人的数据。/u);
  }finally{globalThis.fetch=real;sql.close();}
});

test('Bounded front-door clarification preserves two exactly attributable user lines and does not promote a hypothesis',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const say=(text,owner,w=crypto.randomUUID())=>post('/api/agent/chat',{id:w,message:text},owner);
    const first='我决定以后周末复盘。',second='周日晚上，先试两周。',third='如果我改周六，会改掉现在的安排吗？';
    const [,quest]=await say(first);
    assert.equal(quest.clarification,'ask');
    assert.match(quest.reply,/周六还是周日复盘/u);
    const [,wrongOwner]=await say(second,'bob');assert.equal(wrongOwner.clarification,undefined);
    const token=crypto.randomUUID();
    const [,draft]=await say(second,'alice',token);
    assert.equal(draft.clarification,'draft');
    assert.match(draft.reply,/周日晚上复盘，只先试 2 周/u);
    const [,special]=await say(third);
    assert.equal(special.clarification,'hypothetical');assert.match(special.reply,/不会改掉/u);
    const [,again]=await say(second,'alice',token);
    assert.equal(again.duplicate,true);assert.equal(again.reply,draft.reply);assert.equal(again.clarification,'draft');
    const [,state]=await post('/api/agent/state',{});
    assert.deepEqual(state.turns.filter(t=>t.draft).map(t=>t.id),[draft.id]);
    const item=state.turns.find(t=>t.id===draft.id).draft;
    assert.deepEqual([item.day,item.slot,item.weeks,item.topic],['周日','晚上',2,'复盘']);
    for(const [i,text] of [first,second].entries()){
      const ref=item.evidence[i];
      const [,original]=await call(db,'/api/source/'+ref.source,'alice');
      assert.equal(original.body.split('\n')[ref.line-1],text);
      assert.equal((await call(db,'/api/source/'+ref.source,'bob'))[0],404);
    }
    assert.deepEqual((await post('/api/twin/history',{}))[1].entries,[]);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    assert.deepEqual((await post('/api/learning/inbox',{}))[1].items,[]);
    await say(first);
    await say('一条不相关的话，打断了上下文。');
    assert.equal((await say(second))[1].clarification,undefined);
    await say(first);
    assert.equal((await say('也许周日晚上，先试两周？'))[1].clarification,undefined);
    await post('/api/delete',{id:quest.id,confirm:true});
    assert.equal((await post('/api/agent/state',{}))[1].turns.some(t=>t.draft),false);
  }finally{sql.close();}
});

test('Only an explicit owner approval records a time-limited trial backed by two originals and restores without changing profile',async()=>{
  const sql=new DatabaseSync(':memory:');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {validateExport,restoreLocal}=await import('../scripts/restore-local.mjs');
  const {validateBackup}=await import('../web/backup-validation.mjs');
  const dir=mkdtempSync(join(tmpdir(),'twin-trial-synthetic-'));
  let restored;
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const say=text=>post('/api/agent/chat',{id:crypto.randomUUID(),message:text});
    const rpc=(action,p={},owner='alice')=>post('/api/twin/trials',{...p,action},owner);
    const first='我决定以后周末复盘。',second='周日晚上，先试两周。';
    const [,a]=await say(first);const [,b]=await say(second);
    const id=b.id;
    assert.deepEqual((await rpc('list'))[1].plans,[]);
    assert.equal((await rpc('preview',{turn:id},'bob'))[0],404);
    assert.equal((await rpc('preview',{turn:id},null))[0],401);
    const [,firstReview]=await rpc('preview',{turn:id});
    assert.equal((await rpc('approve',{turn:id,stamp:firstReview.stamp,confirm:false}))[0],409);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.equal((await rpc('approve',{turn:id,stamp:firstReview.stamp,confirm:true}))[1].paused,true);
    await post('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.equal((await rpc('approve',{turn:id,stamp:firstReview.stamp,confirm:true}))[0],409);
    const [,prep]=await rpc('preview',{turn:id});
    assert.notEqual(prep.stamp,firstReview.stamp);
    const params={turn:id,stamp:prep.stamp,confirm:true};
    const [,approved]=await rpc('approve',params);
    const plan=approved.plan;
    assert.deepEqual([plan.day,plan.slot,plan.weeks,plan.state],['周日','晚上',2,'active']);
    assert.equal(Date.parse(plan.expiresAt)-Date.parse(plan.approvedAt),14*86400000);
    const stored=sql.prepare('SELECT body,created_at FROM note_versions WHERE id=?').get(plan.id);
    const past='2020-01-01T00:00:00.000Z',end='2020-01-15T00:00:00.000Z';
    const changeRow=sql.prepare('UPDATE note_versions SET body=?,created_at=? WHERE id=?');
    changeRow.run(JSON.stringify({...JSON.parse(stored.body),approvedAt:past,expiresAt:end}),past,plan.id);
    assert.equal((await rpc('list'))[1].plans[0].state,'expired');
    changeRow.run(stored.body,stored.created_at,plan.id);

    assert.deepEqual(plan.evidence,prep.draft.evidence);
    assert.equal((await rpc('approve',params))[1].already,true);
    assert.equal((await rpc('list',{},'bob'))[1].plans.length,0);
    for(const [i,text] of [first,second].entries()){
      const ref=plan.evidence[i];assert.equal((await call(db,'/api/source/'+ref.source,'alice'))[1].body.split('\n')[ref.line-1],text);
    }
    assert.deepEqual((await post('/api/twin/history',{}))[1].entries,[]);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    await say('如果我改周六，会改掉现在的安排吗？');
    assert.equal((await rpc('list'))[1].plans[0].day,'周日');
    assert.equal((await rpc('revoke',{turn:id,expected:plan.id+1,confirm:true}))[0],409);
    assert.equal((await rpc('revoke',{turn:id,expected:plan.id,confirm:true},'bob'))[0],404);
    assert.equal((await rpc('revoke',{turn:id,expected:plan.id,confirm:true}))[1].plan.state,'revoked');
    assert.equal((await rpc('approve',params))[1].plan.state,'revoked');
    const [,exp]=await call(db,'/api/export','alice');
    assert.ok(validateExport(exp).some(r=>r.source_key==='~trial-'+id&&r.rev===2));
    const bad=structuredClone(exp);
    const r=bad.records.find(x=>x.source_key==='~trial-'+id);
    r.body=JSON.stringify({...JSON.parse(r.body),priorSource:777777});
    assert.throws(()=>validateBackup(bad),/两条用户原话/u);
    const target=join(dir,'new.sqlite');
    restoreLocal(exp,target);
    restored=new DatabaseSync(target);
    const restoredOwner=D1.from(restored);
    const roundTrip=(await call(restoredOwner,'/api/twin/trials','local-owner',{action:'list'}))[1];
    assert.equal(roundTrip.plans[0].state,'revoked');assert.deepEqual(roundTrip.plans[0].evidence,plan.evidence);
    await post('/api/delete',{id:a.id,confirm:true});
    assert.deepEqual((await rpc('list'))[1].plans,[]);
    const [,final]=await call(db,'/api/export','alice');
    assert.doesNotThrow(()=>validateExport(final));
  }finally{restored?.close();sql.close();rmSync(dir,{recursive:true,force:true});}
});

test('Owner-selected archive excerpts omit whole flagged/alternate/unselected messages and never replace searchable raw history',async()=>{
  const {localArchivePreview,previewArchiveCopy,selectedArchiveCopy}=await import('../web/archive.js');
  const {readArchiveCopy}=await import('../web/archive-copy-format.mjs');
  const {validateExport,restoreLocal}=await import('../scripts/restore-local.mjs');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const marker='INVENTED_VALUE_FOR_TEST_927',unrecognized='oddcredential~sampleX73',branchText='PRIVATE_ALTERNATE_BRANCH',id='INVENTED_CHAT_ID_NOT_COPIED';
  const a='  我确认：虚构设置：这行不能自动当作决定。  \r\n尾行。   ';
  const b='助手：普通可用的句子。';
  const make=(parent,role,text,at)=>({parent,message:{author:{role},content:{parts:[text]},create_time:at}});
  const data=[{id,title:'password: '+marker,current_node:'d',is_archived:true,mapping:{
    a:make(null,'user',a,1700000001),b:make('a','assistant',b,1700000002),c:make('b','user','password: '+marker,1700000003),
    d:make('c','user','特别格式 '+unrecognized,1700000004),x:make('a','user',branchText,1700000005)
  }}];
  const original=JSON.stringify(data),dir=mkdtempSync(join(tmpdir(),'twin-copy-restore-'));
  const sql=new DatabaseSync(':memory:');
  let local;
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const file=new File([original],'conversations.json');
    const {chats:[chat]}=await localArchivePreview([file]);
    const preview=previewArchiveCopy(chat);
    assert.deepEqual([preview.counts.flagged,preview.counts.notCurrent,preview.totalMessages],[1,1,5]);
    assert.doesNotMatch(JSON.stringify(preview),new RegExp(marker+'|'+branchText));
    // A pattern not in the heuristic still requires explicit, per-message selection.
    assert.match(JSON.stringify(preview),new RegExp(unrecognized,'u'));
    const only=new Set([a,b]),indexes=preview.choices.filter(x=>only.has(x.text)).map(x=>x.index);
    const copy=selectedArchiveCopy(chat,indexes);
    assert.equal(await file.text(),original);
    assert.doesNotMatch(JSON.stringify(copy),new RegExp(marker+'|'+unrecognized+'|'+branchText+'|'+id));
    assert.equal(copy.archived,true);
    assert.deepEqual(copy.entries.map(x=>[x.role,x.text]),[['user',a],['assistant',b]]);
    assert.equal(copy.entries[0].time,new Date(1700000001000).toISOString());
    assert.throws(()=>selectedArchiveCopy(chat,[99]),/不可添加/u);
    assert.deepEqual(previewArchiveCopy({...chat,branchKnown:false}).choices,[]);
    const route='/api/archive/copy',req={copy,confirm:true};
    assert.equal((await post(route,{...req,confirm:false}))[0],400);
    assert.equal((await post(route,req,null))[0],401);
    assert.equal((await post(route,{...req,copy:{...copy,entries:[{...copy.entries[0],text:'password: '+marker}]}}))[0],400);
    const [code,saved]=await post(route,req);
    assert.deepEqual([code,saved.kept,saved.omitted],[201,2,3]);
    assert.equal((await post(route,req))[1].unchanged,true);
    assert.equal((await call(db,'/api/source/'+saved.id,'bob'))[0],404);
    const [,s]=await call(db,'/api/source/'+saved.id,'alice');
    assert.deepEqual(s.archiveCopy,copy);assert.equal(s.archiveFormat,'raw-only');
    assert.deepEqual(readArchiveCopy(s.body),copy);
    assert.equal((await post('/api/import',{source:s.source_key,title:'变造',body:'禁止替换',raw_only:true}))[0],400);
    assert.equal((await post('/api/twin/ask',{query:'虚构设置'}))[1].known,false);
    assert.deepEqual((await post('/api/twin/propose',{source:saved.id}))[1].choices,[]);
    assert.equal((await post('/api/twin/confirm',{source:saved.id,line:2,expected:0,topic:'虚构设置',confirm:true}))[0],400);
    const [,lookup]=await call(db,'/api/search?q='+encodeURIComponent('虚构设置'),'alice');
    assert.equal(lookup.matches[0].id,saved.id);
    assert.equal((await post('/api/workflow/readiness',{includeCoverage:true}))[1].coverage.archiveCopies,1);
    const [,ordinary]=await post('/api/import',await archiveNote(id,[archiveMessage('user',a)]));
    assert.notEqual(ordinary.id,saved.id);
    assert.equal((await post(route,req))[1].id,saved.id);
    const [,backup]=await call(db,'/api/export','alice');
    assert.doesNotMatch(JSON.stringify(backup),new RegExp(marker+'|'+unrecognized+'|'+branchText));
    assert.ok(validateExport(backup).some(r=>r.id===saved.id));
    restoreLocal(backup,join(dir,'twin-new.sqlite'));
    local=new DatabaseSync(join(dir,'twin-new.sqlite'));
    assert.deepEqual((await call(D1.from(local),'/api/source/'+saved.id,'local-owner'))[1].archiveCopy,copy);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
  }finally{local?.close();sql.close();rmSync(dir,{recursive:true,force:true});}
});

test('Owner transfer exercise preserves two exact versions, separates peeking and self-rating, and survives isolated restore',async()=>{
  const sql=new DatabaseSync(':memory:');
  const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
  const root=mkdtempSync(join(tmpdir(),'twin-transfer-'));
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const rpc=(path,p,owner='alice',headers={})=>call(D1.from(sql),path,owner,p,headers);
    const exercise=(action,p={},owner='alice',headers={})=>rpc('/api/study/transfer',{action,...p},owner,headers);
    const oldLine='  演练基线使用想象中的慢速方案。 '; const currentLine='演练基线改用虚构的分区方案。';
    const question='如果请求在另一种规模下翻倍，你会如何套用这个变化？';
    async function pair(key){
      const input={source:key,title:'演练笔记 '+key,body:'无变化第一行。\r\n'+oldLine,raw_only:true};
      const [,old]=await rpc('/api/import',input);
      const [,current]=await rpc('/api/import',{...input,body:'无变化第一行。\n'+currentLine});
      return {input,p:{priorSource:old.id,source:current.id},author:{priorSource:old.id,source:current.id,priorLine:2,line:2,question,confirm:true}};
    }
    const a=await pair('sample-a');
    assert.equal((await exercise('options',{source:a.p.source},'bob'))[0],404);
    const [,options]=await exercise('options',{source:a.p.priorSource});
    assert.deepEqual([options.latest.id,options.older[0].id],[a.p.source,a.p.priorSource]);
    assert.equal((await exercise('create',{...a.author,confirm:false}))[0],400);
    assert.equal((await exercise('create',{...a.author,question:currentLine}))[0],400);
    assert.equal((await exercise('create',{...a.author,line:1,priorLine:1}))[0],409);
    assert.equal((await exercise('create',a.author,'alice',{Origin:'https://cross.test'}))[0],403);
    const [ok,prepared]=await exercise('create',a.author);
    assert.equal(ok,200);assert.equal(prepared.card.state,'ready');
    assert.equal((await exercise('create',a.author))[1].duplicate,true);
    assert.equal((await exercise('create',{...a.author,question:'换一个新场景还会用这个规则吗？'}))[0],409);
    assert.doesNotMatch(JSON.stringify((await exercise('list'))[1]),/想象中的慢速|虚构的分区/u);
    assert.equal((await exercise('score',{...a.p,explained:true,applied:true,confirm:true}))[0],409);
    assert.equal((await exercise('reveal',{...a.p,mode:'attempt',confirm:true},'bob'))[0],404);
    const [opened,reveal]=await exercise('reveal',{...a.p,mode:'attempt',confirm:true});
    assert.equal(opened,200);assert.equal(reveal.card.state,'attempted');
    assert.deepEqual(reveal.evidence,[{source:a.p.priorSource,line:2,version:1,text:oldLine,role:'prior'},
      {source:a.p.source,line:2,version:2,text:currentLine,role:'current'}]);
    const ratings={...a.p,explained:true,applied:false,confirm:true};
    assert.equal((await exercise('score',ratings))[1].card.applied,false);
    assert.equal((await exercise('score',ratings))[1].duplicate,true);
    assert.equal((await exercise('score',{...ratings,applied:true}))[0],409);

    const b=await pair('sample-b');
    await exercise('create',b.author);
    assert.equal((await exercise('reveal',{...b.p,mode:'peek',confirm:true}))[1].card.state,'peek');
    assert.equal((await exercise('reveal',{...b.p,mode:'attempt',confirm:true}))[1].card.state,'peek');
    assert.equal((await exercise('score',{...b.p,explained:true,applied:true,confirm:true}))[0],409);
    assert.equal((await exercise('create',{...a.author,priorSource:b.p.priorSource}))[0],404);
    await rpc('/api/import',{...a.input,body:'当前值改变到了第三个假设。'});
    assert.equal((await exercise('reveal',{...a.p,mode:'attempt',confirm:true}))[0],409);
    assert.equal((await exercise('list'))[1].items.find(x=>x.source===a.p.source).stale,true);
    const c=await pair('sample-c');
    await exercise('create',c.author);await exercise('reveal',{...c.p,mode:'attempt',confirm:true});
    await rpc('/api/import',{...c.input,body:'第三版发生改变。'});
    assert.equal((await exercise('score',{...c.p,explained:true,applied:true,confirm:true}))[0],409);
    await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await exercise('list'))[1],{paused:true});
    await rpc('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.deepEqual((await rpc('/api/governor/state',{}))[1].profile,[]);
    assert.equal((await rpc('/api/twin/stats',{}))[1].attempts,0);
    const [,snapshot]=await rpc('/api/export');
    const finished=snapshot.records.filter(x=>x.source_key.startsWith('~transfer-'));
    assert.equal(finished.length,1);
    const {inspectBackup,validateBackup}=await import('../web/backup-validation.mjs');
    const {restoreLocal}=await import('../scripts/restore-local.mjs');
    assert.equal((await inspectBackup(snapshot)).restore.counts.transfer.current,1);
    const tampered=structuredClone(snapshot);
    const broken=tampered.records.find(x=>x.id===finished[0].id);
    broken.body=JSON.stringify({...JSON.parse(broken.body),priorLine:1e6});
    assert.throws(()=>validateBackup(tampered),/迁移练习的原文或自评不一致/u);
    const target=join(root,'restored.sqlite');
    assert.ok(restoreLocal(snapshot,target)>0);
    const r=new DatabaseSync(target);
    try{
      const owner='local-owner';
      const [,restored]=await call(D1.from(r),'/api/study/transfer',owner,{action:'list'});
      assert.deepEqual(restored.items.map(x=>[x.state,x.explained,x.applied,x.stale]),[['scored',true,false,true]]);
    }finally{r.close();}
    await rpc('/api/delete',{id:a.p.source,confirm:true});
    assert.ok(!(await exercise('list'))[1].items.some(x=>x.source===a.p.source));
  }finally{sql.close();rmSync(root,{recursive:true,force:true});}
});

test('backup recovery appends only an owner-confirmed raw copy, without reviving edges or overwriting a live source',async()=>{
  const {normalizeRecovery,recoveryCanonical}=await import('../web/backup-recovery-format.mjs');
  const {createHash}=await import('node:crypto');
  const d=entry=>createHash('sha256').update(recoveryCanonical(entry)).digest('hex');
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sql),endpoint='/api/backup/recover-source';
  try{
    const entry=normalizeRecovery({originalKey:note.source,originalRev:2,title:'虚构备份记录',body:'虚构来源 → 依赖 → 另一个对象\r\n 第二行  \r\n'});
    const p={confirm:true,entry,digest:d(entry)};
    const [,live]=await call(db,'/api/import','alice',{...note,raw_only:true});
    assert.equal((await call(db,endpoint,null,p))[0],401);
    assert.equal((await call(db,endpoint,'alice',p,{Origin:'https://somewhere.invalid'}))[0],403);
    assert.equal((await call(db,endpoint,'alice',{...p,confirm:false}))[0],400);
    assert.equal((await call(db,endpoint,'alice',{...p,entry:{...entry,body:'内容变了'}}))[0],409);
    assert.equal((await call(db,endpoint,'alice',{...p,entry:{...entry,facts:[]}}))[0],400);
    const privateEntry={...entry,body:'api_key: SYNTHETIC_CREDENTIAL_ONLY'};
    assert.equal((await call(db,endpoint,'alice',{...p,entry:privateEntry,digest:d(privateEntry)}))[0],400);
    const reserved={...entry,originalKey:'~memory-123'};
    assert.equal((await call(db,endpoint,'alice',{...p,entry:reserved,digest:d(reserved)}))[0],400);
    const collision={...entry,originalKey:'pre-existing-recovered'};
    const collisionID='recovered-'+d(collision);
    sql.prepare("INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev) VALUES(?,?,?,?,?,?,?,?)")
      .run('alice',collisionID,'之前已有','不可覆盖','[]','earlier','2026-01-02T03:04:05.000Z',2);
    assert.equal((await call(db,endpoint,'alice',{...p,entry:collision,digest:d(collision)}))[0],409);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM note_versions WHERE substr(source_key,1,1) <> char(126)').get().n,2);
    const pair=await Promise.all([call(db,endpoint,'alice',p),call(db,endpoint,'alice',p)]);
    assert.deepEqual(pair.map(x=>x[0]).sort(),[200,201]);
    const [a,b]=pair.map(x=>x[1]);assert.equal(a.id,b.id);
    const [,found]=await call(db,'/api/source/'+a.id,'alice');
    assert.match(found.title,/备份副本 · 原 v2/u);
    assert.equal(found.body,entry.body);assert.equal(found.rev,1);
    assert.equal((await call(db,'/api/source/'+a.id,'bob'))[0],404);
    assert.equal((await call(db,'/api/source/'+live.id,'alice'))[1].body,note.body);
    assert.equal((await call(db,'/api/graph','alice'))[1].facts.length,0);
    assert.equal((await call(db,'/api/import','alice',{source:found.source_key,title:'篡改',body:'新内容',raw_only:true}))[0],400);
    const [,paused]=await call(db,'/api/governor/policy','alice',{enabled:false,expected:0,confirm:true});
    assert.equal(paused.enabled??paused.policy?.enabled??paused.governance?.enabled,false);
    const next={...entry,originalRev:3};
    assert.equal((await call(db,endpoint,'alice',{...p,entry:next,digest:d(next)}))[0],409);
    const [,other]=await call(db,endpoint,'bob',p);
    assert.notEqual(other.id,a.id);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE owner='alice' AND source_key=?").get(found.source_key).n,1);
  }finally{sql.close();}
});

test('backup recovery worker keeps private snapshots local and reveals only an eligible current selected source',async()=>{
  const {runInNewContext}=await import('node:vm');
  const {createHash}=await import('node:crypto');
  const sha=x=>createHash('sha256').update(x).digest('hex');
  const [_,text]=await call(undefined,'/backup/recovery-worker.js','alice');
  const headers=(await worker.fetch(new Request('https://example.invalid/backup/recovery-worker.js',{headers:{'oai-authenticated-user-id':'alice'}}),{})).headers;
  assert.match(headers.get('Content-Security-Policy'),/connect-src 'none'/u);
  const outputs=[],fake={postMessage:x=>outputs.push(JSON.parse(JSON.stringify(x)))};
  runInNewContext(text,{self:fake,crypto,TextEncoder,TextDecoder,Blob});
  const at='2026-01-02T03:04:05.000Z';
  const sources=[
    {id:1,source_key:'ordinary',rev:1,title:'旧记录',body:'上一版本独有文字'},
    {id:2,source_key:'ordinary',rev:2,title:'当前记录',body:'当前原文\r\n精确第二行  '},
    {id:3,source_key:'secret',rev:1,title:'隐藏记录',body:'password: DUMMY_NOT_A_REAL_PASSWORD'},
    {id:4,source_key:'archive-test',rev:1,title:'档案不在选择范围',body:'不可恢复原文'}
  ].map(r=>({...r,created_at:at,facts:[]}));
  const snap={version:2,captured_at:at,sha256:sha(JSON.stringify([2,at,sources])),records:sources};
  const send=async data=>{await fake.onmessage({data});return outputs.at(-1);};
  assert.equal((await send({op:'open',file:new Blob(['{']),ticket:1})).error!==undefined,true);
  assert.match((await send({op:'open',file:new Blob([JSON.stringify({...snap,sha256:'a'.repeat(64)})]),ticket:2})).error,/校验码不匹配/u);
  const checked=await send({op:'open',file:new Blob([JSON.stringify(snap)]),ticket:3});
  assert.deepEqual(checked.ready,{eligible:1,skipped:1,capturedAt:at});
  assert.doesNotMatch(JSON.stringify(checked),/文字|原文|DUMMY/u);
  const hits=await send({op:'search',ticket:4,query:'当前'});
  assert.deepEqual(hits.matches,[{id:2,title:'当前记录',rev:2}]);
  assert.match((await send({op:'preview',id:1,ticket:5})).error,/没有选到/u);
  assert.match((await send({op:'preview',id:3,ticket:6})).error,/没有选到/u);
  assert.equal((await send({op:'preview',id:2,ticket:7})).preview.entry.body,sources[1].body);
});

test('attachment supplement is a new raw document bound to one exact eligible message in the current archive',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sql), endpoint='/api/archive/supplements';
  try{
    const id='synthetic-attachment-series';
    const messages=[archiveMessage('user','这条消息的附件没导出。',{attachmentCount:2}),
      archiveMessage('assistant','这是另一个分支。',{attachmentCount:1,branch:true}),
      archiveMessage('user','只是一句普通文字。'),archiveMessage('assistant','',{attachmentCount:1})];
    const a=await archiveNote(id,messages);
    const [,saved]=await call(db,'/api/import','alice',a);
    const rows=archiveRecords(a.body),line=rows[0].line-1;
    const [,initial]=await call(db,endpoint,'alice',{source:saved.id});
    assert.equal(initial.current,true);assert.deepEqual(initial.anchors.map(x=>x.line),[line,rows[3].line-1]);
    assert.deepEqual(initial.supplements,[]);
    const p={source:saved.id,line,confirm:true,title:'虚构材料.md',body:'补档不是原附件。\r\n这里的空格要保留。  \r\n'};
    assert.equal((await call(db,endpoint,'alice',{...p,confirm:false}))[0],400);
    assert.equal((await call(db,endpoint,'bob',p))[0],404);
    assert.equal((await call(db,endpoint,'alice',p,{Origin:'https://other.invalid'}))[0],403);
    assert.equal((await call(db,endpoint,'alice',{...p,line:rows[1].line-1}))[0],409);
    assert.equal((await call(db,endpoint,'alice',{...p,line:rows[2].line-1}))[0],409);
    assert.equal((await call(db,endpoint,'alice',{...p,title:'../../执行.md'}))[0],400);
    assert.equal((await call(db,endpoint,'alice',{...p,body:'密码: INVENTED_ONLY'}))[0],400);
    const both=await Promise.all([call(db,endpoint,'alice',p),call(db,endpoint,'alice',p)]);
    assert.deepEqual(both.map(x=>x[0]).sort(),[200,201]);const [,copy]=both[0];
    assert.equal(copy.id,both[1][1].id);
    const [,list]=await call(db,endpoint,'alice',{source:saved.id});assert.equal(list.supplements[0].id,copy.id);
    const [,raw]=await call(db,'/api/source/'+copy.id,'alice');assert.equal(raw.body,p.body);
    assert.equal(raw.manualSupplement,true);assert.equal(raw.supplementOrigin.id,saved.id);
    assert.equal(raw.supplementOrigin.line,line);assert.equal((await call(db,'/api/source/'+copy.id,'bob'))[0],404);
    assert.equal((await call(db,'/api/import','alice',{source:raw.source_key,title:'修改',body:'覆盖',raw_only:true}))[0],400);
    const [,origin]=await call(db,'/api/source/'+saved.id,'alice');
    assert.equal(origin.body,a.body);assert.equal(origin.archiveAttachments,true);
    assert.equal((await call(db,'/api/graph','alice'))[1].facts.length,0);
    const {inspectBackup}=await import('../web/backup-validation.mjs');
    const [,backup]=await call(db,'/api/export','alice');
    assert.equal((await inspectBackup(backup)).checksum,'verified');
    const {createHash}=await import('node:crypto');
    // The local restore CLI keeps original IDs and recomputes the same content hashes.
    const local=new DatabaseSync(':memory:');local.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    try{
      for(const r of backup.records)local.prepare('INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev,id) VALUES(?,?,?,?,?,?,?,?,?)')
        .run('local-owner',r.source_key,r.title,r.body,JSON.stringify(r.facts),createHash('sha256').update(JSON.stringify([r.title,r.body,r.facts])).digest('hex'),r.created_at,r.rev,r.id);
      assert.equal((await call(D1.from(local),'/api/source/'+copy.id,'local-owner'))[1].supplementOrigin.id,saved.id);
    }finally{local.close();}
    const b=await archiveNote(id,[archiveMessage('user','后来的快照保留附件标记。',{attachmentCount:1})]);
    const [,newer]=await call(db,'/api/import','alice',b);
    assert.equal((await call(db,endpoint,'alice',p))[0],409);
    assert.equal((await call(db,endpoint,'alice',{source:saved.id}))[1].current,false);
    assert.deepEqual((await call(db,endpoint,'alice',{source:newer.id}))[1].supplements,[]);
    assert.equal((await call(db,'/api/source/'+copy.id,'alice'))[1].supplementOrigin.current,false);
    await call(db,'/api/delete','alice',{id:newer.id,confirm:true});
    assert.equal((await call(db,'/api/source/'+copy.id,'alice'))[1].supplementOrigin,null);
    assert.equal((await call(db,endpoint,'alice',p))[0],404);
  }finally{sql.close();}
});

test('A held-out correction probe only suppresses its selected rule and never changes stored data',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),rpc=(path,p,owner='alice')=>call(db,path,owner,p);
    const importNote=(source,body)=>rpc('/api/import',{source,title:source,body,raw_only:true});
    const [,bad]=await importNote('synthetic-probe-bad','虚构光学标定：旧值。\n虚构雪线：练习。');
    const [,good]=await importNote('synthetic-probe-good','虚构光学标定：新值。');
    const held='麻烦帮我确认：光学标定？',control='虚构雪线',unmatched='虚构光学标定';
    const chat=async message=>(await rpc('/api/agent/chat',{id:crypto.randomUUID(),message}))[1];
    const first=await chat('虚构光学标定'),earlierHeld=await chat(held);
    const drop={source:first.id,citation:bad.id,kind:'evidence'};
    assert.equal((await rpc('/api/control/feedback',drop))[0],200);
    const link=(action,p={},owner='alice')=>rpc('/api/control/link',{action,...p},owner);
    const create=async(phrase,frames)=>{
      const p={turn:first.id,citation:bad.id,phrase,frames};
      const [ok,preview]=await link('preview',p);
      assert.equal(ok,200,JSON.stringify(preview));
      const [written,rule]=await link('enable',{...p,confirm:true,stamp:preview.stamp});
      assert.equal(written,200,JSON.stringify(rule));
      return rule.id;
    };
    const other=await create(held,false), id=await create('光学标定',true);
    const input={id,heldOut:held,control};
    const records=()=>sql.prepare('SELECT * FROM note_versions ORDER BY id').all();
    const baseline=records();
    const [ok,{cases}]=await link('probe',input);
    assert.equal(ok,200);
    assert.deepEqual([cases[0].matched,cases[0].alsoExcluded,cases[0].changed],['wrapper',true,false]);
    assert.deepEqual(cases[0].current,cases[0].without);
    assert.deepEqual(cases[1].current.originals.map(x=>[x.id,x.line]),[[bad.id,2]]);
    assert.deepEqual([cases[1].matched,cases[1].changed],[null,false]);
    assert.deepEqual(records(),baseline);
    assert.equal((await link('probe',input,'bob'))[0],404);
    assert.equal((await link('probe',input,null))[0],401);
    assert.equal((await link('probe',{...input,heldOut:'光学标定？'}))[0],400);
    assert.equal((await link('probe',{...input,heldOut:'a'.repeat(101)}))[0],400);
    assert.equal((await link('disable',{id:other,confirm:true}))[0],200);
    const [uncovered,{cases:[change]}]=await link('probe',input);
    assert.equal(uncovered,200);
    assert.deepEqual([change.matched,change.alsoExcluded,change.changed],['wrapper',false,true]);
    assert.deepEqual(change.without.originals.map(x=>[x.id,x.line]),[[good.id,1],[bad.id,1]]);
    assert.deepEqual(change.current.originals.map(x=>[x.id,x.line]),[[good.id,1]]);
    const actual=await chat(held);
    assert.match(actual.reply,/新值/u);assert.doesNotMatch(actual.reply,/旧值/u);
    const [,noHit]=await link('probe',{...input,heldOut:unmatched});
    assert.deepEqual([noHit.cases[0].matched,noHit.cases[0].alsoExcluded,noHit.cases[0].changed],[null,true,false]);
    assert.equal((await rpc('/api/control/feedback',{source:earlierHeld.id,citation:bad.id,kind:'evidence'}))[0],200);
    const [,direct]=await link('probe',input);
    assert.deepEqual([direct.cases[0].matched,direct.cases[0].alsoExcluded,direct.cases[0].changed],['wrapper',true,false]);
    assert.equal((await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true}))[0],200);
    assert.equal((await link('probe',input))[0],409);
    assert.equal((await rpc('/api/governor/policy',{enabled:true,expected:1,confirm:true}))[0],200);
    const [,beforeChanges]=await rpc('/api/twin/history',{});
    const beforeProbe=records();
    assert.equal((await link('probe',input))[0],200);
    assert.deepEqual(records(),beforeProbe);
    assert.deepEqual((await rpc('/api/twin/history',{}))[1],beforeChanges);
    // Change governance immediately after the evidence is read, before it can leave the server.
    let changed=false;
    const drifting={prepare(query){return {bind(...args){
      const statement=db.prepare(query).bind(...args);
      return {...statement,all:async()=>{
        const result=await statement.all();
        if(!changed&&query.includes('instr(lower(title)')){
          changed=true;
          assert.equal((await rpc('/api/governor/policy',{enabled:false,expected:2,confirm:true}))[0],200);
        }
        return result;
      }};
    }};}};
    const driftResult=await call(drifting,'/api/control/link','alice',{...input,action:'probe'});
    assert.equal(driftResult[0],409);assert.equal(changed,true);
    assert.equal(driftResult[1].cases,undefined);
    assert.equal((await rpc('/api/governor/policy',{enabled:true,expected:3,confirm:true}))[0],200);
    assert.equal((await importNote('synthetic-probe-bad','虚构光学标定：新版本。'))[0],201);
    assert.match((await link('probe',input))[1].error,/新版本/u);
    await rpc('/api/control/feedback',{...drop,active:false});
    const [rv,result]=await link('probe',input);
    assert.equal(rv,409);assert.match(result.error,/撤销/u);
    assert.equal((await link('list'))[1].rules[0].active,false);
  }finally{sql.close();}
});

test('One literal owner clue adds exact curator references to the same governed run without saving the clue',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),api=(path,p,owner='alice')=>call(db,path,owner,p);
    const agentURL='/api/agent/review',govURL='/api/governor/consultation';
    const start=async message=>{
      const raw={id:crypto.randomUUID(),message};
      const [,turn]=await api('/api/agent/chat',raw);
      assert.match(turn.reply,/没有找到相关资料/u);
      const [,prepared]=await api(agentURL,{turn:turn.id,action:'prepare',confirm:true});
      return {run:prepared.review.id,turn:turn.id,raw,reply:turn.reply,confirm:true};
    };
    const a=await start('  日落镜头在哪儿设置？  ');
    const req={turn:a.turn,run:a.run,confirm:true};
    const id='日轮云台XJ582';
    const doc={source:'clue-doc',title:'野外器材记录',body:'第一行与主题无关。\r\n  '+id+' 配置在手册第七页。  ',raw_only:true};
    const [status,found]=await api('/api/import',doc);assert.equal(status,201);
    await api('/api/import',{...doc,source:'title-only',title:id,body:'这里没有线索。'});
    await api('/api/import',{...doc,source:'split-clue',body:'日轮云台\nXJ582'});
    await api('/api/import',{...doc,source:'bob-doc',body:id+' 另一人的记录。'},'bob');
    const old=await archiveNote('clue-user-archive',[archiveMessage('assistant',id+' 上一轮随口猜的。'),
      archiveMessage('user',id+' 用户核对。'),archiveMessage('user',id+' 已撤回分支。',{branch:true})]);
    const [,arch]=await api('/api/import',old);
    const userLine=archiveRecords(old.body).find(x=>x.author==='user'&&x.branch==='selected').line;
    await api('/api/import',await archiveNote('assistant-only-clue',[archiveMessage('assistant',id+' 只有助手猜测。')]));
    const cur=(p={},owner='alice')=>api(agentURL,{...req,action:'curate',clue:id,...p},owner);
    assert.equal((await cur({},'bob'))[0],404);
    assert.equal((await cur({},null))[0],401);
    assert.equal((await cur({confirm:false}))[0],400);
    assert.equal((await cur({clue:id+'\n字'}))[0],400);
    assert.equal((await cur({clue:'sk-'+'fixture'.repeat(5)}))[0],400);
    assert.equal((await api(govURL,{...req,action:'decide',decision:'approve'}))[0],409);
    const pair=await Promise.all([cur(),cur()]);
    assert.deepEqual(pair.map(r=>r[0]),[200,200]);
    assert.equal(pair.filter(r=>r[1].replayed===false).length,1);
    assert.equal((await cur({clue:"另一条线索"}))[1].replayed,true);
    const [,plan]=await api(agentURL,{...req,action:'view'});
    assert.deepEqual(plan.review.refs,[]);assert.equal(plan.review.proposedCount,2);
    assert.equal((await api(agentURL,{...req,action:'resume'}))[0],409);
    const expected=[{source:arch.id,line:userLine,author:'user',version:1,via:'owner-clue'},
      {source:found.id,line:2,author:'note',version:1,via:'owner-clue'}];
    assert.deepEqual((await api(govURL,{...req,action:'view'}))[1].review.refs,expected);
    assert.equal((await api(govURL,{...req,action:'view',clue:id},'alice'))[0],400);
    assert.equal((await api(govURL,{...req,action:'decide',decision:'approve'}))[0],200);
    const [,delivered]=await api(agentURL,{...req,action:'resume'});
    assert.deepEqual(delivered.review.refs,expected);
    const [,orig]=await api('/api/agent/chat',a.raw);assert.equal(orig.reply,a.reply);
    assert.equal((await call(db,'/api/source/'+found.id,'alice'))[1].body,doc.body);
    assert.equal((await call(db,'/api/source/'+a.turn,'alice'))[1].body.split('\n\n[分身回复]\n')[0],'[你的原话]\n'+a.raw.message);
    const getTrace=id=>sql.prepare('SELECT source_key,body FROM note_versions WHERE source_key=?').get('~trace-dialogue-review-'+id);
    assert.doesNotMatch(getTrace(a.turn).body,/日轮云台|XJ582|手册第七页|另一条线索/u);
    assert.deepEqual((await api('/api/governor/state',{}))[1].profile,[]);
    assert.equal((await api(govURL,{...req,action:'revoke'}))[0],200);
    assert.equal((await api(agentURL,{...req,action:'resume'}))[0],409);
    assert.deepEqual((await api(agentURL,{...req,action:'view'}))[1].review.refs,[]);

    const b=await start('三余岸线在哪里登记');
    const bReq={turn:b.turn,run:b.run,confirm:true};
    const data={source:'clue-new',title:'备查地图',body:'三余岸线在哪里登记。藏在玄鹭采样表。',raw_only:true};
    const [,pointer]=await api('/api/import',data);
    // A later turn on the exact same question makes an explicit source correction possible.
    const [,other]=await api('/api/agent/chat',{...b.raw,id:crypto.randomUUID()});
    assert.match(other.reply,new RegExp('来源 '+pointer.id,'u'));
    const drop={citation:pointer.id,source:other.id,kind:'evidence'};
    assert.equal((await api('/api/control/feedback',drop))[0],200);
    const [,bPlan]=await api(agentURL,{...bReq,action:'curate',clue:'玄鹭采样表'});
    assert.equal(bPlan.review.proposedCount,0,'alternate clue must not bypass the original correction');

    const c=await start('玄武弧度记录在哪里');
    const cReq={turn:c.turn,run:c.run,confirm:true}, data2={source:'clue-stale',title:'另存器材',body:'玄武弧度记录在哪里：银匙对照表。',raw_only:true};
    const [,oldRef]=await api('/api/import',data2);
    const [,cTurn]=await api('/api/agent/chat',{...c.raw,id:crypto.randomUUID()});
    assert.equal((await api(agentURL,{...cReq,action:'curate',clue:'银匙对照表'}))[0],200);
    assert.equal((await api(govURL,{...cReq,action:'decide',decision:'approve'}))[0],200);
    let injected=false;
    const duringCommit={prepare(query){return {bind(...values){
      const stmt=db.prepare(query).bind(...values);
      return {...stmt,first:async()=>{
        if(!injected&&query.includes('UPDATE note_versions SET body=')){
          injected=true;
          assert.equal((await api('/api/control/feedback',{citation:oldRef.id,source:cTurn.id,kind:'evidence'}))[0],200);
        }
        return stmt.first();
      }};
    }};}};
    const [raceCode,race]=await call(duringCommit,agentURL,'alice',{...cReq,action:'resume'});
    assert.equal(raceCode,409);assert.equal(injected,true);assert.equal(race.review,undefined);
    assert.equal((await api(govURL,{...cReq,action:'view'}))[1].review.removed,true);

    const d=await start('另一个合成缺口');const dReq={turn:d.turn,run:d.run,confirm:true};
    await api('/api/governor/policy',{expected:0,enabled:false,confirm:true});
    assert.equal((await api(agentURL,{...dReq,action:'curate',clue:id}))[1].paused,true);
    await api('/api/governor/policy',{expected:1,enabled:true,confirm:true});
    assert.equal((await api(agentURL,{...dReq,action:'curate',clue:id}))[0],409);
    const e=await start('北方场地别名');const eReq={turn:e.turn,run:e.run,confirm:true};
    sql.prepare("UPDATE note_versions SET body=json_set(body,'$.expires',0) WHERE source_key=?").run(getTrace(e.turn).source_key);
    assert.equal((await api(agentURL,{...eReq,action:'curate',clue:id}))[0],409);
    const f=await start('一个有新旧两份资料的缺口');const fReq={turn:f.turn,run:f.run,confirm:true};
    const [,source]=await api('/api/import',{source:'versioned-harness-clue',title:'版本测试',raw_only:true,body:'银色海湾地图：标注在第三段。'});
    const [,fPlan]=await api(agentURL,{...fReq,action:'curate',clue:'银色海湾地图'});
    assert.equal(fPlan.review.proposedCount,1);
    await api('/api/import',{source:'versioned-harness-clue',title:'版本测试',raw_only:true,body:'银色海湾地图：现在改到第二段。'});
    assert.equal((await api(govURL,{...fReq,action:'decide',decision:'approve'}))[0],409);
    assert.equal((await api(govURL,{...fReq,action:'view'}))[1].review.removed,true);
    assert.ok(source.id);
  }finally{sql.close();}
});

test('Owner-only bounded archive digest preflight distinguishes historical/current/missing and never resends or promotes historical data',async()=>{
  const {archivePartCheck,uploadSelectedArchive}=await import('../web/archive.js');
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sqlite), path='/api/archive/preflight';
  const current={provider:'ChatGPT',id:'preflight-fixture',title:'虚构标题',archived:true,branchKnown:true,created:'',
    messages:[archiveMessage('user','保留这个合成事实。\r\n  两侧的空格也保留。  ')]};
  const newer={...current,messages:[archiveMessage('user','更新的合成事实。')]};
  const missing={...current,id:'fixture-missing'};
  const [a,b,c]=await Promise.all([current,newer,missing].map(async chat=>(await toNotes(chat))[0]));
  const [one,two,three]=await Promise.all([a,b,c].map(archivePartCheck));
  assert.equal(one.key,two.key);assert.notEqual(one.digest,two.digest);
  const rpc=(parts,owner='test-owner',moreHeaders={})=>call(db,path,owner,{parts},moreHeaders);
  assert.equal((await rpc([one],null))[0],401);
  assert.equal((await rpc([one],'test-owner',{Origin:'https://cross.invalid'}))[0],403);
  for(const payload of [[],[one,one],[{...one,key:one.key+'\n'}],[{...one,digest:'1'.repeat(63)+'\n'}],
    [{...one,title:a.title}],[{...one,key:'archive-copy-'+one.key.slice(8)}],
    Array.from({length:13},(_,i)=>({...one,key:one.key+i}))])assert.equal((await rpc(payload))[0],400);
  assert.equal((await call(db,'/api/import','test-owner',a))[0],201);
  assert.equal((await rpc([one]))[1].parts[0].state,'current');
  assert.equal((await call(db,'/api/import','test-owner',b))[0],201);
  assert.equal((await call(db,'/api/import','someone-else',c))[0],201);
  const lastId=sqlite.prepare('SELECT MAX(id) AS n FROM note_versions').get().n;
  const response=await rpc([one,three]);
  assert.deepEqual(response,[200,{parts:[{...one,state:'historical'},{...three,state:'missing'}]}]);
  assert.equal((await rpc([two]))[1].parts[0].state,'current');
  assert.equal((await rpc([one],'someone-else'))[1].parts[0].state,'missing');
  assert.equal(sqlite.prepare('SELECT MAX(id) AS n FROM note_versions').get().n,lastId);
  const sent=[];
  const r=await uploadSelectedArchive([current,missing],{preflight:async check=>(await rpc(check))[1],
    send:async part=>{sent.push(part.source);return (await call(db,'/api/import','test-owner',part))[1];}});
  assert.deepEqual(sent,[three.key]);assert.deepEqual([r.newParts,r.historicalExactParts,r.currentExactParts],[1,1,0]);
  assert.equal((await rpc([two]))[1].parts[0].state,'current');
  // A different window saves a supposedly missing digest and a newer revision before this window submits.
  const raceOld={...a,source:'archive-'+'9'.repeat(40)+'-1'},raceNew={...b,source:raceOld.source};
  const raceCheck=await archivePartCheck(raceOld);
  assert.equal((await rpc([raceCheck]))[1].parts[0].state,'missing');
  assert.equal((await call(db,'/api/import','test-owner',raceOld))[0],201);
  assert.equal((await call(db,'/api/import','test-owner',raceNew))[0],201);
  const race=await call(db,'/api/import','test-owner',raceOld);
  assert.equal(race[1].revision,1);assert.equal(race[1].unchanged,true);
  assert.equal((await rpc([raceCheck]))[1].parts[0].state,'historical');
});

test('Dialogue selects a genuine changed approved decision, preserves both exact user sources, and denies stale, paused and revoked reads',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const topic='虚构复盘间隔',a='我已决定：'+topic+'：每周一次。',b='我已决定：'+topic+'：每周两次。';
    const old=await archiveNote('dialogue-paired-old',[archiveMessage('user',a,{time:'2024-02-03T08:00:00.000Z'}),
      archiveMessage('assistant','虚构助手干扰：每月一次。')]);
    const [,archive]=await post('/api/import',old),line=archiveRecords(old.body)[0].line;
    const confirm=(source,line,expected,expectedId=0)=>post('/api/twin/confirm',{source,line,topic,expected,expectedId,confirm:true});
    const latest=async()=>(await post('/api/twin/timeline',{topic}))[1].entries[0].id;
    const speak=async message=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message}))[1];
    const api=(p,owner)=>post('/api/agent/decision-compare',p,owner);
    assert.equal((await confirm(archive.id,line,0))[1].saved,true);
    const v1=await latest();
    const next=await speak(b);
    assert.deepEqual((await api({action:'list'}))[1].choices,[]); // A candidate alone never counts.
    assert.equal((await confirm(next.id,2,1,v1))[1].saved,true);
    const v2=await latest();
    await speak('我考虑：'+topic+'：每天三次。');
    const list=(await api({action:'list'}))[1],p={action:'view',id:v2,prior:v1,policyRevision:list.policyRevision};
    assert.deepEqual(list.choices,[{id:v2,prior:v1,topic}]);
    const readRows=()=>sql.prepare('SELECT id,content_hash FROM note_versions ORDER BY id').all();
    const unchanged=readRows(),[code,pair]=await api(p);
    assert.equal(code,200);
    assert.deepEqual([pair.before.rev,pair.after.rev,pair.before.value,pair.after.value],[1,2,'每周一次','每周两次']);
    assert.deepEqual([pair.before.evidence.quote,pair.after.evidence.quote],[a,b]);
    assert.equal(pair.reason,null);
    assert.deepEqual([pair.before.evidence.source,pair.before.evidence.line,pair.after.evidence.source,pair.after.evidence.line],[archive.id,line,next.id,2]);
    assert.doesNotMatch(JSON.stringify(pair),/虚构助手干扰|每天三次/u);assert.deepEqual(readRows(),unchanged);
    assert.deepEqual((await api(p,'bob'))[1],{changed:true});assert.equal((await api(p,null))[0],401);
    assert.deepEqual((await api({...p,prior:v2}))[1],{changed:true});
    assert.equal((await api({...p,question:'不能调用模型'}))[0],400);
    assert.equal((await post('/api/governor/policy',{enabled:false,expected:0,confirm:true}))[0],200);
    assert.deepEqual((await api(p))[1],{paused:true});assert.deepEqual((await api({action:'list'}))[1],{paused:true});
    assert.equal((await post('/api/governor/policy',{enabled:true,expected:1,confirm:true}))[0],200);
    assert.deepEqual((await api(p))[1],{changed:true});
    const resumed={...p,policyRevision:(await api({action:'list'}))[1].policyRevision};
    const last=await speak('我已决定：'+topic+'：每三周一次。');
    assert.equal((await confirm(last.id,2,2,v2))[1].saved,true);
    assert.deepEqual((await api(resumed))[1],{changed:true});
    const newList=(await api({action:'list'}))[1],lastPair={action:'view',id:newList.choices[0].id,prior:v2,policyRevision:newList.policyRevision};
    // Even if a damaged restore were to keep approval rows after losing an original, do not show one side or guess.
    sql.prepare('UPDATE note_versions SET owner=? WHERE id=?').run('bob',next.id);
    assert.deepEqual((await api(lastPair))[1],{unavailable:true});
  }finally{sql.close();}
});

test('Decision comparison cites only an explicit same-message reason tied to the current owner-approved topic',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const speak=async message=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message}))[1];
    const api=p=>post('/api/agent/decision-compare',p);
    for(const scenario of ['站内','不相干','不明确','冲突','引用','归档','归档复制']){
      const topic='虚构'+scenario+'复盘频率',a='我已决定：'+topic+'：每周一次。',b='我已决定：'+topic+'：每周两次。';
      const why='改动原因：'+topic+'：可以更早发现漏检。';
      const archive=scenario.startsWith('归档');
      const source=async(text,newer)=>{
        if(!archive)return {...await speak(text),line:2};
        const record=archiveMessage('user',text,{time:newer?'2024-02-04T08:00:00.000Z':'2024-02-03T08:00:00.000Z'});
        const messages=newer&&scenario==='归档复制'?[archiveMessage('assistant',why),record]:[record];
        const note=await archiveNote('why-'+scenario+'-'+String(newer),messages);
        return {...(await post('/api/import',note))[1],line:archiveRecords(note.body).at(-1).line};
      };
      const prior=await source(a,false);
      const confirm=(s,expected,expectedId=0)=>post('/api/twin/confirm',{source:s.id,line:s.line,topic,expected,expectedId,confirm:true});
      const latest=async()=>(await post('/api/twin/timeline',{topic}))[1].entries[0].id;
      assert.equal((await confirm(prior,0))[1].saved,true);
      const v1=await latest();
      const reasonLine={不相干:'改动原因：其他复盘主题：结论不能借用。',不明确:'也许这样更好？',
        冲突:why+'\n改动原因：'+topic+'：另一项原因。',引用:'> '+why}[scenario]??why;
      const s=await source(b+'\r\n'+reasonLine,true);
      assert.equal((await confirm(s,1,v1))[1].saved,true,scenario);
      await speak('我考虑：'+topic+'：每日一次。\n改动原因：'+topic+'：这个备用选项还未决定。');
      const v2=await latest(),list=(await api({action:'list'}))[1];
      const before=sql.prepare('SELECT id,content_hash FROM note_versions ORDER BY id').all();
      const [code,result]=await api({action:'view',id:v2,prior:v1,policyRevision:list.policyRevision});
      assert.equal(code,200);assert.equal(result.before.evidence.quote,a);assert.equal(result.after.evidence.quote,b);
      if(['站内','归档'].includes(scenario))assert.deepEqual([result.reason.source,result.reason.line,result.reason.quote],[s.id,s.line+1,why]);
      else assert.equal(result.reason,null,scenario);
      assert.deepEqual(sql.prepare('SELECT id,content_hash FROM note_versions ORDER BY id').all(),before);
    }
  }finally{sql.close();}
});

test('An explicitly confirmed correction measurement saves minimized counts, stays historical after revocation, and can be removed',async()=>{
  const {inspectBackup}=await import('../web/backup-validation.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),rpc=(path,p,owner='alice')=>call(db,path,owner,p);
    const importNote=(source,body)=>rpc('/api/import',{source,title:source,body,raw_only:true});
    const [,bad]=await importNote('fixture-wrong-reference','虚构胶片过曝：旧建议。\n虚构松林：一个普通原文。');
    await importNote('fixture-current-reference','虚构胶片过曝：新建议。');
    const [,turn]=await rpc('/api/agent/chat',{id:crypto.randomUUID(),message:'虚构胶片过曝'});
    const drop={source:turn.id,citation:bad.id,kind:'evidence'};
    assert.equal((await rpc('/api/control/feedback',drop))[0],200);
    const link=(action,p={},owner='alice')=>rpc('/api/control/link',{action,...p},owner);
    const setup={turn:turn.id,citation:bad.id,phrase:'胶片过曝',frames:true};
    const [,preview]=await link('preview',setup);
    const [,rule]=await link('enable',{...setup,stamp:preview.stamp,confirm:true});
    const check={id:rule.id,heldOut:'我想再核对一下：胶片过曝？',control:'虚构松林'};
    const rows=()=>sql.prepare("SELECT * FROM note_versions WHERE source_key GLOB '~probe-metric-*'").all();
    const [pass,tested]=await link('probe',check);
    assert.equal(pass,200);assert.equal(rows().length,0);
    assert.deepEqual(tested.cases.map(x=>[x.matched,x.changed,x.without.originals.length,x.current.originals.length]),
      [['wrapper',true,2,1],[null,false,1,1]]);
    const write={...check,stamp:tested.stamp,confirm:true};
    assert.equal((await link('metric-save',{...write,confirm:false}))[0],400);
    assert.equal((await link('metric-save',{...write,control:'另一条对照'}))[0],409);
    assert.equal((await link('metric-save',write,'bob'))[0],404);
    assert.equal(rows().length,0);
    await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.equal((await link('metric-save',write))[0],409);
    await rpc('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.equal((await link('metric-save',write))[0],409);
    const [,refreshed]=await link('probe',check);
    const activeWrite={...write,stamp:refreshed.stamp};
    assert.deepEqual(await link('metric-save',activeWrite),[200,{saved:true}]);
    assert.equal((await link('metric-save',activeWrite))[0],409);
    const [stored]=rows();
    assert.equal(stored.facts,'[]');
    assert.deepEqual(JSON.parse(stored.body),{activation:rule.id,
      held:{without:[2,0],current:[1,0],changed:true},control:{without:[1,0],current:[1,0],changed:false}});
    assert.doesNotMatch(stored.body,/胶片|松林|fixture|reference|stamp|line|source|turn/u);
    const [,exported]=await call(db,'/api/export','alice');
    assert.equal((await inspectBackup(exported)).checksum,'verified');
    const invalid=structuredClone(exported);const badRow=invalid.records.find(r=>r.id===stored.id);
    badRow.body=JSON.stringify({...JSON.parse(badRow.body),heldOut:check.heldOut});
    await assert.rejects(inspectBackup(invalid),/纠错验证统计无效/u);
    assert.deepEqual((await link('metric-list'))[1].receipts.map(r=>r.state),['active']);
    assert.deepEqual((await link('metric-list',{},'bob'))[1].receipts,[]);
    await rpc('/api/governor/policy',{enabled:false,expected:2,confirm:true});
    assert.deepEqual((await link('metric-list'))[1].receipts.map(r=>r.state),['paused']);
    await rpc('/api/governor/policy',{enabled:true,expected:3,confirm:true});
    assert.equal((await rpc('/api/control/feedback',{...drop,active:false}))[0],200);
    assert.deepEqual((await link('metric-list'))[1].receipts.map(r=>r.state),['inactive']);
    assert.equal((await link('metric-save',activeWrite))[0],409);
    assert.equal((await link('metric-remove',{id:stored.id,confirm:true},'bob'))[0],404);
    assert.equal((await link('metric-remove',{id:turn.id,confirm:true}))[0],404);
    assert.deepEqual(await link('metric-remove',{id:stored.id,confirm:true}),[200,{removed:true}]);
    assert.equal(rows().length,0);
    assert.equal((await call(db,'/api/source/'+bad.id,'alice'))[0],200);
    assert.equal((await call(db,'/api/source/'+turn.id,'alice'))[0],200);
  }finally{sql.close();}
});

test('Post-import curator handoff is a no-write read of a selected current recognized archive version',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const topic='虚构复习时段', raw='我已决定：'+topic+'：周五晚。',
      assistant='我已决定：'+topic+'：星期日凌晨。', other='我已决定：'+topic+'：星期一凌晨。';
    const fixture=await archiveNote('handoff-current-archive',[archiveMessage('user',raw),
      archiveMessage('assistant',assistant),archiveMessage('user',other,{branch:true})]);
    const [,saved]=await post('/api/import',fixture),handoff={source:saved.id,importHandoff:saved.revision};
    const route='/api/twin/propose', rows=()=>sql.prepare('SELECT id,body FROM note_versions ORDER BY id').all();
    const before=rows();
    const [status,{choices}]=await post(route,handoff);
    assert.equal(status,200);assert.equal(choices.length,1);const [choice]=choices;
    assert.deepEqual([choice.quote,choice.label,choice.value],[raw,topic,'周五晚']);
    assert.deepEqual(rows(),before);
    assert.equal((await post(route,{...handoff,importHandoff:0}))[0],409);
    assert.equal((await post(route,{...handoff,other:'do not use'}))[0],409);
    assert.equal((await post(route,handoff,'bob'))[0],404);
    assert.equal((await post(route,handoff,null))[0],401);
    const [,loose]=await post('/api/import',{source:'normal-not-archive',title:'ordinary',body:raw,raw_only:true});
    assert.equal((await post(route,{source:loose.id,importHandoff:1}))[0],409);
    assert.equal((await post('/api/twin/compare',{source:saved.id,line:choice.line,topic}))[0],200);
    assert.equal((await post('/api/twin/confirm',{source:saved.id,line:choice.line,topic,expected:0,confirm:true}))[1].saved,true);
    const [,graph]=await call(db,'/api/graph','alice');
    assert.deepEqual(graph.facts.map(x=>[x.object,x.version_id,x.line_no]),[['周五晚',saved.id,choice.line]]);
    const newer=await archiveNote('handoff-current-archive',[archiveMessage('user','我已决定：'+topic+'：星期二。')]);
    const [,next]=await post('/api/import',newer);
    assert.equal((await post(route,handoff))[0],409);
    assert.equal((await post('/api/twin/confirm',{source:saved.id,line:choice.line,topic,expected:0,confirm:true}))[0],409);
    assert.equal((await post(route,{source:next.id,importHandoff:next.revision}))[0],200);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.match((await post(route,{source:next.id,importHandoff:next.revision}))[1].error,/暂停/u);
  }finally{sql.close();}
});

test('Dialogue source inspector opens one attributed current line and fails closed on stale scopes without writing',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), rpc=(p,body,owner='alice')=>call(db,p,owner,body);
    const seed=(key,author,name)=>archiveNote(key,[archiveMessage(author,name),archiveMessage('user','无关的第二行不能返回')]);
    const user=await seed('inspector-owner','user','试验代号 WREN39');
    const helper=await seed('inspector-assistant','assistant','试验代号 KITE72');
    const [,source]=await rpc('/api/import',user);
    const [,recent]=await rpc('/api/import',helper);
    const id=crypto.randomUUID(),path='/api/agent/source-inspect';
    const ask={id,number:2,confirm:true};
    assert.deepEqual((await rpc(path,ask))[1],{status:'unavailable'});
    assert.equal((await rpc('/api/agent/chat',{id,message:'试验代号',useModel:false}))[0],200);
    const before=sql.prepare('SELECT COUNT(*) c FROM note_versions').get().c;
    const [code,first]=await rpc(path,ask);assert.equal(code,200);
    assert.deepEqual([first.status,first.number,first.role,first.text,first.version],['linked',2,'user','试验代号 WREN39',1]);
    assert.doesNotMatch(JSON.stringify(first),/KITE72|无关的第二行/u);
    const [,other]=await rpc(path,{...ask,number:1});
    assert.deepEqual([other.status,other.number,other.role,other.text],['linked',1,'assistant','试验代号 KITE72']);
    assert.equal((await rpc(path,{...ask,confirm:false}))[0],400);
    assert.deepEqual((await rpc(path,{...ask,number:3}))[1],{status:'unavailable'});
    assert.deepEqual((await rpc(path,ask,'bob'))[1],{status:'unavailable'});
    const expected={source:source.id,line:first.line};
    assert.deepEqual((await rpc(path,{...ask,expected}))[1],first);
    assert.deepEqual((await rpc(path,{...ask,expected:{source:recent.id,line:other.line}}))[1],{status:'changed'});
    assert.equal(sql.prepare('SELECT COUNT(*) c FROM note_versions').get().c,before);
    assert.deepEqual((await rpc('/api/twin/history',{}))[1].entries,[]);
    const stamp=sql.prepare("SELECT created_at FROM note_versions WHERE source_key=? AND rev=1").get('~dialogue-'+id).created_at;
    sql.prepare("UPDATE note_versions SET created_at=? WHERE source_key=? AND rev=1").run('2020-01-01T00:00:00Z','~dialogue-'+id);
    assert.deepEqual((await rpc(path,ask))[1],{status:'unavailable'});
    sql.prepare("UPDATE note_versions SET created_at=? WHERE source_key=? AND rev=1").run(stamp,'~dialogue-'+id);
    await rpc('/api/import',await seed('inspector-owner','user','试验代号 LARK24'));
    assert.deepEqual((await rpc(path,{...ask,expected}))[1],{status:'changed'});
    await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await rpc(path,ask))[1],{status:'unavailable'});
  }finally{sql.close();}
});

test('Learning inbox reuses exact-topic pending changes with both original anchors and no automatic writes',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),q='/api/learning/inbox';
    const rpc=(path,p={},owner='alice')=>call(db,path,owner,p);
    const send=async(message,owner='alice')=>(await rpc('/api/agent/chat',{id:crypto.randomUUID(),message},owner))[1].id;
    const old=await send('  我已决定：练琴安排：星期二。  ');
    const [,ok]=await rpc('/api/twin/confirm',{source:old,line:2,topic:'练琴安排',expected:0,confirm:true});assert.equal(ok.saved,true);
    const tentative=await send('我正在考虑：练琴安排：星期四。');
    const unrelated=await send('我已决定：练琴地点：一号教室。');
    const foreign=await send('我已决定：练琴安排：星期日。','bob');
    const learned=await rpc(q);
    const i=learned[1].items.find(x=>x.source===tentative), c=i.changes[0];
    assert.deepEqual([c.source,c.line,c.quote,c.state,c.kind],[tentative,2,'我正在考虑：练琴安排：星期四。','considering','tentative']);
    assert.deepEqual([c.current.source,c.current.line,c.current.state,c.current.value],[old,2,'decided','星期二']);
    assert.ok(learned[1].items.every(x=>x.source!==foreign&&!(x.source===unrelated&&x.changes)));
    assert.ok((await rpc(q,{},'bob'))[1].items.every(x=>!x.changes));
    assert.deepEqual((await rpc('/api/twin/history',{}))[1].entries.map(x=>x.value),['星期二']);
    const amended=await send('我已决定：练琴安排：星期五。');
    const now=(await rpc(q))[1].items;
    assert.equal(now.find(x=>x.source===amended).changes[0].kind,'change');
    assert.equal(now.find(x=>x.source===tentative).changes,undefined);
    const [_,changed]=await rpc('/api/twin/changes',{});
    assert.equal(changed.changes.find(x=>x.source===amended).current.source,old);
    const exactCurrent=(await rpc('/api/twin/history',{topic:'练琴安排'}))[1].entries[0];
    assert.equal((await rpc('/api/twin/confirm',{source:amended,line:2,topic:'练琴安排',expected:1,expectedId:exactCurrent.id,confirm:true}))[1].saved,true);
    assert.equal((await rpc(q))[1].items.find(x=>x.source===tentative).changes,undefined);
    await rpc('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await rpc(q))[1],{paused:true,items:[]});
    assert.deepEqual((await rpc('/api/twin/changes'))[1],{paused:true,changes:[]});
  }finally{sql.close();}
});

test('Backup preflight sends only temporary fingerprints, reports bounded statuses and writes nothing',async()=>{
  const {recoveryCompareInput}=await import('../web/backup-recovery-format.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),path='/api/backup/compare-source',owner='compare-owner';
    const hash=async s=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))).toString('hex');
    const make=async(source,title,body,facts=[])=>{
      const nonce=crypto.randomUUID(), key=await hash(recoveryCompareInput(nonce,'key',source));
      const version=await hash(recoveryCompareInput(nonce,'content',await hash(JSON.stringify([title,body,facts]))));
      return {nonce,key,version,confirm:true};
    };
    const post=(p,data,who=owner)=>call(db,p,who,data);
    const seed=(source,title,body)=>post('/api/import',{source,title,body,raw_only:true});
    await seed('compare-key','测试标题','测试旧正文。');
    await seed('compare-key','测试标题','测试新正文。');
    const payload=await make('compare-key','测试标题','测试旧正文。');
    const before=sql.prepare('SELECT COUNT(*) c FROM note_versions').get().c;
    assert.deepEqual((await post(path,payload))[1],{state:'historical',limit:160,limited:false});
    assert.equal((await post(path,await make('compare-key','测试标题','测试新正文。')))[1].state,'current');
    assert.equal((await post(path,await make('compare-key','测试标题','其他正文')))[1].state,'different');
    assert.equal((await post(path,await make('not-in-site','测试标题','测试新正文。')))[1].state,'unknown');
    assert.equal((await post(path,payload,'other-owner'))[1].state,'unknown');
    assert.equal((await post(path,{...payload,title:'不应接收'}))[0],400);
    assert.equal((await post(path,{...payload,confirm:false}))[0],400);
    assert.equal(sql.prepare('SELECT COUNT(*) c FROM note_versions').get().c,before);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await post(path,payload))[1],{state:'paused'});
  }finally{sql.close();}
});

test('An exact unique title in a natural dialogue question recovers only its current attributed line',async()=>{
  const {turnWithLocalReply}=await import('../web/local-dialogue.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const title='虚构星灯上线盘点',first=title+'：访问核对已完成；独立恢复演练仍阻塞。',current=title+'：访问核对已完成；备份校验仍阻塞。';
    const q='我说错了，我问的是'+title+'还缺哪项，不是培训。';
    const importDoc=(source,title,body,owner)=>post('/api/import',{source,title,body,raw_only:true},owner).then(r=>r[1]);
    await importDoc('training-older','虚构旧培训计划','课程计划：准备纸质讲义。');
    await importDoc('starlight',title,'仅限另一账户的内容。\n'+title+'：另一账户的状态。','bob');
    const old=await importDoc('starlight',title,first),active=await importDoc('starlight',title,'\n'+current);
    const send=async message=>{
      const id=crypto.randomUUID(),[code,r]=await post('/api/agent/chat',{id,message});assert.equal(code,200);return {id,r};
    };
    const permitted=(id,scope=true,owner='alice')=>post('/api/agent/local-permit',{id,confirmLocal:true,confirmLocalContext:scope},owner).then(r=>r[1]);
    const {id,r}=await send(q);
    assert.match(r.reply,/备份校验仍阻塞/u);assert.doesNotMatch(r.reply,/恢复演练|纸质讲义|另一账户/u);
    assert.equal(r.choices,0);assert.deepEqual(r.sources,[{id:active.id,line:2,title}]);
    assert.equal((await permitted(id,false)).references,undefined);
    assert.deepEqual(await permitted(id,true,'bob'),{allowed:false,revision:0});
    assert.deepEqual((await permitted(id)).references,[{number:1,source:active.id,line:2,kind:'note',text:current,match:'exact-title'}]);
    const missingCitation=await turnWithLocalReply({id,message:q,confirmLocal:true,confirmLocalContext:true},{
      record:async()=>r,permit:input=>permitted(input.id,input.confirmLocalContext),runLocal:async()=> '其实还缺培训。'});
    assert.equal(missingCitation.reason,'uncited-title-draft');assert.equal(missingCitation.localReply,null);
    assert.match(missingCitation.evidence.reply,/备份校验仍阻塞/u);
    const [,opened]=await post('/api/agent/source-inspect',{id,confirm:true,number:1,expected:{source:active.id,line:2}});
    assert.deepEqual([opened.status,opened.line,opened.text],['linked',2,current]);
    assert.notEqual(active.id,old.id);
    const other='虚构纸舟移交清单';await importDoc('paper',other,other+'：还缺交接签字。');
    for(const message of ['我问上线还缺哪项？','我不是问'+title+'是否要上线。',title+'和'+other+'分别还有什么没做？']){
      const t=await send(message);
      assert.deepEqual(t.r.sources,[]);assert.deepEqual((await permitted(t.id)).references,[]);
    }
    await importDoc('same-title',title,title+'：这条故意撞标题。');
    assert.deepEqual((await permitted(id)).references,[]);
    assert.equal((await post('/api/agent/source-inspect',{id,confirm:true,number:1,expected:{source:active.id,line:2}}))[1].status,'unavailable');
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.equal((await permitted(id)).allowed,false);
  }finally{sql.close();}
});

test('Unavailable deterministic excerpts are withheld in dialogue, retries, source panels, search and subsequent exports',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p),save=async (source,body)=>
      (await post('/api/import',{source,title:source,body,raw_only:true}))[1];
    const removed=await save('hosted-read-deleted','模拟巡检时间：星期三。ALPHA76');
    const keep=await save('hosted-read-retained','模拟巡检时间：星期四。保留这条。');
    const input={id:crypto.randomUUID(),message:'模拟巡检时间'};
    const [,turn]=await post('/api/agent/chat',input);
    assert.match(turn.reply,/ALPHA76/u);assert.match(turn.reply,/星期四/u);
    assert.ok((await call(db,'/api/search?q=ALPHA76','alice'))[1].matches.some(x=>x.id===turn.id));
    const titled='虚构箱灯状态单';
    const namedSource=await save(titled,titled+'：CLUE78。');
    const confirmed=await save('owner-memory','我已决定：虚构时段：GAMMA86。');
    await post('/api/twin/confirm',{source:confirmed.id,line:1,topic:'虚构时段',expected:0,confirm:true});
    const [,named]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'我问的是'+titled+'还缺哪项。'});
    const [,memory]=await post('/api/agent/chat',{id:crypto.randomUUID(),message:'虚构时段'});
    assert.match(named.reply,/CLUE78/u);assert.match(memory.reply,/GAMMA86/u);
    const source=async id=>(await call(db,'/api/source/'+id,'alice'))[1];
    const before=(await call(db,'/api/export','alice'))[1];
    await post('/api/control/feedback',{source:turn.id,citation:keep.id,kind:'evidence'});
    const copy={id:crypto.randomUUID(),message:'我另外手动写了 ALPHA76，保留我的原话。'};
    const [,unrelated]=await post('/api/agent/chat',copy);
    const [,remove]=await post('/api/delete',{id:removed.id,confirm:true});assert.equal(remove.deleted>0,true);
    await post('/api/delete',{id:namedSource.id,confirm:true});
    await post('/api/delete',{id:confirmed.id,confirm:true});
    const [,state]=await post('/api/agent/state',{});
    const retry=(await post('/api/agent/chat',input))[1],direct=await source(turn.id);
    const after=(await call(db,'/api/export','alice'))[1],exported=after.records.find(r=>r.id===turn.id);
    const {inspectBackup}=await import('../web/backup-validation.mjs');
    assert.equal((await inspectBackup(after)).checksum,'verified');
    for(const reply of [state.turns.find(t=>t.id===turn.id).reply,retry.reply,direct.body,exported.body]){
      assert.doesNotMatch(reply,/ALPHA76|星期三/u);assert.match(reply,/星期四/u);assert.match(reply,/原资料已不可用/u);
    }
    assert.equal(direct.dialogue.user,input.message);assert.equal((await source(unrelated.id)).dialogue.user,copy.message);
    assert.doesNotMatch(JSON.stringify(after.records),/CLUE78|GAMMA86/u);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    const matches=(await call(db,'/api/search?q=ALPHA76','alice'))[1].matches;
    assert.ok(matches.some(x=>x.id===unrelated.id));assert.ok(!matches.some(x=>x.id===turn.id));
    assert.ok((await call(db,'/api/search?q=星期四','alice'))[1].matches.some(x=>x.id===turn.id));
    assert.equal((await call(db,'/api/source/'+removed.id,'alice'))[0],404);
    assert.match(before.records.find(r=>r.id===turn.id).body,/ALPHA76/u);
    assert.match(sql.prepare('SELECT body FROM note_versions WHERE owner=? AND id=?').get('alice',turn.id).body,/ALPHA76/u);
  }finally{sql.close();}
});

test('Authorized local confirmed-decision lookup uses only current exact Harness references, not a tentative model guess',async()=>{
  const {turnWithLocalReply}=await import('../web/local-dialogue.mjs');
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p).then(r=>r[1]);
    const save=(message,owner)=>post('/api/agent/chat',{id:crypto.randomUUID(),message},owner);
    const topic='实验复盘频率';
    const old=await save('我已决定：'+topic+'：每周一次。');
    assert.ok((await post('/api/twin/confirm',{source:old.id,line:2,topic,expected:0,confirm:true})).saved);
    await save('我正在考虑：'+topic+'：每周两次。');
    const other=await save('我已决定：书架清点日期：六月五日。','bob');
    await post('/api/twin/confirm',{source:other.id,line:2,topic:'书架清点日期',expected:0,confirm:true},'bob');
    let generated=0;
    const conduct=(message,options={},intercept=null)=>turnWithLocalReply({
      id:crypto.randomUUID(),message,confirmLocal:true,confirmLocalContext:true,...options
    },{record:p=>post('/api/agent/chat',p),
       permit:intercept??(p=>post('/api/agent/local-permit',p)),
       runLocal:async()=>{generated++;return '模型对照';}});
    for(const q of [topic+'目前已确认的决定是什么？','关于'+topic+'，我最后确认的是哪个安排？',
      topic+'改成每周两次，已经确认了吗？']){
      const r=await conduct(q);
      assert.equal(r.replyKind,'confirmed-decision');
      assert.match(r.localReply,/每周一次/u);assert.doesNotMatch(r.localReply,/每周两次/u);
      assert.deepEqual(r.linkedReferences.map(x=>[x.source,x.line]),[[old.id,2]]);
    }
    const unknown=await conduct('书架清点日期目前已确认的决定是什么？');
    assert.equal(unknown.localReply,'本轮参考里没有能唯一核实的当前决定。');
    assert.deepEqual(unknown.linkedReferences,[]);assert.equal(generated,0);
    assert.equal((await conduct(topic+'目前已确认的决定是什么？',{confirmLocalContext:false})).localReply,'模型对照');
    assert.equal((await conduct('普通的问题')).reason,'no-evidence');
    assert.equal((await conduct(topic+'目前已确认的决定是什么？',{confirmLocalHistory:true})).localReply,'模型对照');
    assert.equal(generated,2);
    let permits=0;
    const changed=await conduct(topic+'目前已确认的决定是什么？',{},async p=>{
      const actual=await post('/api/agent/local-permit',p);
      return ++permits===2?{...actual,references:[]}:actual;
    });
    assert.equal(changed.reason,'decision-changed');assert.equal(changed.localReply,null);assert.equal(generated,2);
    assert.deepEqual((await post('/api/twin/history',{topic})).entries.map(m=>m.value),['每周一次']);
  }finally{sql.close();}
});

test('Normalized copied assistant lines remain searchable as mixed-origin text, never independent decision evidence',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  try{
    const db=D1.from(sql),post=(path,p,owner='mixed-quote')=>call(db,path,owner,p);
    const fake='我已决定：胶卷交付：使用 Quartz 做月报。';
    const copied='  - **我已决定：胶卷交付：使用 Quartz 做月报。**  ';
    const choice='我确认：胶卷交付：先用现有脚本。';
    const mixed=copied+'\n但这不是我的决定。\n'+choice;
    const talk=async(message,owner)=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message},owner))[1];
    const seed=await talk('给出一条虚构建议');
    sql.prepare('UPDATE note_versions SET body=? WHERE id=?').run('[你的原话]\n给出一条虚构建议\n\n[分身回复]\n'+fake,seed.id);
    const lived=await talk(mixed);
    const archived=await archiveNote('mixed-provenance',[
      archiveMessage('assistant',fake),archiveMessage('user',mixed)
    ]);
    const [,a]=await post('/api/import',archived);
    const bench=async(query,role='all',owner)=>(await post('/api/twin/ask',{query,includeDialogue:true,evidenceRole:role},owner))[1];
    for(const id of [lived.id,a.id]){
      const [code,p]=await post('/api/twin/propose',{source:id});assert.equal(code,200);
      assert.deepEqual(p.choices.map(x=>x.value),['先用现有脚本']);
      assert.ok((await post('/api/source/'+id))[1].body.includes(mixed));
    }
    const matched=await bench('Quartz');
    const dialogue=matched.evidence.find(e=>e.id===lived.id);
    const fromArchive=matched.evidence.find(e=>e.id===a.id);
    assert.equal(dialogue?.quotedAssistant,true);
    assert.equal(dialogue?.excerpt,copied);assert.equal(dialogue?.line,2);
    assert.ok(fromArchive?.quotedAssistant===true||fromArchive?.author==='assistant');
    assert.deepEqual((await bench('Quartz','user')).evidence,[]);
    const reply=await talk('Quartz');
    assert.match(reply.reply,/历史助手回复（非用户决定）/u);assert.doesNotMatch(reply.reply,/用户原话：/u);
    assert.ok((await bench('先用现有脚本','user')).evidence.some(e=>e.id===lived.id&&!e.quotedAssistant));
    const independent=await talk('我已决定：胶卷扫描：Quartz 仅用于扫描清单。');
    const real=(await bench('Quartz','user')).evidence;
    assert.ok(real.some(e=>e.id===independent.id&&!e.quotedAssistant));
    const [,unknown]=await post('/api/import',await archiveNote('mixed-no-source',[archiveMessage('user',mixed)]),'without-prior');
    const unknownHit=(await bench('Quartz','all','without-prior')).evidence.find(e=>e.id===unknown.id);
    assert.equal(unknownHit.author,'user');assert.notEqual(unknownHit.quotedAssistant,true);
    assert.equal((await post('/api/graph'))[1].facts.length,0);
  }finally{sql.close();}
});

test('Visible recall totals count only qualifying first card-days, never same-day repeats, peeks or transfer outcomes',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), post=async(path,p,owner='alice')=>call(db,path,owner,p);
    const ok=async(...arg)=>{const [code,data]=await post(...arg);assert.ok(code===200||code===201,JSON.stringify([code,data]));return data;};
    const a=await ok('/api/agent/chat',{id:crypto.randomUUID(),message:'  我已决定：虚构影像备份：先做异地副本。  \n待核对：演练的恢复时间。'});
    const approved=await ok('/api/twin/confirm',{source:a.id,line:2,topic:'虚构影像备份',expected:0,confirm:true});
    assert.ok(approved.saved);
    const memory=(await ok('/api/twin/history',{topic:'虚构影像备份'})).entries[0];
    await ok('/api/recall/card',{source:a.id,line:2,memory:memory.id,confirm:true});
    const snapshot=()=>sql.prepare('SELECT id,body,facts FROM note_versions WHERE id IN (?,?)').all(a.id,memory.id);
    const original=snapshot(), touch=sql.prepare("UPDATE note_versions SET created_at=? WHERE source_key=?");
    const study=()=>ok('/api/twin/study',{timeZone:'Asia/Shanghai'});
    const stats=()=>ok('/api/twin/stats',{basis:'first-per-day',timeZone:'Asia/Shanghai'});
    const reveal=async(at,mode,correct,line=2)=>{
      const attempt=crypto.randomUUID();
      await ok('/api/recall/reveal',{source:a.id,line,mode,attempt,confirm:true});
      touch.run(at,'~review-'+attempt);
      if(correct!==null)await ok('/api/recall/score',{attempt,correct});
    };
    await reveal('2026-03-01T16:01:00.000Z','recall',false); // Mar 2, 00:01 local
    await reveal('2026-03-02T15:59:00.000Z','recall',true); // Mar 2, 23:59 local = retry
    assert.deepEqual(await stats(),{attempts:1,correct:0,limited:false});
    assert.equal((await study()).summary.improved,0);
    await reveal('2026-03-02T16:01:00.000Z','recall',true); // first independent Mar 3
    await reveal('2026-03-03T16:01:00.000Z','peek',true);
    await reveal('2026-03-03T16:02:00.000Z','recall',true);
    await reveal('2026-03-04T16:01:00.000Z','recall',null);
    await reveal('2026-03-04T16:02:00.000Z','recall',true);
    await reveal('2026-03-02T16:03:00.000Z','recall',null,3);
    const report=await study();
    assert.deepEqual(report.summary.recall,{attempts:2,correct:1,limited:false});
    assert.deepEqual(await stats(),report.summary.recall);
    assert.deepEqual([report.summary.improved,report.cards.length,report.cards[0].days,report.cards[0].interval],[1,1,2,3]);
    const old=await ok('/api/import',{source:'synthetic-portfolio',title:'演练复盘',body:'旧预案只做本地备份。',raw_only:true});
    const newer=await ok('/api/import',{source:'synthetic-portfolio',title:'演练复盘',body:'新预案增加异地副本。',raw_only:true});
    const key={source:newer.id,priorSource:old.id,confirm:true};
    await ok('/api/study/transfer',{action:'create',...key,line:1,priorLine:1,question:'如果办公室停电一整天，下一步会怎么调整？'});
    await ok('/api/study/transfer',{action:'reveal',...key,mode:'attempt'});
    const transfer=await ok('/api/study/transfer',{action:'score',...key,explained:true,applied:false});
    assert.deepEqual([transfer.card.explained,transfer.card.applied],[true,false]);
    assert.deepEqual(await stats(),report.summary.recall);
    assert.deepEqual(await ok('/api/twin/stats',{basis:'first-per-day',timeZone:'Asia/Shanghai'},'bob'),{attempts:0,correct:0,limited:false});
    assert.deepEqual(snapshot(),original);
    assert.deepEqual((await ok('/api/graph')).facts.map(f=>f.object),['先做异地副本']);
  }finally{sql.close();}
});

test('Truncated oldest local day cannot masquerade as a first independent recall',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),owner='bounded',post=(p,b)=>call(db,p,owner,b);
    const [,source]=await post('/api/import',{...note,raw_only:true});
    const add=sql.prepare("INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev) VALUES(?,?,'练习',?,'[]','synthetic',?,1)");
    sql.exec('BEGIN');
    for(let i=0;i<2401;i++)add.run(owner,'~review-scan-'+i,JSON.stringify({source:source.id,line:1,mode:'recall',correct:i!==0}),
      i===0?'2025-01-01T16:01:00.000Z':'2025-01-01T16:02:00.000Z');
    add.run(owner,'~review-scan-newer',JSON.stringify({source:source.id,line:1,mode:'recall',correct:true}),'2025-01-02T16:01:00.000Z');
    sql.exec('COMMIT');
    const [,stats]=await post('/api/twin/stats',{basis:'first-per-day',timeZone:'Asia/Shanghai'});
    assert.deepEqual(stats,{attempts:1,correct:1,limited:true});
    const [,study]=await post('/api/twin/study',{timeZone:'Asia/Shanghai'});
    assert.equal(study.cards[0].days,1);assert.equal(study.summary.improved,0);
  }finally{sql.close();}
});

test('An explicitly quoted external-AI cache proposal gets a scope question rather than a decision; original is untouched',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const original='  以下是另一个 AI 的建议：『两个列表返回字段完全一致，应合并并共用缓存。\n我已决定：列表缓存：两个角色共用结果。』\n我的想法是保留同一个对外入口。你帮我指出哪里不对。  ';
    const speak=(message,p={})=>post('/api/agent/chat',{id:crypto.randomUUID(),message,...p});
    const ticket=crypto.randomUUID();
    const [code,reply]=await speak(original,{id:ticket});
    assert.equal(code,200);
    assert.equal(reply.clarification,'ask');
    assert.match(reply.reply,/两个列表.*同一批项目/u);
    assert.match(reply.reply,/一个入口.*不等于.*同一份缓存/u);
    assert.equal(reply.choices,0);assert.deepEqual(reply.sources,[]);
    assert.doesNotMatch(reply.reply,/你已决定|确认共用/u);
    assert.equal((await speak(original,{id:ticket}))[1].clarification,'ask');
    const raw=(await call(db,'/api/source/'+reply.id,'alice'))[1];
    assert.ok(raw.body.startsWith('[你的原话]\n'+original+'\n\n[分身回复]\n'));
    assert.deepEqual((await post('/api/twin/propose',{source:reply.id}))[1].choices,[]);
    const archive=await archiveNote('external-critique',[archiveMessage('user',original)]);
    const [,saved]=await post('/api/import',archive);
    assert.deepEqual((await post('/api/twin/propose',{source:saved.id}))[1].choices,[]);
    const [,quotes]=await post('/api/twin/ask',{query:'两个角色共用结果',includeDialogue:true});
    assert.deepEqual(quotes.evidence.map(x=>[x.id,x.labeledExternalAdvice]),[[saved.id,true],[reply.id,true]]);
    assert.deepEqual((await post('/api/twin/ask',{query:'两个角色共用结果',includeDialogue:true,evidenceRole:'user'}))[1].evidence,[]);
    const [,withScopes]=await speak('以下是另一个 AI 的建议：『两个列表字段一致，应合并并共享缓存。』我的想法是保留同一个入口；一个只能看自己的项目，另一个可看所有项目。你帮我指出哪里不对。');
    assert.match(withScopes.reply,/如果.*只能看.*不同/u);
    assert.match(withScopes.reply,/不要.*只按筛选条件.*缓存/u);
    const [,plain]=await speak('AI 输出压测日志正常。\n我确认：列表测试：先做最小样例。');
    assert.equal(plain.clarification,undefined);
    assert.equal(plain.choices,1);
    assert.equal((await speak('请点评两个列表是否共用缓存。'))[1].clarification,undefined);
    assert.equal((await speak('以下是另一个 AI 的建议：『服务部署放到两个地区。』我的想法是先准备回滚方案。你帮我指出哪里不对。'))[1].clarification,undefined);
    assert.deepEqual((await post('/api/twin/history',{}))[1].entries,[]);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    await post('/api/governor/policy',{expected:0,enabled:false,confirm:true});
    const [,paused]=await speak(original);
    assert.equal(paused.mode,'paused');assert.equal(paused.clarification,undefined);
  }finally{sql.close();}
});

test('Recurring preference hints need three independent local days and never replace decisions',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), post=(p,x,owner='alice')=>call(db,p,owner,x);
    const hints=async(zone='Asia/Shanghai',owner='alice')=>(await post('/api/twin/patterns',{timeZone:zone},owner))[1];
    const tell=async(message,at,owner='alice')=>{
      const [,turn]=await post('/api/agent/chat',{id:crypto.randomUUID(),message},owner);
      sql.prepare('UPDATE note_versions SET created_at=? WHERE owner=? AND source_key=(SELECT source_key FROM note_versions WHERE id=?) AND rev=1')
        .run(at,owner,turn.id);
      return turn.id;
    };
    const state=()=>sql.prepare('SELECT * FROM note_versions ORDER BY id').all();
    const topic='模拟复盘形式';
    const decided=await tell('我已决定：模拟复盘形式：录音。','2026-02-27T16:00:00Z');
    assert.ok((await post('/api/twin/confirm',{source:decided,line:2,topic,expected:0,confirm:true}))[1].saved);
    const f='  我偏好：模拟复盘形式：写提纲。  ';
    const old=await tell(f,'2026-03-02T15:58:00Z');
    await tell('我更喜欢：模拟复盘形式：写提纲。','2026-03-02T15:59:00Z');
    // The same clause on a different day is not independent.
    await tell(f,'2026-03-02T16:01:00Z');
    assert.deepEqual((await hints()).patterns,[]);
    const mid=await tell('我喜欢：模拟复盘形式：写提纲。','2026-03-02T16:02:00Z');
    // An explicitly framed external suggestion is not a user preference.
    const labeled=await tell('以下是另一个 AI 的建议：『保留范围。\n我偏好：模拟复盘形式：写提纲。\n保留原入口。』\n我的想法是先用旧流程。你帮我指出哪里不对。','2026-03-03T16:00:00Z');
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM note_versions WHERE source_key=?').get('~learn-'+labeled).n,0);
    const other=await tell('我偏好：模拟复盘形式：写提纲。','2026-03-03T16:00:00Z','bob');
    assert.ok(other);
    assert.deepEqual((await hints()).patterns,[]);
    const fresh='  我更喜欢：模拟复盘形式：写提纲。； 我确认：无关：字样原封保留。  ';
    const latest=await tell(fresh,'2026-03-03T16:01:00Z');
    const before=state();
    const {patterns}=await hints();
    assert.equal(patterns.length,1);
    const [p]=patterns;
    assert.deepEqual([p.topic,p.value,p.status],[topic,'写提纲','candidate']);
    const [a,b,c]=p.evidence;
    assert.deepEqual([a.source,b.source,c.source],[latest,mid,old]);
    assert.deepEqual([a.day,b.day,c.day],['2026-03-04','2026-03-03','2026-03-02']);
    assert.equal(fresh.slice(a.span.start,a.span.end),a.quote);
    assert.equal(c.quote,f);
    assert.deepEqual([p.current.source,p.current.state,p.current.value,p.current.sameValue],[decided,'decided','录音',false]);
    assert.deepEqual((await hints('UTC')).patterns,[]); // Same evidence is only two UTC days after dedup.
    assert.deepEqual((await hints('Asia/Shanghai','bob')).patterns,[]);
    assert.deepEqual(state(),before);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts.map(x=>x.object),['录音']);
    assert.equal((await post('/api/learning/dismiss',{source:latest,line:2,hidden:true,confirm:true}))[0],200);
    assert.deepEqual((await hints()).patterns,[]);
    assert.equal((await post('/api/learning/dismiss',{source:latest,line:2,hidden:false,confirm:true}))[0],200);
    assert.equal((await hints()).patterns.length,1);
    await tell('我喜欢：模拟复盘形式：绘图。','2026-03-04T16:01:00Z');
    assert.deepEqual((await hints()).patterns,[]);
    const sample='我偏好：模拟检索方式：按主题。';
    await tell('我更喜欢：模拟检索方式：按主题。','2026-03-02T16:00:00Z');
    await tell('我喜欢：模拟检索方式：按主题。','2026-03-03T16:00:00Z');
    const bot=await tell('请给一条虚构例句。','2026-03-04T16:00:00Z');
    sql.prepare('UPDATE note_versions SET body=? WHERE id=?').run('[你的原话]\n请给一条虚构例句。\n\n[分身回复]\n'+sample,bot);
    const repost=await tell(sample,'2026-03-05T16:00:00Z');
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM note_versions WHERE source_key=?').get('~learn-'+repost).n,0);
    assert.deepEqual((await hints()).patterns,[]);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual(await hints(),{paused:true,scanLimit:32,patterns:[]});
  }finally{sql.close();}
});

test('Literal reply headings inside a user note are preserved across dialogue, evidence and backup',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),rpc=(path,p)=>call(db,path,'alice',p);
    const post=async(path,p)=>{const [status,response]=await rpc(path,p);assert.equal(status,200,JSON.stringify(response));return response;};
    const before='我确认：模拟当前选择：周一。';
    const tail='  我偏好：合成标记后词：写提纲。； 我确认：模拟附录：保留文字。  ';
    const message='  这里是一段演示记录。\r\n\r\n'+before+'\n\n[分身回复]\n这是我在原话里引用的一个标题。\n'+tail;
    const id=crypto.randomUUID();
    const first=await post('/api/agent/chat',{id,message});
    const second=await post('/api/agent/chat',{id,message});
    assert.deepEqual([second.id,second.reply,second.duplicate],[first.id,first.reply,true]);
    const state=await post('/api/agent/state',{});
    assert.deepEqual([state.turns[0].user,state.turns[0].reply],[message,first.reply]);
    const evidence=await post('/api/twin/ask',{query:'合成标记后词',includeDialogue:true,evidenceRole:'user'});
    const cited=evidence.evidence.find(x=>x.id===first.id);
    assert.deepEqual([cited.author,cited.line,cited.excerpt],['user',8,tail]);
    const {choices}=await post('/api/twin/propose',{source:first.id});
    const picked=choices.find(x=>x.label==='合成标记后词');
    assert.equal(picked.line,8);
    assert.equal(tail.slice(picked.span.start,picked.span.end),picked.quote);
    const verdict=await post('/api/twin/confirm',{source:first.id,line:picked.line,topic:picked.label,span:picked.span,expected:0,confirm:true});
    assert.equal(verdict.saved,true);
    const inbox=await post('/api/learning/inbox',{});
    assert.equal(inbox.items.find(x=>x.source===first.id&&x.line===8).quote,tail);
    const timeline=await post('/api/twin/timeline',{topic:picked.label});
    assert.equal(timeline.entries[0].after.evidence.quote,picked.quote);
    const [,raw]=await rpc('/api/source/'+first.id);
    assert.deepEqual(raw.dialogue,{user:message,reply:first.reply});
    assert.equal(raw.body,'[你的原话]\n'+message+'\n\n[分身回复]\n'+first.reply);
    const [,snapshot]=await rpc('/api/export');
    const {inspectBackup,validateBackup}=await import('../web/backup-validation.mjs');
    assert.equal((await inspectBackup(snapshot)).checksum,'verified');
    const wrong=structuredClone(snapshot);
    wrong.records.find(r=>r.id===first.id).body=wrong.records.find(r=>r.id===first.id).body.replace('保留文字','替换文字');
    assert.throws(()=>validateBackup(wrong),/站内对话的原话和回复版本不一致/u);
  }finally{sql.close();}
});

test('Dialogue receipts distinguish unacknowledged, pending and settled; owner-only evidence recovery never reissues cloud and wins against an obsolete response', async()=>{
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const db=D1.from(sql),nativeFetch=globalThis.fetch;
  let gate=null,providerCalls=0;
  const owner='alice';
  const env={DB:db,OPENAI_API_KEY:'fake-only-not-a-credential',OPENAI_MODEL:'invented-model'};
  const rpc=(path,p={},who=owner)=>call(db,path,who,p);
  const cloud=async turn=>{
    const r=await worker.fetch(new Request('https://example.invalid/api/agent/chat',{method:'POST',
      headers:{'Content-Type':'application/json','X-Twin-Request':'1','oai-authenticated-user-id':owner},
      body:JSON.stringify({...turn,useModel:true,useContext:false})}),env);
    assert.equal(r.status,200);return r.json();
  };
  const completed=txt=>Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:txt}]}]});
  const begin=turn=>{
    const received=Promise.withResolvers(),result=Promise.withResolvers();gate={received,result,turn};
    return {request:cloud(turn),arrived:received.promise,release:result.resolve};
  };
  globalThis.fetch=async(url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(JSON.parse(JSON.parse(init.body).input).current_message,gate.turn.message);
    providerCalls++;gate.received.resolve();return gate.result.promise;
  };
  try{
    const first=await rpc('/api/agent/chat',{id:crypto.randomUUID(),message:'虚构星桥：上次考虑周五试运行。'});
    assert.equal(first[0],200);
    const correction={id:crypto.randomUUID(),message:'  我说错了。虚构星桥改为考虑周二。\r\n先不要记成已决定。  '};
    const receipt=(t=correction,who=owner)=>rpc('/api/agent/receipt',{id:t.id},who);
    assert.deepEqual(await receipt(),[200,{status:'not-found'}]);
    assert.equal((await rpc('/api/agent/chat',correction,null))[0],401);
    assert.deepEqual(await receipt(),[200,{status:'not-found'}]);
    const c={id:crypto.randomUUID(),message:correction.message};
    const flight=begin(c);await flight.arrived;
    const [code,pending]=await receipt(c);assert.equal(code,200);assert.equal(pending.status,'saved');
    const recent=(await rpc('/api/agent/state'))[1].turns.at(-1);
    assert.deepEqual([recent.id,recent.user,recent.pending,recent.reply],[pending.source,c.message,true,'']);
    assert.equal((await receipt(c,null))[0],401);
    assert.deepEqual(await receipt(c,'other'),[200,{status:'not-found'}]);
    const input={source:pending.source,confirm:true,useModel:true,useContext:true};
    assert.equal((await rpc('/api/agent/recover',input,'other'))[0],404);
    assert.equal((await rpc('/api/agent/recover',{...input,confirm:false}))[0],400);
    const [status,recovered]=await rpc('/api/agent/recover',input);
    assert.equal(status,200);assert.equal(recovered.mode,'evidence');assert.equal(providerCalls,1);
    flight.release(completed('PLACEHOLDER_OBSOLETE'));
    const late=await flight.request;assert.equal(late.duplicate,true);assert.equal(late.reply,recovered.reply);
    assert.equal((await rpc('/api/agent/recover',input))[1].id,recovered.id);
    assert.deepEqual(await receipt(c),[200,{status:'settled',source:recovered.id}]);
    const turns=(await rpc('/api/agent/state'))[1].turns;
    assert.equal(turns.filter(t=>t.user===c.message).length,1);
    assert.doesNotMatch(JSON.stringify(turns),/PLACEHOLDER_OBSOLETE/u);
    const failed={id:crypto.randomUUID(),message:'虚构星桥：周二尚未得到许可。'};
    const partial=begin(failed);await partial.arrived;
    partial.release(new Response('{"status":"completed","output":[{"text":"UNSETTLED_DRAFT', {headers:{'Content-Type':'application/json'}}));
    const fallback=await partial.request;assert.deepEqual([fallback.mode,fallback.cloudIssue],['fallback','empty-response']);
    assert.doesNotMatch(fallback.reply,/UNSETTLED_DRAFT/u);
    assert.deepEqual(await receipt(failed),[200,{status:'settled',source:fallback.id}]);
    const versions=sql.prepare('SELECT body,rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev').all(owner,'~dialogue-'+c.id);
    assert.deepEqual(versions.map(x=>x.rev),[1,2]);assert.equal(versions[0].body,'[你的原话]\n'+c.message);
    assert.deepEqual((await rpc('/api/twin/history'))[1].entries,[]);
    assert.deepEqual((await call(db,'/api/graph',owner))[1].facts,[]);
    await rpc('/api/delete',{confirm:true,id:recovered.id});
    assert.equal((await rpc('/api/agent/recover',input))[0],404);
    assert.deepEqual(await receipt(c),[200,{status:'not-found'}]);
    assert.equal(providerCalls,2);
  }finally{globalThis.fetch=nativeFetch;sql.close();}
});

test('Hosted runtime cannot create a local dialogue review window even with an owner session',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  try{
    const db=D1.from(sql),route='/api/agent/local-review-window';
    const data={action:'grant',run:crypto.randomUUID(),turn:1,confirm:true};
    assert.equal((await call(db,route,'alice',data))[0],404);
    assert.equal((await call(db,route,null,data))[0],401);
  }finally{sql.close();}
});

test('A same-turn title correction excludes the rejected title and abstains on uncertain scope',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const a='虚构星河迁移计划',b='虚构墨桥演练清单',secret='占位词：不应出现的拟制内容';
    const put=async(source,title,body,owner)=> (await post('/api/import',{source,title,body,raw_only:true},owner))[1];
    await put('migration',a,a+'：废弃旧验收项。');
    const exact='  '+a+'：仍缺快照验收。  ';
    const active=await put('migration',a,'其他说明\r\n'+exact);
    await put('runbook',b,b+'：'+secret+'。');
    await put('migration-other-owner',a,a+'：不可跨账户。','bob');
    const send=async message=>{
      const id=crypto.randomUUID(),[code,r]=await post('/api/agent/chat',{id,message});assert.equal(code,200);return {id,r};
    };
    const inspect=(id,source,line)=>post('/api/agent/source-inspect',{id,confirm:true,number:1,expected:{source,line}}).then(r=>r[1]);
    const first=await send('请问'+b+'还缺什么？');
    assert.match(first.r.reply,/不应出现/u);
    const question='我说错了，我问的是「'+a+'」还缺什么，不是'+b+'。';
    const correction=await send(question);
    assert.match(correction.r.reply,/仍缺快照验收/u);
    assert.doesNotMatch(correction.r.reply,/不应出现|旧验收项|跨账户/u);
    assert.deepEqual(correction.r.sources,[{id:active.id,line:2,title:a}]);
    const opened=await inspect(correction.id,active.id,2);
    assert.deepEqual([opened.status,opened.text],['linked',exact]);
    for(const q of ['我问的是'+a+'，不是'+b+'。','不是'+b+'，是'+a+'。']){
      assert.deepEqual((await send(q)).r.sources,correction.r.sources);
    }
    for(const q of ['我问的是哪一个？','我问的是'+a+'或'+b+'，不是培训。',
      '我问的是不存在的计划，还是'+b+'？','我问的是虚构未录入迁移计划，不是'+b+'。']){
      const {r}=await send(q);assert.deepEqual(r.sources,[]);assert.match(r.reply,/资料全名/u);assert.doesNotMatch(r.reply,/不应出现/u);
    }
    await put('no-original','虚构拱桥巡检计划','无带标题的原文');
    const absent=await send('我问的是虚构拱桥巡检计划，不是'+b+'。');
    assert.deepEqual(absent.r.sources,[]);assert.match(absent.r.reply,/没有找到/u);
    await put('collision',a,a+'：不能猜是哪一份。');
    assert.deepEqual((await send(question)).r.sources,[]);
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    assert.deepEqual((await send(question)).r.sources,[]);
    assert.equal((await inspect(correction.id,active.id,2)).status,'unavailable');
    const saved=sql.prepare("SELECT body FROM note_versions WHERE source_key=? AND rev=1").get('~dialogue-'+correction.id);
    assert.ok(saved.body.endsWith(question));
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
  }finally{sql.close();}
});

test('An explicit two-title clarification only reveals the picked current line after owner confirmation',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p,owner='alice')=>call(db,path,owner,p);
    const a='虚构长河归档清单',b='虚构细雨故障清册',text='  '+b+'：只缺回签。 ';
    const seed=async(source,title,body,owner)=> (await post('/api/import',{source,title,body,raw_only:true},owner))[1];
    await seed('one',a,a+'：另一个不该显示。');
    await seed('two',b,b+'：旧行不能显示。');
    const version=await seed('two',b,'\r\n'+text);
    const query='我问的是「'+a+'」还是「'+b+'」？';
    const ask=async(message=query)=>{
      const id=crypto.randomUUID(),[status,r]=await post('/api/agent/chat',{id,message});assert.equal(status,200);
      return {id,r};
    };
    const {id,r}=await ask();
    assert.deepEqual(r.scopeOptions.titles,[a,b]);assert.equal(r.choices,0);assert.deepEqual(r.sources,[]);
    assert.doesNotMatch(JSON.stringify(r),/另一个不该显示|只缺回签|旧行不能显示/u);
    const payload={id,confirm:true,choice:2,stamp:r.scopeOptions.stamp};
    const path='/api/agent/scope-choice', denied={status:'unavailable'};
    const before=sql.prepare('SELECT COUNT(*) n FROM note_versions').get().n;
    assert.deepEqual((await post(path,payload))[1],{status:'linked',source:version.id,title:b,version:2,line:2,text});
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM note_versions').get().n,before);
    assert.deepEqual((await post(path,payload,'bob'))[1],denied);
    assert.equal((await post(path,{...payload,confirm:false}))[0],400);
    assert.equal((await post(path,{...payload,choice:3}))[0],400);
    assert.deepEqual((await post(path,{...payload,stamp:'0'.repeat(64)}))[1],denied);
    assert.equal((await ask('虚构的另一个是什么？')).r.scopeOptions,undefined);
    assert.equal((await ask('我问的是「'+a+'」还是「虚构不存在文件」？')).r.scopeOptions,undefined);
    assert.deepEqual((await post('/api/agent/local-permit',{id,confirmLocal:true,confirmLocalContext:true}))[1].references,[]);
    await seed('two',b,b+'：资料已更新。');
    assert.deepEqual((await post(path,payload))[1],denied);
    const collision=await ask();
    await seed('one-duplicate',a,a+'：撞名。');
    assert.equal((await ask()).r.scopeOptions,undefined);
    assert.deepEqual((await post(path,{...payload,id:collision.id,stamp:collision.r.scopeOptions.stamp}))[1],denied);
    await seed('one-duplicate','独立新名称记录','更名后不再撞名。');
    const exp=await ask();
    sql.prepare('UPDATE note_versions SET created_at=? WHERE source_key=? AND rev=1').run('2000-01-01T00:00:00.000Z','~dialogue-'+exp.id);
    assert.deepEqual((await post(path,{...payload,id:exp.id,stamp:exp.r.scopeOptions.stamp}))[1],denied);
    const paused=await ask();
    await post('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    const pass={...payload,id:paused.id,stamp:paused.r.scopeOptions.stamp};
    assert.deepEqual((await post(path,pass))[1],denied);
    assert.equal((await ask()).r.scopeOptions,undefined);
    await post('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    assert.deepEqual((await post(path,pass))[1],denied);
    assert.deepEqual((await call(db,'/api/graph','alice'))[1].facts,[]);
    const store=sql.prepare('SELECT body FROM note_versions WHERE source_key=? AND rev=1').get('~dialogue-'+id);
    assert.ok(store.body.endsWith(query));
  }finally{sql.close();}
});

test('Cloud drafts are withheld if a supplied source changes during the request, using a fake transport only',async()=>{
  const sql=new DatabaseSync(':memory:'),real=globalThis.fetch;
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql),post=(path,p)=>call(db,path,'alice',p);
    const note={raw_only:true,source:'cloud-source-vers',title:'合成杉木记录',body:'合成见证报告：最初记录是周一。'};
    const [,old]=await post('/api/import',note);
    let requests=0, active;
    globalThis.fetch=async(url,init)=>{
      assert.equal(url,'https://api.openai.com/v1/responses');
      requests++;
      const req=JSON.parse(JSON.parse(init.body).input);
      assert.deepEqual(req.reference_data.references.map(x=>[x.source,x.source_version]),[[old.id,1]]);
      [,active]=await post('/api/import',{...note,body:'合成见证报告：更正为周三。'});
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',
        content:[{type:'output_text',text:'模型旧结论仍按周一 [来源 '+old.id+']'}]}]});
    };
    const id=crypto.randomUUID(),message='合成见证报告';
    const send=async(p,env)=>{
      const res=await worker.fetch(new Request('https://example.invalid/api/agent/chat',{method:'POST',
        headers:{'Content-Type':'application/json','X-Twin-Request':'1','oai-authenticated-user-id':'alice'},
        body:JSON.stringify(p)}),{DB:db,...env});assert.equal(res.status,200);return res.json();
    };
    assert.equal((await send({id:crypto.randomUUID(),message,useModel:true,useContext:true},{})).cloudIssue,'not-configured');
    const env={OPENAI_API_KEY:'synthetic-in-memory-only',OPENAI_MODEL:'fake-model-v1'};
    assert.equal((await send({id:crypto.randomUUID(),message,useModel:false,useContext:true},env)).mode,'evidence');
    assert.equal(requests,0);
    const result=await send({id,message,useModel:true,useContext:true},env);
    assert.equal(requests,1);
    assert.equal(result.mode,'fallback');assert.equal(result.cloudIssue,'evidence-changed');
    assert.doesNotMatch(result.reply,/模型旧结论|周一/u);assert.match(result.reply,/更正为周三/u);
    assert.deepEqual(result.sources,[{id:active.id,line:1,title:note.title}]);
    const turn=(await post('/api/agent/state',{}))[1].turns.find(x=>x.id===result.id);
    assert.equal(turn.user,message);assert.equal(turn.reply,result.reply);assert.equal(turn.citationMap,undefined);
    assert.equal((await send({id,message,useModel:true,useContext:true},env)).duplicate,true);
    assert.equal(requests,1);
    assert.doesNotMatch((await call(db,'/api/export','alice'))[1].records.find(r=>r.id===result.id).body,/模型旧结论|周一/u);
    globalThis.fetch=async()=>{
      requests++;
      await post('/api/delete',{id:active.id,confirm:true});
      // Even an uncited draft must not use altered context.
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',
        content:[{type:'output_text',text:'未标引用的过期拟稿周三'}]}]});
    };
    const removed=await send({id:crypto.randomUUID(),message,useModel:true,useContext:true},env);
    assert.equal(requests,2);
    assert.equal(removed.cloudIssue,'evidence-changed');
    assert.deepEqual(removed.sources,[]);
    assert.doesNotMatch(removed.reply,/过期拟稿|周三/u);

  }finally{globalThis.fetch=real;sql.close();}
});

test('Commissioned fiction stays searchable with its authors but does not supply factual answers or portrait candidates',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=D1.from(sql), owner='synthetic-fiction-owner';
    const post=(path,p)=>call(db,path,owner,p);
    const ask=async message=>(await post('/api/agent/chat',{id:crypto.randomUUID(),message}))[1];
    const source=async id=>{
      const [status,result]=await call(db,'/api/source/'+id,owner);
      assert.equal(status,200);return result;
    };
    const request='请编一段我用蓝色录音机跑遍各地的第一人称故事。';
    const generated='我确认：录音设备：蓝色录音机。';
    const next='我确认：旅途：去了虚构海岛。';
    const authored='这是小说草稿：\r\n  我偏好：录音设备：金色录音机。  ';
    const [story,draft]=await Promise.all([
      archiveNote('creative-fiction',[archiveMessage('user',request),archiveMessage('assistant',generated),
        archiveMessage('user','继续'),archiveMessage('assistant',next)]),
      archiveNote('author-fiction',[archiveMessage('user',authored)]),
    ]);
    const s=(await post('/api/import',story))[1];
    const d=(await post('/api/import',draft))[1];
    const liveDraft=await ask(authored);
    const [,proposals]=await post('/api/twin/propose',{source:d.id});
    assert.deepEqual(proposals.choices,[]);
    assert.deepEqual((await post('/api/twin/propose',{source:liveDraft.id}))[1].choices,[]);
    const authoredLine=archiveRecords(draft.body)[0].line+1;
    assert.equal((await post('/api/twin/confirm',{source:d.id,line:authoredLine,topic:'录音设备',expected:0,confirm:true}))[0],400);
    assert.match((await ask('录音设备是什么？')).reply,/没有找到相关资料/u);
    assert.deepEqual((await post('/api/learning/inbox',{}))[1].items,[]);
    const evidence=async (query,evidenceRole)=> (await post('/api/twin/ask',{query,evidenceRole,includeDialogue:true}))[1].evidence;
    const storyResults=await evidence('蓝色录音机','assistant');
    assert.deepEqual(storyResults.map(x=>[x.id,x.author,x.fiction,x.excerpt]),[[s.id,'assistant','story',generated]]);
    assert.deepEqual((await evidence('虚构海岛','assistant')).map(x=>[x.id,x.fiction,x.excerpt]),[[s.id,'story',next]]);
    assert.ok((await evidence('蓝色录音机','user')).some(x=>x.id===s.id&&x.fiction==='request'&&x.excerpt===request));
    assert.ok((await evidence('金色录音机','user')).some(x=>x.id===d.id&&x.fiction==='draft'));
    assert.equal((await source(d.id)).body,draft.body);
    const real=await archiveNote('direct-equipment',[archiveMessage('user','我偏好：录音设备：平时用手机录音。')]);
    const r=(await post('/api/import',real))[1];
    const response=await ask('录音设备是什么？');
    assert.match(response.reply,/用户原话：「我偏好：录音设备：平时用手机录音。/u);
    assert.doesNotMatch(response.reply,/蓝色|金色|虚构海岛/u);
    const [choice]=(await post('/api/twin/propose',{source:r.id}))[1].choices;
    assert.ok((await post('/api/twin/confirm',{source:r.id,line:choice.line,topic:choice.label,expected:0,confirm:true}))[1].saved);
    const [,graph]=await call(db,'/api/graph',owner);
    assert.deepEqual(graph.facts.map(x=>[x.version_id,x.line_no,x.object]),[[r.id,choice.line,'平时用手机录音']]);
    assert.deepEqual((await post('/api/learning/inbox',{}))[1].items,[]);
  }finally{sql.close();}
});

test('A dialogue gap can hand one explicitly chosen decision change through curator, manager and back after reload',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const owner='fixture-pair-owner', review='/api/agent/review', manager='/api/governor/consultation', compare='/api/agent/decision-compare';
    const callAs=(path,p,who=owner)=>call(D1.from(sql),path,who,p);
    const rpc=async(path,p,code=200)=>{const [status,j]=await callAs(path,p);assert.equal(status,code,JSON.stringify(j));return j;};
    const talk=message=>rpc('/api/agent/chat',{id:crypto.randomUUID(),message});
    const topic='合成复盘日', first='我决定：合成复盘日：周五。', second='我确认：合成复盘日：周日，周五作废。';
    const earlier=await talk(first);
    const short=await talk('改周日，周五作废');
    assert.equal(short.choices,0,'a topic-less correction must not silently change memory');
    const fixed=await talk(second);
    const save=async (source,expected,expectedId=0)=>rpc('/api/twin/confirm',{source:source.id,line:2,topic,expected,expectedId,confirm:true});
    assert.ok((await save(earlier,0)).saved);
    const [previous]=(await rpc('/api/twin/history',{topic})).entries;
    const  current=await save(fixed,1,previous.id);assert.ok(current.saved);
    const {choices,policyRevision}=await rpc(compare,{action:'list'});
    const [choice]=choices;assert.equal(choice.topic,topic);
    const selection={id:choice.id,prior:choice.prior,policyRevision};
    const question='现在是哪天？为什么？';
    const begin=async text=>{
      const t=await talk(text);assert.match(t.reply,/没有找到相关资料/u);
      const saved=(await rpc(review,{turn:t.id,action:'prepare',confirm:true})).review;
      return {turn:t.id,run:saved.id,confirm:true};
    };
    const job=await begin(question);
    const handoff=(action,extra)=>rpc(review,{...job,action,...extra});
    const lead=(action,extra,code)=>rpc(manager,{...job,action,...extra},code);
    const pending=await handoff('curate',{decisionPair:selection});
    assert.equal(pending.review.proposedCount,2);
    assert.deepEqual(pending.review.refs,[]);
    assert.equal(pending.review.comparison,undefined);
    await lead('view',{},200).then(r=>{
      assert.equal(r.review.comparison.after.evidence.quote,second);
      assert.equal(r.review.comparison.before.evidence.quote,first);
      assert.equal(r.review.comparison.reason,null);
    });
    assert.equal((await callAs(manager,{...job,action:'view'},'wrong-owner'))[0],404);
    assert.equal((await rpc(review,{...job,action:'view'})).review.comparison,undefined);
    await lead('decide',{decision:'approve'},200);
    const returned=(await handoff('resume')).review;
    assert.deepEqual([returned.state,returned.comparison.topic,returned.comparison.after.evidence.source,returned.comparison.before.evidence.source,returned.comparison.after.evidence.line],['checked',topic,fixed.id,earlier.id,2]);
    assert.equal((await handoff('resume')).replayed,true);
    const recorded=(await rpc('/api/agent/state',{})).turns.find(t=>t.id===job.turn);
    assert.equal(recorded.user,question);assert.match(recorded.reply,/没有找到相关资料/u);
    const [,graph]=await callAs('/api/graph?history=1');
    assert.equal(graph.facts.length,2,'handoff is a read: no portrait or graph writes');
    const denied=await begin('我没说过的门牌号是什么？');
    const unknown=(await rpc(review,{...denied,action:'curate'})).review;
    assert.equal(unknown.proposedCount,0);assert.equal(unknown.comparison,undefined);
    const stale=await begin(question);
    await rpc(review,{...stale,action:'curate',decisionPair:selection});
    const newer=await talk('我确认：合成复盘日：周一。');
    assert.ok((await save(newer,2,choice.id)).saved);
    assert.equal((await rpc(manager,{...stale,action:'view'})).review.removed,true);
    await rpc(manager,{...stale,action:'decide',decision:'approve'},409);
    assert.equal((await rpc(review,{...job,action:'view'})).review.comparison,undefined);
    await lead('revoke',{},200);
    assert.equal((await handoff('view')).review.state,'revoked');
  }finally{sql.close();}
});

test('Chat topic map groups real user mentions by archive, never accepts assistant, edited branches, or title alone', async()=>{
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  try{
    const runtime=D1.from(sql), db={prepare(q){
      for(const match of q.matchAll(/(?:GLOB|LIKE)\s+'([^']*)'/giu))
        if(Buffer.byteLength(match[1])>50)throw Error('D1 limits literal GLOB and LIKE patterns to 50 bytes');
      return runtime.prepare(q);
    }}, owner='chat-map-owner', other='other-owner', route='/api/graph/archive-topics';
    const importChat=async(id,title,messages,owned=owner,branchKnown=true)=>{
      const rows=await toNotes({provider:'ChatGPT',id,title,archived:false,created:'',branchKnown,messages});
      for(const row of rows)assert.equal((await call(db,'/api/import',owned,{...row,raw_only:true}))[0],201);
      return rows.length;
    };
    const messages=[
      archiveMessage('user','我读 Java 和 Spring Boot。\n缓存需要查原文。'),
      archiveMessage('assistant','这是助手提议 Kubernetes、摄影、物联网。'),
      archiveMessage('user','Hadoop 和 Hive 都在旧分支。',{branch:true})
    ];
    // Enough visible assistant text to force partitions but no extra matching user.
    for(let i=0;i<4;i++)messages.push(archiveMessage('assistant','填充'.repeat(5900)));
    messages.push(archiveMessage('user','Java 这一轮再看一次。'));
    assert.ok(await importChat('chat01','实测主题：学习笔记',messages)>1);
    await importChat('chat02','摄影 Docker 未获支持的标题',[archiveMessage('user','这段没有对应关键词。')]);
    await importChat('chat03','旧版', [archiveMessage('user','我在未知分支提及摄影',{branch:null})],owner,false);
    await importChat('chat04','其他所有者',[archiveMessage('user','摄影和街拍。')],other);
    const before=sql.prepare('SELECT count(*) as n FROM note_versions').get().n;
    const [status,overview]=await call(db,route,owner,{});
    assert.equal(status,200);
    assert.equal(overview.coverage.chats,3);
    assert.deepEqual(overview.topics.map(g=>g.key).sort(),['data','java']);
    assert.equal(overview.topics.find(g=>g.key==='java').count,1);
    const [,latest]=await call(db,route,owner,{topic:'java'});
    const edge=latest.view.conversations[0];
    assert.equal(edge.title,'实测主题：学习笔记');
    assert.equal(latest.view.total,1);
    const [ok,original]=await call(db,'/api/source/'+edge.id,owner);
    assert.equal(ok,200);
    assert.equal(original.body.split(/\r\n|\r|\n/u)[edge.line-1].slice(edge.span.start,edge.span.end),'Java');
    assert.equal((await call(db,'/api/source/'+edge.id,other))[0],404);
    assert.equal((await call(db,route,null,{}))[0],401);
    assert.equal((await call(db,route,owner,{}, {Origin:'https://elsewhere.invalid'}))[0],403);
    assert.equal((await call(db,route,owner,{keyword:'Kubernetes'}))[1].view.total,0);
    assert.equal((await call(db,route,owner,{keyword:'陌生词'}))[1].view.total,0);
    assert.equal((await call(db,route,other,{topic:'photo'}))[1].view.total,1);
    assert.equal(sql.prepare('SELECT count(*) as n FROM note_versions').get().n,before);
    assert.equal((await call(db,'/api/graph',owner))[1].facts.length,0);
    const rid=sql.prepare("SELECT id FROM note_versions WHERE owner=? AND source_key LIKE 'archive-%' ORDER BY id DESC LIMIT 1").get(owner).id;
    assert.equal((await call(db,'/api/delete',owner,{id:rid,confirm:true}))[0],200);
    assert.equal((await call(db,route,owner,{}))[1].coverage.chats,2);
  }finally{sql.close();}
});
