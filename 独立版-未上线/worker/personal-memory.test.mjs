import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import worker,{runPersonalMemoryBatch,runPersonalVectorBatch,runPersonalProjectsBatch} from '../dist/server/index.js';
import {turnWithLocalReply} from '../web/local-dialogue.mjs';
import {toNotes} from '../web/archive.js';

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
  let lastHistory=[];
  const dependencies={
    record:input=>request('/api/agent/chat',input),
    permit:input=>request('/api/agent/local-permit',input),
    runLocal:async (_message,{references,history})=>{
      assert.deepEqual(references,[]);
      lastHistory=history;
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
  await send('解释一下关键词索引如何工作。');
  assert.equal((await sendLocal('那再详细一点。')).localReply,'合成通用答复。');
  assert.equal(lastHistory.at(-1).user,'解释一下关键词索引如何工作。');
});

test('Natural follow-ups keep the subject, and saving a new fact never suppresses an existing reminder',async t=>{
  const {send,request}=setup(t);
  await send('我对芒果过敏。');
  assert.match((await send('今天想吃芒果。')).reply,/过敏信息/u);
  assert.match((await send('那做成奶昔呢？')).reply,/过敏信息/u);
  assert.doesNotMatch((await send('今晚不吃芒果了。')).reply,/过敏信息/u);
  const combined=await send('我喜欢乌龙茶。今晚想吃芒果。');
  assert.match(combined.reply,/记下了.*过敏信息/u);
  assert.match(combined.reply,/我对芒果过敏/u);
  assert.equal((await request('/api/agent/state',{})).turns.at(-1).personalCitations.length,1);
  assert.match((await send('我之前喜欢乌龙茶吗？')).reply,/喜欢乌龙茶/u);
});

test('Ordinary chat and imported history are available from dialogue with current attributable sources',async t=>{
  const {send,request}=setup(t);
  await send('下午和阿辰定了 Atlas 评审放周四下午三点，先发接口草案。');
  assert.match((await send('Atlas 评审')).reply,/周四下午三点/u);
  assert.match((await send('接口草案')).reply,/先发接口草案/u);
  const paraphrase=await send('上次定的 Atlas 走查哪天？');
  assert.match(paraphrase.reply,/周四下午三点/u);
  assert.equal((await request('/api/source/'+paraphrase.sources[0].id)).dialogue.user,
    '下午和阿辰定了 Atlas 评审放周四下午三点，先发接口草案。');
  assert.match((await send('那是下午几点？')).reply,/周四下午三点/u);
  await send('Atlas 的评审改到周五上午十点了。');
  const scheduled=await send('Atlas review 什么时候？');
  assert.match(scheduled.reply,/周五上午十点/u);
  assert.doesNotMatch(scheduled.reply,/周四下午三点/u);
  const otherChat='蓝桥的构建产物放在 release-candidate 目录。';
  await send(otherChat);
  assert.match((await send('release-candidate')).reply,/构建产物/u);
  await send('我住在杭州。');
  assert.match((await send('其实我上个月已经搬到上海了。')).reply,/记下这次更正/u);
  assert.match((await send('我现在住哪？')).reply,/搬到上海/u);

  const historical='2023-02-01T10:00:00.000Z';
  const archive=async (id,statements)=>request('/api/import',(await toNotes({
    provider:'ChatGPT',id,title:'以前的具名聊天',created:historical,archived:true,branchKnown:true,
    messages:statements.map(({role='user',text,branch=false})=>({role,text,branch,time:historical})),
  }))[0]);
  const archived=await archive('old-history',[
    {text:'我住在杭州。'},
    {text:'我对花生过敏。'},
    {role:'assistant',text:'我对牛奶过敏。'},
    {branch:true,text:'我对橙子过敏。'},
  ]);
  const reminder=await send('今晚想吃花生。');
  assert.match(reminder.reply,/过敏信息/u);
  assert.equal(reminder.sources[0].id,archived.id);
  assert.match((await send('我现在住哪？')).reply,/搬到上海/u);
  assert.equal((await send('晚上想喝牛奶、吃橙子。')).sources.length,0);
  await send('忘掉我对花生过敏。');
  assert.equal((await send('花生过敏')).sources.length,0);

  await archive('old-history',[{text:'这版只记录了我以前的居住地。'}]);
  assert.equal((await send('今晚想吃花生。')).sources.length,0);
  assert.doesNotMatch((await request('/api/source/'+reminder.id)).dialogue.reply,/我对花生过敏/u);
  const snapshot=await request('/api/export');
  assert.doesNotMatch(snapshot.records.find(record=>record.id===reminder.id).body,/我对花生过敏/u);
});

test('Selected models run in the normal dialogue path and derived answers stop appearing after source deletion',async t=>{
  const {env,request,send,sqlite}=setup(t);
  const calls=[];
  env.TWIN_OLLAMA_RUNTIME={
    list:async()=>[{model:'chat-a',digest:'a'.repeat(64)},{model:'chat-b',digest:'b'.repeat(64)}],
    probe:async(type,model)=>{calls.push({type,model,probe:true});return true;},
    chat:async(model,_digest,messages)=>{
      const input=JSON.parse(messages[1].content);
      calls.push({model,input});
      assert.ok(sqlite.prepare("SELECT id FROM note_versions WHERE owner='fixture-owner' AND rev=1 AND body=?")
        .get('[你的原话]\n'+input.current_request));
      return '合成答复 '+model+(input.references.length?' [来源 '+input.references[0].source+']':'');
    },
  };
  const selected=async model=>{
    const state=await request('/api/model-catalog');
    await request('/api/model-catalog',{action:'select',confirm:true,expectedRevision:state.revision,
      selected:{dialogue:state.entries.find(e=>e.model===model&&e.type==='dialogue').id}});
  };
  await selected('chat-a');
  const origin=await request('/api/import',{source:'release-guide',title:'发布手册',body:'发布窗口限制：工作日晚上九点。',raw_only:true});
  const ask=await send('发布窗口限制');
  assert.equal(ask.answerModel.model,'chat-a');
  assert.equal(ask.citationMap[0].source,origin.id);
  assert.equal((await request('/api/agent/state',{})).turns.at(-1).reply,ask.reply);
  await selected('chat-b');
  assert.equal((await send('帮我写一句会议开场白。')).answerModel.model,'chat-b');
  const before=calls.length;
  await send('我对芒果过敏。');
  assert.equal((await send('今天想吃芒果。')).personalMemory,true);
  assert.equal(calls.length,before);

  await request('/api/delete',{id:origin.id,confirm:true});
  const state=await request('/api/agent/state',{});
  assert.doesNotMatch(state.turns.find(turn=>turn.id===ask.id).reply,/chat-a|晚上九点/u);
  assert.equal(sqlite.prepare('SELECT turn FROM personal_model_outputs WHERE turn=?').get(ask.id),undefined);
});

test('Semantic indexing covers normal inputs, and a new embedding model switches only after backfill',async t=>{
  const {env,request,send}=setup(t);
  const calls=[];
  let failNext=false;
  env.TWIN_OLLAMA_RUNTIME={
    list:async()=>[{model:'embed-a',digest:'a'.repeat(64)},{model:'embed-b',digest:'b'.repeat(64)}],
    probe:async()=>true,
    embed:async(model,_digest,texts)=>{
      calls.push({model,texts});
      if(failNext&&model==='embed-b')throw Error('unavailable');
      return texts.map(text=>/边缘端冷却异常|冷藏区失温|疫苗库温控/u.test(text)?[1,0]:[0,1]);
    },
  };
  const select=async model=>{
    const {entries,revision}=await request('/api/model-catalog');
    await request('/api/model-catalog',{action:'select',expectedRevision:revision,confirm:true,
      selected:{embedding:entries.find(e=>e.model===model&&e.type==='embedding').id}});
  };
  const drain=async()=>{
    for(let i=0;i<35;i++)if(!await runPersonalVectorBatch(env,'fixture-owner'))return;
    assert.fail('Semantic backfill did not finish');
  };
  const doc=await request('/api/documents/import',{confirm:true,
    source:'document-'+('a'.repeat(40))+'-001',title:'疫苗库温控',body:'冷藏区失温应先通知值守团队，再记录温度曲线。'});
  await send('旧群会话约定边缘端冷却异常由北门值守收到通知。');
  await select('embed-a');
  assert.equal((await request('/api/agent/state',{})).personalRuntime.vector,'building');
  const early=await send('如何处理边缘端冷却异常');
  assert.equal(early.retrievalStatus,'index-pending');
  assert.match(early.reply,/索引还在更新/u);
  await drain();
  assert.equal((await request('/api/agent/state',{})).personalRuntime.vector,'ready');
  const ask=await send('如何处理边缘端冷却异常');
  assert.equal(ask.retrievalStatus,'semantic');
  assert.ok(ask.sources.some(source=>source.id===doc.id));
  assert.match(ask.reply,/冷藏区失温/u);
  assert.equal((await send('如何处理边缘端冷却异常','other-owner')).sources.length,0);

  await select('embed-b');
  failNext=true;
  await assert.rejects(runPersonalVectorBatch(env,'fixture-owner'),/unavailable/u);
  assert.equal((await request('/api/agent/state',{})).personalRuntime.vector,'switching');
  await send('如何处理边缘端冷却异常');
  assert.equal(calls.at(-1).model,'embed-a');
  failNext=false;
  await drain();
  await send('如何处理边缘端冷却异常');
  assert.equal(calls.at(-1).model,'embed-b');
  await request('/api/delete',{id:doc.id,confirm:true});
  assert.ok((await send('如何处理边缘端冷却异常')).sources.every(source=>source.id!==doc.id));

  const north=await request('/api/documents/import',{confirm:true,source:'document-'+'b'.repeat(40)+'-001',
    title:'[文本] 北辰-配置.txt',body:'冷藏区失温时通知北辰值班组。'});
  await request('/api/documents/import',{confirm:true,source:'document-'+'c'.repeat(40)+'-001',
    title:'[文本] 云帆-配置.txt',body:'冷藏区失温时通知云帆值班组。'});
  await request('/api/documents/import',{confirm:true,source:'document-'+'d'.repeat(40)+'-001',
    title:'[文本] 联合会议.txt',body:'## 北辰项目\n恢复前检查温控。\n## 云帆项目\n冷藏区失温要联系供应商。'});
  await drain();
  const scoped=await send('北辰项目的边缘端冷却异常怎么处理？');
  assert.equal(scoped.retrievalStatus,'semantic');
  assert.deepEqual(scoped.sources.map(source=>source.id),[north.id]);
  assert.match(scoped.reply,/北辰值班组/u);
});

test('A configured cloud model gets the current turn only after approval, with independent source permission',async t=>{
  const {env,request,send}=setup(t);
  Object.assign(env,{TWIN_PERSONAL_OPENAI:true,OPENAI_API_KEY:'fixture-only',OPENAI_MODEL:'fixture-model'});
  const requests=[];
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  globalThis.fetch=async (url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    const input=JSON.parse(JSON.parse(init.body).input);
    requests.push(input);
    const source=input.reference_data.references?.[0]?.source;
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',
      content:[{type:'output_text',text:'测试云端回复'+(source?' [来源 '+source+']':'')}]}]});
  };
  const catalog=await request('/api/model-catalog');
  await request('/api/model-catalog',{action:'select',confirm:true,expectedRevision:catalog.revision,
    selected:{dialogue:catalog.entries.find(e=>e.provider==='hosted').id}});
  const source=await request('/api/import',{source:'inspection-guide',title:'巡检说明',body:'合成巡检窗口在周四下午。',raw_only:true});
  const ask=(useModel,useContext)=>request('/api/agent/chat',{id:crypto.randomUUID(),message:'巡检窗口',useModel,useContext});
  await send('巡检窗口');
  await ask(false,true);
  assert.equal(requests.length,0);
  await ask(true,false);
  assert.deepEqual(requests[0].reference_data.references,[]);
  const answer=await ask(true,true);
  assert.deepEqual(requests[1].reference_data.references.map(ref=>ref.source),[source.id]);
  assert.deepEqual(requests[1].reference_data.earlier_user_messages,[]);
  assert.equal(answer.answerModel.provider,'hosted');
});

test('Ordinary chat and files share project retrieval, an automatic Wiki and revocable graph proofs',async t=>{
  const {send,request,env,sqlite}=setup(t);
  const file=(tag,title,body,slot='001')=>request('/api/documents/import',{
    source:'document-'+tag.repeat(40)+'-'+slot,title,body,confirm:true
  });
  const a=await file('a','[文本] 北辰项目-上线方案.md',
    '北辰项目\n状态：灰度已完成\n网关最大重试次数为 3 次。\n风险：旧客户端需要重试。');
  const b=await file('b','[文本] 云帆项目-上线方案.md',
    '云帆项目\n状态：仍在测试\n网关最大重试次数为 9 次。\n日志保留周期为 7 天。');
  assert.deepEqual((await request('/api/personal-projects')).projects.map(x=>x.key).sort(),['云帆','北辰']);
  const mixed=await file('c','[文本] 联合会议.md',
    '## 北辰项目\n缓存有效期为 15 秒。\n## 云帆项目\n日志保留周期为 10 天。');
  const filenameOnly=await file('d','[文本] 北辰-部署.md','限流阈值为每分钟 80 次。');
  await send('北辰项目的同步方式已确认。');
  await send('补充：通知渠道是值班群。');

  const query=await send('北辰项目的最大重试次数是多少？');
  assert.equal(query.project.key,'北辰');
  assert.deepEqual(query.sources.map(source=>source.id),[a.id]);
  const follow=await send('那通知渠道呢？');
  assert.equal(follow.project.key,'北辰');
  assert.match(follow.reply,/通知渠道是值班群/u);
  assert.equal((await send('北辰项目的日志保留周期是多少？')).sources.length,0);
  assert.match((await send('北辰项目有哪些风险？')).reply,/旧客户端需要重试/u);
  assert.equal((await send('北辰项目和云帆项目的上线状态怎么样？')).sources.length,0);
  assert.match((await send('北辰的限流阈值是多少？')).reply,/每分钟 80 次/u);
  const summary=await send('北辰项目进度怎么样？');
  assert.match(summary.reply,/灰度已完成/u);
  assert.doesNotMatch(summary.reply,/仍在测试/u);
  assert.match((await send('云帆项目的日志保留周期是多少？')).reply,/10 天|7 天/u);
  const project=()=>request('/api/personal-projects?project='+encodeURIComponent('北辰'));
  assert.deepEqual((await request('/api/personal-projects')).projects.map(x=>x.key).sort(),['云帆','北辰']);
  const wiki=(await project()).project;
  assert.ok(wiki.points.some(x=>x.id===a.id&&x.line===2));
  assert.ok(wiki.points.some(x=>x.id===mixed.id&&x.line===2));
  assert.ok(!wiki.points.some(x=>x.id===b.id||x.id===mixed.id&&x.line>2));
  const edge=wiki.edges.find(x=>x.relation==='最大重试次数');
  assert.equal(edge.object,'3');
  assert.equal(edge.proof.line,3);
  assert.match((await request('/api/source/'+edge.proof.id)).body.split('\n')[2],/3 次/u);
  assert.ok((await request('/api/agent/state',{})).turns.some(x=>x.project?.key==='北辰'&&x.personalCitations?.[0].source===a.id));
  assert.deepEqual((await request('/api/personal-projects',undefined,'other-owner')).projects,[]);
  assert.equal((await request('/api/personal-projects?project=%E5%8C%97%E8%BE%B0',undefined,'other-owner')).missing,true);

  const update=await file('a','[文本] 北辰项目-上线方案.md',
    '北辰项目\n状态：已正式发布\n网关最大重试次数为 5 次。');
  assert.ok((await project()).project.points.some(x=>x.id===update.id&&x.excerpt.includes('正式发布')));
  assert.ok(!(await project()).project.edges.some(x=>x.proof.id===a.id));
  const old=await request('/api/source/'+query.id);
  assert.match(old.dialogue.reply,/原资料已不可用/u);
  await request('/api/delete',{id:update.id,confirm:true});
  assert.ok(!(await project()).project.edges.some(x=>x.proof.id===update.id));
  assert.equal((await send('北辰项目的最大重试次数是多少？')).sources.length,0);
  assert.ok((await project()).project.points.some(x=>x.id===filenameOnly.id));

  // Derived data can be reconstructed solely from the saved originals.
  sqlite.exec('DELETE FROM personal_project_sources');
  while(await runPersonalProjectsBatch(env,'fixture-owner')){}
  assert.ok((await project()).project.points.some(x=>x.id===mixed.id&&x.line===2));
  assert.ok(!(await project()).project.points.some(x=>x.id===a.id||x.id===update.id));
});

test('Project disagreements, owner corrections and withdrawal use the same evidence in chat, Wiki and graph',async t=>{
  const {send,request,sqlite,env}=setup(t);
  const file=(tag,body)=>request('/api/documents/import',{
    source:'document-'+tag.repeat(40)+'-001',title:'北辰项目-'+tag+'.txt',body,confirm:true
  });
  const view=async()=> (await request('/api/personal-projects?project='+encodeURIComponent('北辰'))).project;
  const a=await file('a','负责人：小陈\n网关最大重试次数为 3 次。\n风险：接口超时');
  const b=await file('b','负责人：小李\n网关重试上限为 5 次。\n风险：库存不足');
  await send('云帆项目的负责人是小陈。');
  const question='北辰项目的负责人是谁？';
  const conflict=await send(question);
  assert.match(conflict.reply,/不同说法/u);
  assert.deepEqual(conflict.sources.map(s=>s.id),[b.id,a.id]);
  const turn=(await request('/api/agent/state',{})).turns.at(-1);
  assert.deepEqual(turn.personalCitations,[{source:b.id,line:1},{source:a.id,line:1}]);
  assert.equal(turn.project.key,'北辰');
  assert.equal(turn.correction.prefix,'更正：北辰项目的负责人为');
  assert.deepEqual((await view()).conflicts.map(c=>c.relation).sort(),['最大重试次数','负责人']);
  assert.equal((await view()).edges.filter(e=>e.relation==='负责人'&&e.status==='conflict').length,2);
  assert.match((await send('那网关的最大重试次数呢？')).reply,/不同说法/u);
  assert.match((await send('整理北辰项目进展')).reply,/不同说法/u);
  assert.equal((await request('/api/personal-projects')).projects.some(x=>x.key==='整理北辰'),false);
  const correction=await send('更正：北辰项目的负责人是小王。');
  assert.match(correction.reply,/更正/u);
  const answer=await send(question);
  assert.match(answer.reply,/小王/u);
  assert.doesNotMatch(answer.reply,/小陈|小李|不同说法/u);
  assert.equal(answer.sources[0].line,2);
  assert.match((await send('云帆项目的负责人是谁？')).reply,/小陈/u);
  await send('更正：北辰项目的网关最大重试次数为 6 次。');
  assert.match((await send('北辰项目网关重试上限是多少？')).reply,/6 次/u);
  sqlite.exec('DELETE FROM personal_project_sources');
  while(await runPersonalProjectsBatch(env,'fixture-owner')){}
  const wiki=await view();
  assert.equal(wiki.conflicts.length,0);
  assert.equal(wiki.points.some(x=>/小陈|小李|[35] 次/u.test(x.excerpt)),false);
  assert.deepEqual(wiki.edges.filter(e=>e.relation==='负责人').map(e=>e.object),['小王']);
  assert.deepEqual(wiki.edges.filter(e=>e.relation==='最大重试次数').map(e=>e.object),['6']);
  assert.equal(wiki.edges.filter(e=>e.relation==='风险').length,2);
  await file('b','负责人：小赵');
  assert.match((await send(question)).reply,/不同说法/u);
  await request('/api/delete',{id:answer.sources[0].id,confirm:true});
  assert.doesNotMatch((await request('/api/source/'+answer.id)).dialogue.reply,/小王/u);
  assert.match((await send(question)).reply,/小陈/u);
  await request('/api/delete',{id:a.id,confirm:true});
  assert.equal((await view()).conflicts.length,0);
  assert.doesNotMatch((await request('/api/source/'+conflict.id)).dialogue.reply,/小陈|小李/u);
  assert.match((await send(question)).reply,/小赵/u);
});

test('Project values ignore requests, examples and quoted corrections and distinguish components from equivalent units',async t=>{
  const {request,send}=setup(t);
  const project=async()=> (await request('/api/personal-projects?project='+encodeURIComponent('北辰'))).project;
  const put=(key,body)=>request('/api/documents/import',{source:'document-'+key.repeat(40)+'-001',
    title:'北辰项目-'+key+'.txt',body,confirm:true});
  await put('a','网关缓存有效期为 1 分钟。\n网关最大重试次数为 3 次。\n负责人：小李\n上线时间：周五\n截止日期：周二');
  await put('b','网关缓存 TTL 为 60 秒。\n服务端最大重试次数为 9 次。\n~~~\n负责人：假数据\n~~~\n负责人：小李。');
  await send('北辰项目的负责人是谁');
  await send('假设北辰项目的负责人改为小王。');
  await send('引用：\n更正：北辰项目的负责人是小张。');
  await send('更正：北辰项目的负责人是小张吗？');
  await send('用证据核对 北辰项目的最大重试次数');
  assert.deepEqual((await project()).conflicts,[]);
  assert.match((await send('北辰项目谁负责？')).reply,/小李/u);
  assert.match((await send('北辰项目什么时候上线？')).reply,/周五/u);
  await put('c','上线时间：周六\n截止日期：周三');
  assert.match((await send('北辰项目哪天上线？')).reply,/不同说法/u);
  assert.match((await send('那截止日期呢？')).reply,/不同说法/u);
  assert.match((await send('北辰项目的上线时间改到周四。')).reply,/更正/u);
  assert.match((await send('北辰项目的上线时间是什么时候？')).reply,/周四/u);
  assert.deepEqual((await project()).conflicts.map(x=>x.relation),['截止日期']);
  await request('/api/governor/policy',{enabled:false,expected:0,confirm:true});
  assert.equal(await project(),undefined);
  assert.match((await send('北辰项目什么时候上线？')).reply,/暂停/u);
});

test('Even one file can disagree with itself. Conflicting evidence is not delegated to a model',async t=>{
  const {request,env,send}=setup(t);
  const file=await request('/api/documents/import',{source:'document-'+'a'.repeat(40)+'-001',
    title:'北辰项目-上线.txt',body:'负责人：小严\n负责人：小杨\n负责人：小严',confirm:true});
  let calls=0;
  env.TWIN_OLLAMA_RUNTIME={
    list:async()=>[{model:'chat-a',digest:'a'.repeat(64)}],probe:async()=>true,
    chat:async()=>{calls++;return '只采纳一个值。 [来源 '+file.id+']';}
  };
  const state=await request('/api/model-catalog');
  await request('/api/model-catalog',{action:'select',confirm:true,expectedRevision:state.revision,
    selected:{dialogue:state.entries.find(e=>e.type==='dialogue'&&e.model==='chat-a').id}});
  const answer=await send('北辰项目的负责人是谁？');
  assert.match(answer.reply,/不同说法/u);
  assert.deepEqual(answer.sources.map(e=>e.line),[1,2]);
  const id=crypto.randomUUID();
  for(let i=0;i<2;i++){
    const turn=await turnWithLocalReply({id,message:'北辰项目的负责人是谁？',confirmLocal:true,confirmLocalContext:true},{
      record:q=>request('/api/agent/chat',q),permit:q=>request('/api/agent/local-permit',q),
      runLocal:async()=>{calls++;return '不应执行';}
    });
    assert.equal(turn.localReply,null);
  }
  assert.equal(calls,0);
});

test('An indirect keyword or vector hit cannot choose one side of a project disagreement',async t=>{
  const {request,env,send}=setup(t);
  for(const [tag,body] of [['a','网关最大重试次数为 3 次。'],['b','网关重试上限为 5 次。']]){
    await request('/api/documents/import',{source:'document-'+tag.repeat(40)+'-001',
      title:'北辰项目-'+tag+'.txt',body,confirm:true});
  }
  assert.match((await send('北辰项目的网关最大重试次数到底是几次？')).reply,/不同说法/u);
  assert.match((await send('北辰项目的重试上限为 5 次？')).reply,/不同说法/u);
  env.TWIN_OLLAMA_RUNTIME={list:async()=>[{model:'embed',digest:'a'.repeat(64)}],probe:async()=>true,
    embed:async(_model,_digest,batch)=>batch.map(x=>/重试上限|失败后重新发送/u.test(x)?[1,0]:[0,1])};
  const state=await request('/api/model-catalog');
  await request('/api/model-catalog',{action:'select',confirm:true,expectedRevision:state.revision,
    selected:{embedding:state.entries.find(x=>x.type==='embedding').id}});
  while(await runPersonalVectorBatch(env,'fixture-owner')){}
  const semantic=await send('北辰项目的失败后重新发送规则？');
  assert.match(semantic.reply,/不同说法/u);
  assert.equal(semantic.sources.length,2);
  assert.equal((await request('/api/agent/state',{})).turns.at(-1).correction.prefix,'更正：北辰项目的网关最大重试次数为');
  assert.match((await send('北辰项目的网关最大重试次数以 5 次为准。')).reply,/更正/u);
  const after=await send('北辰项目的网关最大重试次数是多少？');
  assert.match(after.reply,/以 5 次为准/u);
  assert.equal(after.sources.length,1);
});

test('A project has one identity through aliases, renames, follow-ups, fact corrections, and old links',async t=>{
  const {send,request,env,sqlite}=setup(t);
  const project=async key=>(await request('/api/personal-projects?history=1&project='+encodeURIComponent(key))).project;
  const a=await request('/api/documents/import',{source:'document-'+'a'.repeat(40)+'-001',title:'北辰项目-部署.md',
    body:'北辰项目\n负责人：小陈\n网关最大重试次数为 3 次。',confirm:true});
  await send('北辰项目的上线时间是周五。');
  assert.match((await send('北辰项目也叫 Polaris')).reply,/设为/u);
  assert.match((await send('Polaris 的负责人是谁？')).reply,/小陈/u);
  assert.match((await send('把北辰项目改名为星河项目。')).reply,/已将/u);
  for(const spelling of ['星河','北辰','Polaris']){
    const answer=await send(spelling+'项目的负责人是谁？');
    assert.equal(answer.project.key,'星河');
    assert.equal(answer.sources[0].id,a.id);
    assert.equal((await project(spelling)).key,'星河');
  }
  assert.match((await send('那上线时间呢？')).reply,/周五/u);
  await send('更正：Polaris项目的负责人是小李。');
  assert.match((await send('北辰的负责人是谁？')).reply,/小李/u);
  const timeline=await send('星河项目的负责人怎么变的？');
  assert.match(timeline.reply,/小陈.*\n.*小李/u);
  assert.equal(timeline.sources.length,2);
  const saved=(await request('/api/agent/state',{})).turns.at(-1);
  assert.equal(saved.personalCitations.length,2);
  assert.equal(saved.project.key,'星河');
  assert.equal((await send('星河项目以前叫什么？')).sources.length,2);
  const view=await project('星河');
  assert.deepEqual(view.aliases,['北辰','Polaris']);
  assert.deepEqual(view.timeline.filter(x=>['alias','rename'].includes(x.kind)).map(x=>x.kind),['alias','rename']);
  assert.equal(view.edges.find(x=>x.relation==='负责人').object,'小李');
  assert.deepEqual((await request('/api/personal-projects')).projects.map(x=>x.label),['星河']);
  assert.deepEqual((await request('/api/personal-projects',undefined,'other-owner')).projects,[]);
  sqlite.exec('DELETE FROM personal_project_sources');
  while(await runPersonalProjectsBatch(env,'fixture-owner')){}
  assert.match((await send('星河项目的负责人是谁？')).reply,/小李/u);
});

test('Explicit comparisons keep conflicts, missing evidence and old source references separate',async t=>{
  const {send,request}=setup(t);
  const file=(id,name,person)=>request('/api/documents/import',{source:'document-'+id.repeat(40)+'-001',
    title:name+'项目-进展.txt',body:'负责人：'+person+'\n状态：已提交',confirm:true});
  const old=await file('a','北辰','甲方'),fly=await file('b','云帆','乙方');
  await file('c','北辰','丙方');
  const compare=await send('对比一下北辰和云帆项目的负责人。');
  assert.match(compare.reply,/「北辰」（待核对）.*丙方/u);
  assert.match(compare.reply,/「云帆」.*乙方/u);
  assert.equal(compare.sources.length,3);
  assert.equal((await request('/api/agent/state',{})).turns.at(-1).personalCitations.length,3);
  assert.match((await send('北辰项目改名为云帆项目')).reply,/未改动/u);
  await file('a','北辰','丁方');
  const history=await send('北辰项目负责人历史变化');
  assert.match(history.reply,/v1.*甲方/u);
  assert.match(history.reply,/v2.*丁方/u);
  assert.equal(history.sources[0].id,old.id);
  await request('/api/delete',{id:fly.id,confirm:true});
  assert.doesNotMatch((await request('/api/source/'+compare.id)).dialogue.reply,/乙方/u);
  await request('/api/delete',{id:old.id,confirm:true});
  assert.doesNotMatch((await request('/api/source/'+history.id)).dialogue.reply,/甲方|丁方/u);
});

test('Chat reclassification is anchored to one source, excludes other projects, and reverses on deletion',async t=>{
  const {send,request,sqlite}=setup(t);
  const file=(id,project,person)=>request('/api/documents/import',{source:'document-'+id.repeat(40)+'-001',
    title:'[TXT 原文] 进度.txt',body:'项目：'+project+'\n负责人：'+person,confirm:true});
  const a=await file('a','北辰','小陈'),b=await file('b','云帆','小王');
  assert.match((await send('把《进度.txt》归到海星项目')).reply,/同名/u);
  await send('假设北辰项目改名为游鱼项目');
  await send('北辰项目改名为游鱼项目吗？');
  await send('不用把来源 #'+a.id+' 归到海星项目');
  assert.equal(sqlite.prepare('SELECT count(*) n FROM personal_project_changes').get().n,0);
  const changed=await send('把来源 #'+a.id+' 归到海星项目');
  assert.match(changed.reply,/已将/u);
  assert.equal((await send('北辰项目负责人是谁？')).sources.length,0);
  assert.equal((await send('云帆项目负责人是谁？')).sources[0].id,b.id);
  assert.equal((await send('海星项目负责人是谁？')).sources[0].id,a.id);
  const timeline=await send('海星项目历史变化');
  assert.ok(timeline.sources.some(x=>x.id===a.id));
  assert.match(timeline.reply,/归属纠正/u);
  await request('/api/delete',{id:changed.id,confirm:true});
  assert.equal((await send('北辰项目负责人是谁？')).sources[0].id,a.id);
  assert.equal((await send('海星项目负责人是谁？')).sources.length,0);
  await send('项目：蓝桥\n截止日期：周三');
  assert.match((await send('把上一条原话归到云帆项目')).reply,/已将/u);
  assert.match((await send('云帆项目截止日期是什么？')).reply,/周三/u);
  await request('/api/governor/policy',{enabled:false,expected:0,confirm:true});
  await send('云帆项目改名为海星项目');
  assert.equal(sqlite.prepare("SELECT count(*) n FROM personal_project_changes WHERE kind='rename'").get().n,0);
});

test('Separate imported project names can be explicitly linked, compared on multiple fields, and unlinked',async t=>{
  const {send,request,sqlite}=setup(t);
  await send('北辰项目的负责人是小陈。');
  await send('启明项目的上线时间是周二。');
  await send('启明项目简称 QM');
  await send('云帆项目的负责人是小王。');
  await send('“把北辰项目改名为银河项目”');
  await send('不要把北辰项目改名为银河项目。');
  await send('北辰项目改名为什么？');
  await send('北辰项目的负责人改名为小胡。');
  await send('请问北辰项目改名为什么');
  await send('“把北辰项目改名为银河项目”。');
  assert.equal(sqlite.prepare('SELECT count(*) n FROM personal_project_changes').get().n,1);
  assert.match((await send('北辰项目也叫启明')).reply,/未改动/u);
  const same=await send('北辰项目和启明项目是同一个项目');
  assert.match(same.reply,/别名/u);
  assert.match((await send('QM 项目的负责人是谁？')).reply,/小陈/u);
  const report=await send('比较北辰和云帆项目的负责人和上线时间');
  assert.match(report.reply,/小陈/u);
  assert.match(report.reply,/小王/u);
  assert.match(report.reply,/周二/u);
  assert.match(report.reply,/「云帆」上线时间暂无匹配原文/u);
  assert.equal((await request('/api/agent/state',{})).turns.at(-1).report.rows.length,4);
  await request('/api/delete',{id:same.id,confirm:true});
  assert.equal((await send('北辰项目的上线时间是什么？')).sources.length,0);
  assert.match((await send('QM 项目的上线时间是什么？')).reply,/周二/u);
});

test('A brief reference moves the cited file, while a fresh upload wins over an older answer',async t=>{
  const {request,send}=setup(t);
  const add=(id,project,channel)=>request('/api/documents/import',{source:'document-'+id.repeat(40)+'-001',
    title:'[文本] 状态'+id+'.txt',body:'项目：'+project+'\n通知渠道：'+channel,confirm:true});
  const first=await add('a','北辰','电话');
  const second=await add('b','云帆','邮件');
  assert.equal((await send('北辰项目的通知渠道是什么？')).sources[0].id,first.id);
  assert.match((await send('这份资料其实属于海星项目')).reply,new RegExp('#'+first.id+' '));
  assert.equal((await send('海星项目的通知渠道怎么变的？')).sources[0].id,first.id);
  const third=await add('c','新月','短信');
  assert.match((await send('把刚才上传的文件归到启明项目')).reply,new RegExp('#'+third.id+' '));
  assert.equal((await send('云帆项目的通知渠道是什么？')).sources[0].id,second.id);
  assert.match((await send('对比云帆和启明的进度')).reply,/没有找到/u);
});

test('Chat compares all ordinary note revisions, pins both sides and keeps stated changes distinct from upload time',async t=>{
  const {request,send}=setup(t);
  const save=body=>request('/api/import',{source:'gateway-policy',title:'网关策略',body,raw_only:true});
  const a=await save('变更时间：2026年3月8日 14:30\n负责人：小陈\n保留条目\n下线旧通道\n结束');
  const b=await save('中间版本');
  const c=await save('变更时间：2026-03-09\n负责人：小王\n保留条目\n结束\n增加短信通知');
  const diff=await send('对比《网关策略》的 v1 和 v3');
  assert.match(diff.reply,/新增 1 · 删除 1 · 修改 2/u);
  assert.match(diff.reply,/修改前.*小陈/u);
  assert.match(diff.reply,/修改后.*小王/u);
  assert.match(diff.reply,/删除.*下线旧通道/u);
  assert.match(diff.reply,/新增.*增加短信通知/u);
  assert.match(diff.reply,/2026-03-08 14:30/u);
  assert.ok(diff.sources.some(row=>row.id===a.id&&row.line===4));
  assert.ok(diff.sources.some(row=>row.id===c.id&&row.line===5));
  assert.ok(!diff.sources.some(row=>row.id===b.id));
  const saved=(await request('/api/agent/state',{})).turns.at(-1);
  assert.deepEqual(saved.report.comparison,{from:a.id,to:c.id,total:4,shown:4});
  const detail=await request('/api/version-diff?from='+a.id+'&to='+c.id);
  assert.equal(detail.changes.length,4);
  assert.equal(detail.next,null);
  assert.match((await send('这版跟上版改了什么？')).reply,/v2 → v3/u);
  assert.match((await send('第二版的实际变更时间是什么时候？')).reply,/实际变更时间未知/u);
  const correction=await send('v2 实际变更时间是 2026年3月6日 08:30');
  assert.match(correction.reply,/你更正.*2026-03-06 08:30/u);
  assert.match((await send('v2 是什么时候修改的？')).reply,/2026-03-06 08:30/u);
  await request('/api/delete',{id:correction.id,confirm:true});
  assert.match((await send('v2 是什么时候修改的？')).reply,/实际变更时间未知/u);
  assert.match((await send('比较 v1 和 v7')).reply,/没有找到指定版本/u);
  assert.doesNotMatch((await send('对比《网关策略》v1 和 v3','someone')).reply,/小王|小陈/u);
  await request('/api/delete',{id:a.id,confirm:true});
  assert.doesNotMatch((await request('/api/source/'+diff.id)).dialogue.reply,/小王|小陈|短信通知/u);
});

test('Project history sorts dated evidence separately from imports and cites the exact time source',async t=>{
  const {request,send}=setup(t);
  const upload=body=>request('/api/import',{source:'timeline',title:'北辰项目',body:'项目：北辰\n'+body,raw_only:true});
  const a=await upload('变更日期：2026 年 5 月 3 日\n负责人：小吴');
  const b=await upload('修改时间：2026-03-07 17:30\n负责人：小王');
  await upload('截止日期：2026-03-01\n生效日期：2026-05-02\n负责人：小陈');
  const history=await send('北辰项目的负责人历史变化');
  assert.match(history.reply,/变更 2026-03-07 17:30 .*小王.*\n.*时间依据.*\n.*变更 2026-05-03 .*小吴/u);
  assert.match(history.reply,/入库 .*小陈/u);
  assert.ok(history.sources.some(x=>x.id===a.id&&x.line===2));
  assert.ok(history.sources.some(x=>x.id===b.id&&x.line===2));
  assert.ok((await request('/api/agent/state',{})).turns.at(-1).report);
  assert.match((await send('《北辰项目》v3 的实际变更时间是什么时候？')).reply,/实际变更时间未知 · 生效 2026-05-02/u);
  await send('v3 实际变更时间是 2026-02-29');
  assert.match((await send('v3 修改时间是什么？')).reply,/实际变更时间未知/u);
  const change=await send('v3 实际变更时间是 2026-01-02');
  assert.match(change.reply,/2026-01-02 · 生效 2026-05-02/u);
  const wiki=(await request('/api/personal-projects?history=1&project='+encodeURIComponent('北辰'))).project;
  assert.ok(wiki.timeline.some(row=>row.changed?.date==='2026-01-02'&&row.excerpt.includes('小陈')));
  const conflicted=await upload('变更时间：2026-03-01\n修订日期：2026-03-02\n负责人：小叶');
  assert.match((await send('这版是什么时候修改的？')).reply,/多个变更日期/u);
  await send('如果这版实际变更时间是 2026-01-03');
  assert.match((await send('来源 #'+conflicted.id+' 的修改时间是什么？')).reply,/多个变更日期/u);
});

test('A follow-up stays on the cited file, refuses ambiguous writes, and respects disabled access',async t=>{
  const {request,send,env,sqlite}=setup(t);
  const save=(title,source,body)=>request('/api/import',{title,source,body,raw_only:true});
  const a=await save('计划表','schedule','**最后修改时间：** 2026年4月12日\n初稿');
  const b=await save('计划表','schedule','第二稿');
  await save('预算表','cost','预算一');
  await save('预算表','cost','预算二');
  assert.match((await send('对比《计划表》v1 和 v2')).reply,/原文变更 2026-04-12/u);
  assert.match((await send('这版是2026年4月13日改的')).reply,/你更正.*2026-04-13/u);
  assert.equal(sqlite.prepare('SELECT source FROM personal_version_times').get().source,b.id);
  assert.match((await send('这版和上版有哪些修改？')).reply,/初稿/u);
  assert.match((await send('对比《不存在》v1 和 v2')).reply,/没有找到/u);
  assert.match((await send('v2 实际变更时间是 2026-04-15')).reply,/带上文件名/u);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM personal_version_times').get().n,1);
  const path='/api/version-diff?from='+a.id+'&to='+b.id;
  const get=owner=>worker.fetch(new Request('https://fixture.invalid'+path,{headers:{'oai-authenticated-user-id':owner}}),env);
  assert.equal((await get('someone')).status,404);
  await request('/api/governor/policy',{enabled:false,expected:0,confirm:true});
  assert.equal((await get('fixture-owner')).status,403);
  assert.match((await send('这版跟上版改了什么？')).reply,/暂停/u);
});
