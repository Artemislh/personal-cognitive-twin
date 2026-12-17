import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import worker,{runPersonalMemoryBatch} from '../dist/server/index.js';
import {turnWithLocalReply} from '../web/local-dialogue.mjs';

const schema=readFileSync(new URL('../drizzle/0000_knowledge.sql',import.meta.url),'utf8');

function setup(t){
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  sqlite.exec(schema);
  const DB={prepare(statement){return {bind(...params){return {
    first:async()=>sqlite.prepare(statement).get(...params),
    all:async()=>({results:sqlite.prepare(statement).all(...params)}),
    run:async()=>({meta:{changes:sqlite.prepare(statement).run(...params).changes}}),
  };}};}};
  const env={DB,TWIN_OFFLINE:true,TWIN_PERSONAL_MODE:true};
  const request=async (path,payload,owner='fixture-owner')=>{
    const response=await worker.fetch(new Request('https://fixture.invalid'+path,{
      method:payload===undefined?'GET':'POST',
      headers:{'oai-authenticated-user-id':owner,'Content-Type':'application/json','X-Twin-Request':'1'},
      body:payload===undefined?undefined:JSON.stringify(payload),
    }),env);
    assert.ok(response.ok,await response.clone().text());
    return response.headers.get('Content-Type').startsWith('application/json')?response.json():response.text();
  };
  const send=(message,owner)=>request('/api/agent/chat',{id:crypto.randomUUID(),message},owner);
  return {sqlite,env,request,send};
}

test('Personal mode captures direct statements, cites original lines, and takes corrections in chat',async t=>{
  const {send,request,sqlite}=setup(t);
  assert.match(await request('/'),/<body data-personal="true">/u);
  const captured=await send('今天的午饭。\n我对芒果过敏。');
  assert.match(captured.reply,/记下了/u);
  assert.equal(captured.choices,0);
  const reminder=await send('今天想吃芒果。');
  assert.match(reminder.reply,/过敏信息/u);
  const [source]=reminder.sources;
  assert.equal(source.line,3);
  assert.equal((await request('/api/source/'+source.id)).dialogue.user,'今天的午饭。\n我对芒果过敏。');
  assert.deepEqual((await request('/api/agent/state',{})).turns.at(-1).personalCitations,[{source:source.id,line:3}]);
  assert.equal((await send('今天想吃芒果。','other-owner')).sources.length,0);
  assert.equal((await send('我朋友今天想吃芒果。')).sources.length,0);
  assert.equal((await request('/api/learning/inbox',{})).items.length,0);

  await send('我对芒果不过敏。');
  assert.match((await send('我能吃芒果吗？')).reply,/有不同说法/u);
  assert.match((await send('更正：我对芒果不过敏。')).reply,/这次更正/u);
  assert.equal((await send('今天想吃芒果。')).sources.length,0);
  assert.match((await send('我记得自己对芒果过敏吗？')).reply,/芒果不过敏/u);
  assert.match((await send('忘掉我对芒果过敏。')).reply,/已停止召回/u);
  assert.equal((await send('我记得自己对芒果过敏吗？')).sources.length,0);

  await request('/api/delete',{id:source.id,confirm:true});
  assert.equal(sqlite.prepare('SELECT source FROM personal_memory_sources WHERE source=?').get(source.id),undefined);
  const reply=(await request('/api/source/'+reminder.id)).dialogue.reply;
  assert.match(reply,/原资料已不可用/u);
  assert.doesNotMatch(reply,/我对芒果过敏/u);
  assert.doesNotMatch((await request('/api/export')).records.find(row=>row.id===reminder.id).body,/我对芒果过敏/u);
});

test('Personal mode excludes quotes and hypotheticals, resumes, and rebuilds from durable originals',async t=>{
  const {send,request,sqlite,env}=setup(t);
  for(const example of ['我朋友对桃子过敏。','假设我对桃子过敏。','引用：\n我对桃子过敏。','我对桃子过敏吗？']){
    await send(example);
  }
  assert.equal((await send('今天想吃桃子。')).sources.length,0);
  assert.match((await send('我喜欢手冲咖啡。')).reply,/记下了/u);
  assert.match((await send('我之前喜欢手冲咖啡吗？')).reply,/我喜欢手冲咖啡/u);
  await request('/api/governor/policy',{enabled:false,expected:0,confirm:true});
  assert.match((await send('我对花生过敏。')).reply,/暂停/u);
  sqlite.exec('DELETE FROM personal_memory_sources');
  assert.equal(await runPersonalMemoryBatch(env,'fixture-owner'),false);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM personal_memory_sources').get().n,0);
  await request('/api/governor/policy',{enabled:true,expected:1,confirm:true});
  await runPersonalMemoryBatch(env,'fixture-owner');
  assert.match((await send('我之前喜欢手冲咖啡吗？')).reply,/我喜欢手冲咖啡/u);
  assert.match((await send('今天想吃花生。')).reply,/过敏信息/u);
});

test('A prepared local model handles general questions and leaves evidence-backed reminders intact',async t=>{
  const {send,request}=setup(t);
  await send('我对芒果过敏。');
  let generations=0;
  const dependencies={
    record:input=>request('/api/agent/chat',input),
    permit:input=>request('/api/agent/local-permit',input),
    runLocal:async (_message,{references})=>{
      assert.deepEqual(references,[]);
      generations++;
      return '合成通用答复。';
    },
  };
  const sendLocal=(message,id=crypto.randomUUID())=>turnWithLocalReply({id,message,
    confirmLocal:true,confirmLocalContext:true},dependencies);
  assert.equal((await sendLocal('帮我把这句翻译成英文。')).localReply,'合成通用答复。');
  assert.equal((await sendLocal('我的工作计划之前是什么？')).reason,'no-evidence');
  const id=crypto.randomUUID();
  assert.equal((await sendLocal('今天想吃芒果。',id)).reason,'personal-memory');
  assert.equal((await sendLocal('今天想吃芒果。',id)).reason,'personal-memory');
  assert.equal(generations,1);
});
