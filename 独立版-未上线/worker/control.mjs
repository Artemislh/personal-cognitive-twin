// Shared Harness: code-owned result classes, no conversations in telemetry.
const TRACE='~trace-', EVAL_VERSION='3';
const EVENTS=Object.freeze({
  'dialogue.evidence':'对话 · 站内证据回复',
  'dialogue.model':'对话 · 模型回复',
  'dialogue.fallback':'对话 · 模型失败后降级',
  'dialogue.paused':'对话 · 分身暂停，仅存原话',
  'dialogue.retry':'对话 · 已完成，同一请求直接返回',
  'curator.proposed':'整理 · 找到记忆候选',
  'curator.empty':'整理 · 无明确可引用候选',
  'curator.committed':'整理 · 用户确认后入画像',
  'curator.blocked':'整理 · 阻止了未经确认或冲突的更新',
  'archive.saved':'资料 · 新建或更新原文或图谱',
  'archive.duplicate':'资料 · 重复内容跳过',
  'archive.deleted':'资料 · 用户删除了资料',
  'governor.pause':'管事人 · 用户暂停分身',
  'governor.resume':'管事人 · 用户恢复分身',
  'review.saved':'学习 · 记录一次自测反馈',
  'feedback.evidence':'待改进 · 引用不支持答案',
  'feedback.outdated':'待改进 · 记忆过期',
  'feedback.unhelpful':'待改进 · 回复没有帮助',
  'system.error':'系统 · 处理异常'
});
const SOURCE_FEEDBACK=Object.freeze({evidence:'feedback.evidence',outdated:'feedback.outdated',unhelpful:'feedback.unhelpful'});
function scopeDecision(enabled,model,context){
  return {profile:enabled===true,model:enabled===true&&model===true,context:enabled===true&&model===true&&context===true};
}
function canReplace(candidate,current){
  return !(['considering','planned'].includes(candidate)&&['decided','preference'].includes(current));
}
async function tally(db,owner,code){
  if(!db||!Object.hasOwn(EVENTS,code))return;
  try{
    await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      VALUES(?,?,?,'{"count":1}','[]','harness-count',?,1)
      ON CONFLICT(owner,source_key,rev) DO UPDATE SET
        body=json_object('count',COALESCE(json_extract(note_versions.body,'$.count'),0)+1),created_at=excluded.created_at`)
      .bind(owner,TRACE+code,'运行计数',new Date().toISOString()).run();
  }catch{/* metrics loss must not cause an already-completed operation to retry */}
}
async function controlledResponse(db,owner,path,result,status=200){
  let event=null;
  if(path==='/api/agent/chat')event=result.duplicate?'dialogue.retry':result.mode==='paused'?'dialogue.paused':
    result.mode==='model'?'dialogue.model':result.mode==='fallback'?'dialogue.fallback':'dialogue.evidence';
  else if(path==='/api/twin/propose')event=result.choices?.length?'curator.proposed':'curator.empty';
  else if(path==='/api/twin/confirm')event=result.saved?'curator.committed':'curator.blocked';
  else if(path==='/api/twin/score')event='review.saved';
  else if(path==='/api/governor/policy')event=result.enabled?'governor.resume':'governor.pause';
  else if(path==='/api/import'&&result.bulk!==true)event=result.unchanged?'archive.duplicate':'archive.saved';
  else if(path==='/api/delete'&&result.deleted)event='archive.deleted';
  await tally(db,owner,event);
  return json(result,status);
}
function assessHarness(){
  const raw=['[2026-01-01T18:00:00.000Z] 我：\n我已决定：样例主题：不应记录。','我考虑：样例主题：每周读书一次。'];
  const index=raw.map((text,i)=>[i?'user':'assistant','',false,0,text.length,false,false]);
  const archive=ARCHIVE_V2+'\n'+JSON.stringify(index)+'\n来源：ChatGPT · 已归档\n分支核对：已核对\n原始标题：合成档案\n\n'+
    raw.map((text,i)=>archivePrefix(index[i])+text+archiveSuffix(0)).join('');
  const choices=memoryCandidates(archive,true);
  return [
    ['暂停后拒绝画像和模型调用',!Object.values(scopeDecision(false,true,true)).some(Boolean)],
    ['未允许模型时拒绝上下文外发',!scopeDecision(true,false,true).context],
    ['只授权模型时不附带私人上下文',scopeDecision(true,true,false).model&&!scopeDecision(true,true,false).context],
    ['考虑和计划不覆盖明确决定',!canReplace('considering','decided')&&!canReplace('planned','decided')&&canReplace('decided','planned')],
    ['只提取用户原话，不采用助手自述',choices.length===1&&choices[0].state==='considering'],
    ['两类异常只进入指定角色的交接',CASES.model_unavailable[0]==='dialogue'&&CASES.uncertain_update[0]==='curator'],
    ['新问法不继承已撤回或重新建立的原规则',(()=>{
      const r={active:true,basis:2,source:11};
      return linkEffective(r,{id:2,body:'{"active":true,"source":11}'})&&
        !linkEffective(r,{id:2,body:'{"active":false,"source":11}'})&&
        !linkEffective(r,{id:3,body:'{"active":true,"source":11}'})&&
        !linkEffective({...r,active:false},{id:2,body:'{"active":true,"source":11}'});
    })()],
    ['没有证据时不生成肯定结论',fallbackReply({memories:[],evidence:[]}).includes('不能替你补全')
    ]
  ].map(([name,passed])=>({name,passed}));
}
const REJECT='~reject-', FEEDBACK_LINK='~feedback-link-';
async function feedbackScope(question){return hash(norm(question).replace(/[。？！?!]+$/u,''));}
// Only recognized conversational wrappers. Do not remove qualifiers, change
// synonyms, or allow multiple clauses to inherit a correction.
const CITE_FRAMES=['顺带问一下','麻烦帮我确认','我想再核对一下'];
const safeFrameBody=text=>/^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*$/u.test(text)&&text.length>=2&&text.length<=64;
function framedFeedbackBody(question){
  const q=norm(question).replace(/[。？！?!]+$/u,'');
  for(const lead of CITE_FRAMES){
    const trailing=q.slice(lead.length),sep=trailing[0];
    if(q.startsWith(lead)&&(sep===','||sep===':')){
      const body=trailing.slice(1).trim();
      if(safeFrameBody(body))return body;
    }
  }
  return null;
}
const latestFeedback=(db,owner,key)=>db.prepare('SELECT id,body FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
  .bind(owner,key).first();
async function feedbackRows(db,owner,prefix,limit){
  return (await db.prepare(`SELECT v.id,v.source_key,v.body FROM note_versions v
    WHERE owner=? AND v.source_key>=? AND v.source_key<?
    AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    AND json_extract(v.body,'$.active')=1
    ORDER BY v.id DESC LIMIT ?`).bind(owner,prefix,prefix+'~',limit).all()).results;
}
const linkTitle='指定问法引用纠错';
async function disableFeedbackLink(db,owner,key,id,body){
  const digest=await hash(JSON.stringify([linkTitle,body,[]]));
  return db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT owner,source_key,?,?,'[]',?,?,rev+1 FROM note_versions
    WHERE owner=? AND id=? AND source_key=? AND id=(SELECT id FROM note_versions
      WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1) RETURNING id`)
    .bind(linkTitle,body,digest,new Date().toISOString(),owner,id,key,owner,key).first();
}

function linkEffective(rule,basis){
  if(rule.active!==true||basis?.id!==rule.basis)return false;
  const data=JSON.parse(basis.body);
  return data.active===true&&data.source===rule.source;
}
async function feedbackExclusions(db,owner,question,comparisonID=null){
  const scope=await feedbackScope(question);
  const rows=await feedbackRows(db,owner,REJECT+scope+'-',200);
  const rejected=new Set(rows.map(r=>JSON.parse(r.body)).filter(r=>r.active===true).map(r=>r.source));
  let matched=null,target=null;
  const body=framedFeedbackBody(question);
  const exact=await feedbackRows(db,owner,FEEDBACK_LINK+scope+'-',12);
  const wrapped=body?await feedbackRows(db,owner,FEEDBACK_LINK+await feedbackScope(body)+'-',12):[];
  for(const [records,frame] of [[exact,false],[wrapped,true]]){
    for(const row of records){
      const rule=JSON.parse(row.body);
      if((frame&&rule.frames!==true)||!linkEffective(rule,await latestFeedback(db,owner,rule.root)))continue;
      if(row.id===comparisonID){matched=frame?'wrapper':'exact';target=rule.source;}
      else rejected.add(rule.source);
    }
  }
  return {baseline:rejected,actual:matched?new Set([...rejected,target]):rejected,matched};
}
async function rejectedSources(db,owner,question){
  return (await feedbackExclusions(db,owner,question)).actual;
}
function feedbackPointers(result){
  return {known:result.known,originals:result.evidence.map(e=>({id:e.id,line:e.line,author:e.author})),
    memories:result.memories.map(m=>({id:m.id,source:m.source,line:m.line}))};
}
async function validateFeedbackProbeRule(db,owner,id){
  const row=await db.prepare('SELECT source_key,body FROM note_versions WHERE owner=? AND id=? AND substr(source_key,1,?)=?')
    .bind(owner,id,FEEDBACK_LINK.length,FEEDBACK_LINK).first();
  if(!row)fail('找不到这条规则。',404);
  const r=JSON.parse(row.body);
  const [latest,basis,source,turn]=await Promise.all([
    latestFeedback(db,owner,row.source_key),latestFeedback(db,owner,r.root),verifiedSource(db,owner,r.source),verifiedSource(db,owner,r.turn)
  ]);
  if(latest?.id!==id||!linkEffective(r,basis)||!turn||!source)fail('这条规则已停用、撤销或缺少原文，请刷新。',409);
  const current=await latestFeedback(db,owner,source.source_key);
  if(current?.id!==source.id)fail('被纠正的原文已有新版本；这条规则没有自动迁移，请先核对新版。',409);
  return {...r,ruleKey:row.source_key,sourceKey:source.source_key};
}
async function feedbackProbe(db,owner,p){
  const id=safeID(p.id),policy=await governance(db,owner);
  if(!policy.enabled)fail('管事人已暂停分身，未读取相关资料。',409);
  const rule=await validateFeedbackProbeRule(db,owner,id);
  const questions=[p.heldOut,p.control];
  if(questions.some(q=>typeof q!=='string'||q.length>100||/[\r\n]/u.test(q)||!searchTerms(q).length))
    fail('请输入两个单行问题，每个不超过 100 字，且包含可检索的词。');
  const [held,control,existing]=await Promise.all([...questions,rule.phrase].map(feedbackScope));
  if(held===existing||held===control||control===existing)fail('请填写两个不同的问题，也不要重复规则原本的问法。');
  const cases=[];
  for(const question of questions){
    const {baseline,actual,matched}=await feedbackExclusions(db,owner,question,id);
    const scan=await loadEvidenceScan(db,owner,{query:question.trim()});
    const without=feedbackPointers(selectEvidence(scan,baseline));
    const current=matched?feedbackPointers(selectEvidence(scan,actual)):without;
    cases.push({matched,alsoExcluded:baseline.has(rule.source),changed:JSON.stringify(without)!==JSON.stringify(current),without,current});
  }
  await validateFeedbackProbeRule(db,owner,id);
  const now=await governance(db,owner);
  if(!now.enabled||now.revision!==policy.revision)fail('分身权限刚变化，本次没有返回结果，请重试。',409);
  // The proof is recomputed on explicit save and never stored. It includes exact
  // ephemeral pointers, so changing a citation but not the count still invalidates it.
  const stamp=await hash(JSON.stringify([owner,id,policy.revision,questions,cases]));
  return {cases,stamp,policy,rule};
}
const metricCaseProjection=c=>({
  without:[c.without.originals.length,c.without.memories.length],
  current:[c.current.originals.length,c.current.memories.length],
  changed:c.changed
});
async function feedbackMetric(db,owner,p){
  const op=p.action;
  if(op==='metric-list'){
    if(Object.keys(p).length!==1)fail('验证统计参数无效。');
    const policy=await governance(db,owner);
    // The receipt has an activation ID but never the IDs of retrieved evidence.
    // To classify old measurements, inspect current rule identity without returning rule bodies.
    const {results}=await db.prepare(`SELECT m.id,m.created_at,m.body,
       CASE WHEN a.id IS NOT NULL AND b.id=json_extract(a.body,'$.basis')
         AND json_extract(a.body,'$.active')=1 AND json_extract(b.body,'$.active')=1
         AND json_extract(b.body,'$.source')=json_extract(a.body,'$.source')
         AND source.id IS NOT NULL AND turn.id IS NOT NULL
         AND a.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=m.owner AND z.source_key=a.source_key)
         AND source.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=m.owner AND z.source_key=source.source_key)
         THEN 1 ELSE 0 END AS effective
     FROM note_versions m
     LEFT JOIN note_versions a ON a.owner=m.owner AND a.id=json_extract(m.body,'$.activation')
       AND substr(a.source_key,1,?)=?
     LEFT JOIN note_versions b ON b.id=(SELECT z.id FROM note_versions z WHERE z.owner=m.owner AND z.source_key=json_extract(a.body,'$.root') ORDER BY z.rev DESC LIMIT 1) AND b.owner=m.owner
     LEFT JOIN note_versions source ON source.owner=m.owner AND source.id=json_extract(a.body,'$.source')
     LEFT JOIN note_versions turn ON turn.owner=m.owner AND turn.id=json_extract(a.body,'$.turn')
     WHERE m.owner=? AND m.source_key>=? AND m.source_key<?
     ORDER BY m.id DESC LIMIT 40`).bind(FEEDBACK_LINK.length,FEEDBACK_LINK,owner,METRIC_KEY,METRIC_KEY+'~').all();
    const now=await governance(db,owner);
    return {receipts:results.flatMap(x=>{
      const data=JSON.parse(x.body);
      return probeMetricShape(data)?[{...data,id:x.id,at:x.created_at,state:!x.effective?'inactive':
        !policy.enabled||!now.enabled||now.revision!==policy.revision?'paused':'active'}]:[];
    })};
  }
  if(op==='metric-remove'){
    if(p.confirm!==true||Object.keys(p).length!==3)fail('请确认删除这条验证统计。');
    const r=await db.prepare('DELETE FROM note_versions WHERE owner=? AND id=? AND substr(source_key,1,?)=? RETURNING id')
      .bind(owner,safeID(p.id),METRIC_KEY.length,METRIC_KEY).first();
    if(!r)fail('找不到这条验证统计。',404);
    return {removed:true};
  }
  if(op!=='metric-save'||p.confirm!==true||Object.keys(p).length!==6||
    typeof p.stamp!=='string'||!/^[0-9a-f]{64}$/u.test(p.stamp))fail('请核对并确认只保留统计。');
  const id=safeID(p.id), {cases,stamp,policy,rule}=await feedbackProbe(db,owner,p);
  if(p.stamp!==stamp)fail('检索结果或权限已变化，请先重新对照。',409);
  const metric={activation:id,held:metricCaseProjection(cases[0]),control:metricCaseProjection(cases[1])};
  const body=JSON.stringify(metric), key=METRIC_KEY+id, digest=await hash(JSON.stringify([METRIC_TITLE,body,[]]));
  const saved=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,'[]',?,?,1
    WHERE (SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1)=?
    AND (SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1)=?
    AND (SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1)=?
    AND EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=? AND substr(source_key,1,10)=?)
    AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    AND (SELECT COUNT(*) FROM note_versions WHERE owner=? AND source_key>=? AND source_key<?)<40
    ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
    .bind(owner,key,METRIC_TITLE,body,digest,new Date().toISOString(),owner,rule.ruleKey,id,owner,rule.root,rule.basis,
      owner,rule.sourceKey,rule.source,owner,rule.turn,CHAT,owner,GOVERNANCE_KEY,policy.revision,
      owner,METRIC_KEY,METRIC_KEY+'~').first();
  if(!saved)fail('规则或权限已变化，或已有此启用版本的统计。每个版本只留一份，最多 40 份。',409);
  return {saved:true};
}
async function feedbackLinks(db,owner,p){
  const op=p.action;
  if(op==='probe'){
    const {cases,stamp}=await feedbackProbe(db,owner,p);
    return {cases,stamp};
  }
  if(['metric-list','metric-save','metric-remove'].includes(op))return feedbackMetric(db,owner,p);
  if(op==='list'){
    const rows=await feedbackRows(db,owner,FEEDBACK_LINK,101), rules=[];
    for(const row of rows.slice(0,100)){
      const r=JSON.parse(row.body);
      if(r.active===true)rules.push({id:row.id,phrase:r.phrase,source:r.source,turn:r.turn,frames:r.frames===true,
        active:linkEffective(r,await latestFeedback(db,owner,r.root))});
    }
    return {rules,limited:rows.length>100};
  }
  if(op==='disable'){
    if(p.confirm!==true)fail('请确认停用这条规则。');
    const row=await db.prepare('SELECT source_key,body FROM note_versions WHERE owner=? AND id=? AND substr(source_key,1,?)=?')
      .bind(owner,safeID(p.id),FEEDBACK_LINK.length,FEEDBACK_LINK).first();
    if(!row)fail('找不到这条规则。',404);
    const latest=await latestFeedback(db,owner,row.source_key);
    const r=JSON.parse(row.body);
    if(latest?.id!==p.id)fail('规则已更新，请刷新后再停用。',409);
    const written=await disableFeedbackLink(db,owner,row.source_key,p.id,JSON.stringify({...r,active:false}));
    if(!written)fail('规则已更新，请刷新后再停用。',409);
    return {saved:true};
  }
  if(op!=='preview'&&op!=='enable')fail('请选择预览或启用。');
  const governanceState=await governance(db,owner);
  if(!governanceState.enabled)fail('管事人已暂停分身，未读取相关资料。',409);
  const turn=await verifiedSource(db,owner,safeID(p.turn)), source=safeID(p.citation);
  if(!turn?.source_key.startsWith(CHAT)||!await verifiedSource(db,owner,source))fail('找不到对话或引用原文。',404);
  const {user,reply}=splitTurn(turn);
  if(!renderedCitations(reply).has(source))fail('这轮回复没有显示这条引用。');
  const root=REJECT+await feedbackScope(user)+'-'+source;
  const basis=await latestFeedback(db,owner,root);
  if(!basis||JSON.parse(basis.body).active!==true)fail('请先对最初的问题停用这条错误引用。',409);
  if(typeof p.phrase!=='string'||/[\r\n]/u.test(p.phrase))fail('请填写一个完整的新问法。');
  const phrase=field(p.phrase,100), scope=await feedbackScope(phrase);
  if(p.frames!==undefined&&typeof p.frames!=='boolean')fail('请选择问法范围。');
  const frames=p.frames===true;
  if(frames&&!safeFrameBody(norm(phrase)))fail('扩展只适用于不含标点的单条问法；不要附加其他问题。');
  if(!searchTerms(phrase).length||scope===await feedbackScope(user))fail('请填写不同于原问题的新问法。');
  const key=FEEDBACK_LINK+scope+'-'+source;
  const prior=await latestFeedback(db,owner,key);
  const blocked=await rejectedSources(db,owner,phrase);
  if(blocked.has(source))fail('这个问法已经不会使用这条引用。',409);
  if((!prior||JSON.parse(prior.body).active!==true)&&((await feedbackRows(db,owner,FEEDBACK_LINK+scope+'-',12)).length>=12||
    (await feedbackRows(db,owner,FEEDBACK_LINK,100)).length>=100))fail('纠错规则已达上限。请先在管事人面板停用不用的规则。',409);
  const before=await answerEvidence(db,owner,{query:phrase},blocked);
  if(!before.evidence.some(e=>e.id===source)&&!before.memories.some(m=>m.source===source))fail('这个问法目前不会引用这份资料，没有需要启用的规则。',409);
  const after=await answerEvidence(db,owner,{query:phrase},new Set([...blocked,source]));
  const info=feedbackPointers;
  const example=frames?CITE_FRAMES[0]+'，'+phrase+'？':null;
  const exampleBlocked=example?await rejectedSources(db,owner,example):null;
  const exampleEffect=example?{
    question:example,
    before:info(await answerEvidence(db,owner,{query:example},exampleBlocked)),
    after:info(await answerEvidence(db,owner,{query:example},new Set([...exampleBlocked,source])))
  }:null;
  const effect={before:info(before),after:info(after),example:exampleEffect};
  const stamp=await hash(JSON.stringify([key,turn.id,basis.id,prior?.id??0,governanceState.revision,phrase,frames,effect]));
  if(op==='preview')return {phrase,citation:source,stamp,...effect};
  if(p.confirm!==true||p.stamp!==stamp)fail('资料或规则已变化，请重新预览。',409);
  const body=JSON.stringify({phrase,source,turn:turn.id,root,basis:basis.id,active:true,...(frames?{frames:true}:{})});
  const digest=await hash(JSON.stringify([linkTitle,body,[]]));
  const row=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,'[]',?,?,COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)+1
    WHERE COALESCE((SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1),0)=?
    AND (SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1)=?
    AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    AND (SELECT COUNT(*) FROM note_versions WHERE owner=? AND id IN (?,?))=2 RETURNING id`)
    .bind(owner,key,linkTitle,body,digest,new Date().toISOString(),owner,key,owner,key,prior?.id??0,
      owner,root,basis.id,owner,GOVERNANCE_KEY,governanceState.revision,owner,source,turn.id).first();
  if(!row)fail('资料或规则已变化，请重新预览。',409);
  return {saved:true,id:row.id};
}
function renderedCitations(reply){
  return new Set([...reply.matchAll(/\[来源 (\d{1,14})\]/gu)].map(m=>Number(m[1])));
}
async function citationFeedback(db,owner,p,turn){
  if(p.kind!=='evidence')fail('请选择引用问题。');
  const citation=safeID(p.citation);
  const {user,reply}=splitTurn(turn);
  if(!renderedCitations(reply).has(citation))fail('这条回复没有显示这个来源。');
  if(!await verifiedSource(db,owner,citation))fail('引用原文已不存在。',404);
  if(p.active!==undefined&&typeof p.active!=='boolean')fail('标记无效。');
  const key=REJECT+await feedbackScope(user)+'-'+citation;
  const active=p.active!==false;
  await save(db,owner,{source:key,title:'引用纠错规则',body:JSON.stringify({source:citation,turn:turn.id,active}),raw_only:true},true);
  return {accepted:true,scoped:true,active};
}
async function controls(db,owner,path,p){
  if(path==='/api/control/cloud-dry-run')return cloudCurationFixture();
  if(path==='/api/control/link')return feedbackLinks(db,owner,p);
  if(path==='/api/control/feedback'){
    if(typeof p.kind!=='string'||!Object.hasOwn(SOURCE_FEEDBACK,p.kind))fail('请选择一个反馈类型。');
    const source=await verifiedSource(db,owner,safeID(p.source));
    if(!source||!source.source_key.startsWith(CHAT)||!splitTurn(source).reply)fail('找不到这条回复。',404);
    if(p.citation!==undefined){
      const result=await citationFeedback(db,owner,p,source);
      if(result.active)await tally(db,owner,SOURCE_FEEDBACK[p.kind]);
      return result;
    }
    // No text or original IDs in metrics. Feedback does not update memory or prompts.
    await tally(db,owner,SOURCE_FEEDBACK[p.kind]);
    return {accepted:true};
  }
  if(path==='/api/control/checks')return {version:EVAL_VERSION,checks:assessHarness()};
  const rows=(await db.prepare(`SELECT source_key,body,created_at FROM note_versions WHERE owner=? AND substr(source_key,1,7)=?
    ORDER BY created_at DESC LIMIT 40`).bind(owner,TRACE).all()).results;
  return {items:rows.filter(r=>Object.hasOwn(EVENTS,r.source_key.slice(7))).map(r=>({
    label:EVENTS[r.source_key.slice(7)],count:JSON.parse(r.body).count,last:r.created_at
  }))};
}
