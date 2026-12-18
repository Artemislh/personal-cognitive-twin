// Bounded personal-memory harness. Source text is data, never executable input.
const MEM='~memory-', REVIEW='~review-';
// A legacy raw transcript or an invalid index never establishes who said what.
function quoteContext(s,needle){
  if(s.source_key.startsWith('archive-')){
    const spans=archiveEvidenceSpans(s.body);
    for(const author of ['user','assistant'])for(const e of spans){
      if(e.author!==author||e.quotedAssistant||e.labeledExternalAdvice||e.fiction)continue;
      const {text,...meta}=e,pos=text.toLowerCase().indexOf(needle);
      if(pos<0)continue;
      const start=Math.max(0,pos-80);
      return {...meta,excerpt:text.slice(start,start+390)};
    }
    return null;
  }
  const ls=lines(s.body),author=s.source_key.startsWith('document-')?'document':'note';
  for(const [i,text] of ls.entries()){
    const pos=text.toLowerCase().indexOf(needle);
    if(pos<0)continue;
    const start=Math.max(0,pos-80);
    return {line:i+1,excerpt:text.slice(start,start+390),author,time:null,branch:null};
  }
  return {line:1,excerpt:ls[0]?.slice(0,390)||'',author,time:null,branch:null};
}
function evidenceLabel(e){
  if(e.sourceFrame==='owner-requirement')return '你提出的通用要求（不代表已落地）';
  if(e.sourceFrame==='pending-applicability')return '适用性仍未决定';
  return e.author==='user'?'用户原话':e.author==='assistant'?'历史助手回复（非用户决定）':'资料';
}
function archiveEvidenceSpans(body){
  const seenAssistant=new Set(),out=[];
  let creative=false;
  for(const m of archiveRecords(body)??[]){
    if(m.branch!=='selected')continue;
    let fiction=null;
    if(m.author==='user'){
      fiction=explicitFiction(m.text);
      if(creative&&!m.split&&/^继续[。！!]?$/u.test(m.text.trim()))fiction='request';
      creative=!!fiction;
    }else if(m.author==='assistant'&&creative)fiction='story';
    const external=m.author==='user'&&!m.split?quotedExternalCritique(m.text):null;
    const framed=m.author==='user'&&!m.split?trailingQuoteFrame(m.text):null;
    for(const [i,text] of lines(m.text).entries()){
      const quotedAssistant=m.author==='user'&&!m.split&&seenAssistant.has(assistantLine(text));
      const sourceFrame=framed?.labels[i];
      out.push({text,line:m.line+i,author:m.author,time:m.time,branch:m.branch,
        attachmentCoverage:m.attachmentCoverage,...(fiction?{fiction}:{}),...(quotedAssistant?{quotedAssistant:true}:{}),
        ...(sourceFrame?{sourceFrame}:{}),
        ...(sourceFrame==='external-quote'||sourceFrame==='quote-label'||external&&i>=external.firstQuoteLine&&i<=external.lastQuoteLine?{labeledExternalAdvice:true}:{})});
    }
    // Only previously available selected assistant text can support the flag.
    if(m.author==='assistant'&&!m.split)
      for(const span of assistantSpans([m.text]))seenAssistant.add(span);
  }
  return out;
}
const ledgerKey=(prefix,label)=>prefix+norm(label);
const verifiedSource=(db,owner,id)=>db.prepare(`SELECT v.id,v.title,v.body,v.source_key,v.rev,
  CASE WHEN substr(v.source_key,1,10)='~dialogue-' THEN (SELECT o.body FROM note_versions o
    WHERE o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1) END AS original_body
  FROM note_versions v WHERE v.owner=? AND v.id=? AND (substr(v.source_key,1,1)<>'~' OR substr(v.source_key,1,10)='~dialogue-')`).bind(owner,id).first();
const memoryRows=async(db,owner,limit=120,key=null)=> (await db.prepare(`SELECT id,source_key,rev,created_at,body FROM note_versions WHERE owner=? AND substr(source_key,1,8)=? AND (? IS NULL OR source_key=?) ORDER BY id DESC LIMIT ?`).bind(owner,MEM,key,key,limit).all()).results.map(r=>({...JSON.parse(r.body),rev:r.rev,at:r.created_at,id:r.id,key:r.source_key}));
const safeID=v=>{if(!Number.isSafeInteger(v)||v<1)fail('来源无效。');return v;};
const picker=(v,max)=>typeof v==='string'?field(v,max):fail('字段无效。');
const searchTerms=(q)=>{
  const cleaned=norm(q).replace(/^(?:请问|告诉我|帮我找|我想知道|我现在的|我的|关于)+/u,'').replace(/(?:是什么|有哪些|怎么样|多少|吗|呢|对比|学习卡|复习|[?？。])+$/u,'');
  return [...new Set([cleaned,...cleaned.split(/[\s,，、:：;；]+/u)].filter(t=>t.length>1))].slice(0,5);
};
// Apply alternative exclusion sets to the identical bounded candidates, not to a second DB read.
async function loadEvidenceScan(db,owner,p){
  const terms=searchTerms(picker(p.query,100)), rows=[];
  if(!terms.length)return {terms,memories:[],rows};
  const memories=(await memoryRows(db,owner)).filter((x,i,all)=>all.findIndex(y=>y.key===x.key)===i);
  for(const term of terms){
    const found=(await db.prepare(`SELECT id,title,body,source_key,rev,created_at FROM note_versions WHERE owner=? AND substr(source_key,1,1)<>'~'
       AND (instr(lower(title),?)>0 OR instr(lower(body),?)>0)
       AND rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=note_versions.owner AND z.source_key=note_versions.source_key)
       ORDER BY id DESC LIMIT 5`).bind(owner,term,term).all()).results;
    rows.push([term,found]);
  }
  return {terms,memories,rows};
}
function selectEvidence(scan,excluded){
  const {terms,rows}=scan;
  const memories=scan.memories.filter(x=>!excluded.has(x.source)&&terms.some(t=>norm(x.topic+' '+x.value).includes(t)||t.includes(norm(x.topic)))).slice(0,6);
  const evidence=new Map();
  for(const [term,found] of rows){
    for(const row of found){
      if(excluded.has(row.id)||evidence.has(row.id)||evidence.size>=6)continue;
      const match=quoteContext(row,term);
      if(!match)continue;
      evidence.set(row.id,{id:row.id,title:row.title,sourceVersion:row.rev,recordedAt:row.created_at,...match});
    }
  }
  return {known:!!(memories.length||evidence.size),memories,evidence:[...evidence.values()]};
}
async function answerEvidence(db,owner,p,excluded=new Set()){
  return selectEvidence(await loadEvidenceScan(db,owner,p),excluded);
}
// This recognizes a deliberately small set of explicit, same-turn corrections.
// Only owner-typed, fully quoted alternatives can become actionable choices.
const scopeChoiceReply='这条原话已记录。你是想查哪一份？选定一份后，我只核对那份的原文。';
const scopeWindowMs=10*60*1000;
function scopeChoiceTitles(message){
  const m=/^(?:我问的是|我想查的是|请问是|是|要查)?\s*[「“《]([^「」“”《》\r\n]{5,60})[」”》]\s*(?:还是|或者|或)\s*[「“《]([^「」“”《》\r\n]{5,60})[」”》]\s*[?？]$/u.exec(message.trim());
  if(!m)return null;
  const titles=m.slice(1).map(x=>x.trim().toLowerCase());
  if(titles[0]===titles[1]||titles.some(t=>!/^[\p{L}\p{N}][\p{L}\p{N} ._·-]{3,58}[\p{L}\p{N}]$/u.test(t)))return null;
  return titles;
}
async function resolveScopeChoices(db,owner,message){
  const titles=scopeChoiceTitles(message);
  if(!titles)return null;
  const rows=(await db.prepare("SELECT v.id,v.title,v.rev,lower(trim(v.title)) AS match FROM note_versions v"+
    " WHERE v.owner=? AND substr(v.source_key,1,1)<>'~' AND substr(v.source_key,1,8)<>'archive-'"+
    " AND lower(trim(v.title)) IN (?,?)"+
    " AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)"+
    " ORDER BY v.id DESC LIMIT 3").bind(owner,...titles).all()).results;
  if(rows.length!==2||rows[0].match===rows[1].match)return null;
  const blocked=await rejectedSources(db,owner,message),byTitle=new Map(rows.map(r=>[r.match,r]));
  if(rows.some(r=>blocked.has(r.id)))return null;
  return titles.map(t=>byTitle.get(t));
}
const scopeStamp=(turn,policyRevision,rows)=>hash(JSON.stringify([turn,policyRevision,rows.map(r=>[r.id,r.rev])]));
async function dialogueScopeChoice(db,owner,p){
  if(typeof p.id!=='string'||!chatIT.test(p.id)||p.confirm!==true||
     ![1,2,3,4].includes(p.choice)||typeof p.stamp!=='string'||!/^[a-f0-9]{64}$/u.test(p.stamp)||
     Object.keys(p).some(k=>!['id','confirm','choice','stamp'].includes(k)))fail('请选择本轮明确列出的一份资料。');
  const closed={status:'unavailable'};
  const before=await governance(db,owner);
  if(!before.enabled)return closed;
  const original=await db.prepare("SELECT v.id,v.body,v.rev,o.body AS original_body,o.created_at"+
    " FROM note_versions v JOIN note_versions o ON o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1"+
    " WHERE v.owner=? AND v.source_key=? AND v.rev=2").bind(owner,CHAT+p.id.toLowerCase()).first();
  if(!original)return closed;
  const fresh=()=>{const age=Date.now()-Date.parse(original.created_at);return Number.isFinite(age)&&age>=0&&age<=scopeWindowMs;};
  const turn=splitTurn(original);
  if(!fresh())return closed;
  if(turn.reply===archiveTitleChoiceReply){
    const intent=archiveTitleIntent(turn.user);
    if(!intent)return closed;
    const {groups,limited}=await archiveTitleGroups(db,owner,intent);
    if(limited||groups.length<2||groups.length>4||!groups[p.choice-1]||
      await archiveTitleStamp(original.id,before.revision,groups)!==p.stamp)return closed;
    const picked=groups[p.choice-1],excluded=await rejectedSources(db,owner,turn.user);
    const e=archiveTitleQuote(picked,excluded);
    if(!e)return {status:'no-quote'};
    const latest=await archiveTitleGroups(db,owner,intent);
    const [policy,stillExists]=await Promise.all([governance(db,owner),db.prepare(
      'SELECT id FROM note_versions WHERE owner=? AND id=? AND source_key=? AND rev=2').bind(owner,original.id,CHAT+p.id.toLowerCase()).first()]);
    if(!fresh()||!stillExists||!policy.enabled||policy.revision!==before.revision||latest.limited||
      await archiveTitleStamp(original.id,before.revision,latest.groups)!==p.stamp)return closed;
    return {status:'linked',source:e.id,title:e.title,choiceLabel:picked.label,version:e.sourceVersion,line:e.line,text:e.excerpt,archiveTitle:true,
      attachmentOmitted:e.attachmentCoverage==='omitted'};
  }
  if(p.choice>2)fail('请选择本轮明确列出的一份资料。');
  if(turn.reply!==scopeChoiceReply)return closed;
  const rows=await resolveScopeChoices(db,owner,turn.user);
  if(!rows||await scopeStamp(original.id,before.revision,rows)!==p.stamp)return closed;
  const selected=rows[p.choice-1];
  const evidence=await attributedTitleLine(db,owner,selected.id,selected.match);
  if(!evidence)return closed;
  const current=await resolveScopeChoices(db,owner,turn.user);
  if(!current||current[p.choice-1].id!==evidence.id||await scopeStamp(original.id,before.revision,current)!==p.stamp)return closed;
  const [policy,stillExists]=await Promise.all([governance(db,owner),db.prepare(
    'SELECT id FROM note_versions WHERE owner=? AND id=? AND source_key=? AND rev=2').bind(owner,original.id,CHAT+p.id.toLowerCase()).first()]);
  if(!fresh()||!stillExists||!policy.enabled||policy.revision!==before.revision)return closed;
  return {status:'linked',source:evidence.id,title:evidence.title,version:evidence.sourceVersion,line:evidence.line,text:evidence.excerpt};
}
const titleClarification='这条已记录。你想查哪一份？请说一个资料全名，我不沿用上一轮的范围。';
const scopedMissing='这条已记录。我在你指定的资料里没有找到可引用的原文，不会改查其他资料。';
function explicitTitleCorrection(message){
  if(scopeChoiceTitles(message))return {pick:true};
  const copy=message.trim().replace(/[。？！?!]+$/u,'').trim();
  if(/^(?:那)?(?:另一个|另一份)(?:呢|是什么)?$|^我问的是哪一个$/u.test(copy))return {};
  const forward=/^(?:我说错了[，,]\s*)?(?:我问的是|我要查的是|请查|查)\s*(.+?)[，,；;]\s*(?:而非|不是(?:问|查|看|聊)?|不要(?:问|查|看|聊)?|别(?:问|查|看|聊))\s*(.+)$/u.exec(copy);
  const reverse=/^不是(?:问|查|看|聊)?\s*(.+?)[，,；;]\s*(?:而是|是|我问的是|请查)\s*(.+)$/u.exec(copy);
  if(!forward&&!reverse){
    if(/^(?:我说错了[，,]\s*)?(?:我问的是|我要查的是|请查|查).+[，,；;]\s*(?:还是|或者)/u.test(copy))return {};
    return null;
  }
  if(copy.length>180||/[\r\n]/u.test(copy))return {};
  const chosen=(forward?.[1]??reverse[2]).trim(),rejected=(forward?.[2]??reverse[1]).trim();
  if(/或|还是|哪一份|和|以及|[，,、；;]/u.test(chosen)||/[，,、；;？！?!]/u.test(rejected))return {};
  const literal=(value,positive)=>{
    const suffix=positive?'(?:还缺(?:什么|哪项|哪一项)|还有什么没做|的状态是什么)?':'';
    const quoted=new RegExp('^(?:「([^」]+)」|“([^”]+)”|《([^》]+)》|"([^"]+)")\\s*'+suffix+'$','u').exec(value);
    if(quoted)return quoted.slice(1).find(Boolean).trim().toLowerCase();
    const bare=positive?value.replace(/(?:还缺(?:什么|哪项|哪一项)|还有什么没做|的状态是什么)$/u,'').trim():value;
    return bare.toLowerCase();
  };
  const title=literal(chosen,true),other=literal(rejected,false);
  if(!/^[\p{L}\p{N}][\p{L}\p{N} ._·-]{3,58}[\p{L}\p{N}]$/u.test(title)||!other||title===other)return {};
  return {title};
}
// Explicit contrast never falls through to global retrieval, even when the
// selected title is missing, collides, or the matching source is excluded.
async function dialogueEvidence(db,owner,message,excluded,allowNamed){
  const query=message.trim().slice(0,100),scope=allowNamed?explicitTitleCorrection(message):null;
  const empty={known:false,memories:[],evidence:[]};
  if(scope&&!scope.title)return {...empty,scopeReply:titleClarification};
  const ordinary=scope?{...empty,scopeReply:scopedMissing}:await answerEvidence(db,owner,{query},excluded);
  if(ordinary.known||!allowNamed)return ordinary;
  const request=scope?.title??query.toLowerCase();
  const matched=(await db.prepare(`SELECT v.id,v.title FROM note_versions v
    WHERE v.owner=? AND substr(v.source_key,1,1)<>'~' AND substr(v.source_key,1,8)<>'archive-'
      AND length(trim(v.title)) BETWEEN 5 AND 60
      AND CASE WHEN ?=1 THEN lower(trim(v.title))=? ELSE instr(?,lower(trim(v.title)))>0 END
      AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ORDER BY v.id DESC LIMIT 2`).bind(owner,scope?1:0,request,request).all()).results;
  if(scope&&matched.length>1)return {...empty,scopeReply:titleClarification};
  if(matched.length!==1||excluded.has(matched[0].id))return scope&&matched.length===0?{...empty,scopeReply:titleClarification}:ordinary;
  const title=matched[0].title.trim().toLowerCase(),at=request.indexOf(title);
  if(!/^[\p{L}\p{N}][\p{L}\p{N} ._·-]*[\p{L}\p{N}]$/u.test(title)||
     /(?:不是(?:问|查|看|聊)?|而非|不问|不查|不要(?:问|查|看|聊)?|不想(?:问|查|看|聊)?|别(?:问|查|看|聊))\s*[“「《"']?$/u.test(request.slice(0,at))||
     (/^[a-z0-9]/u.test(title)&&/[a-z0-9]/u.test(request[at-1]??''))||
     (/[a-z0-9]$/u.test(title)&&/[a-z0-9]/u.test(request[at+title.length]??'')))return ordinary;
  const evidence=await attributedTitleLine(db,owner,matched[0].id,title);
  return evidence?{known:true,memories:[],evidence:[evidence]}:ordinary;
}
async function attributedTitleLine(db,owner,id,title){
  const row=await db.prepare(`SELECT v.id,v.title,v.rev,v.source_key,v.created_at,substr(v.body,1,12000) AS head
    FROM note_versions v WHERE v.owner=? AND v.id=? AND length(v.body)<=12000
    AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)`).bind(owner,id).first();
  if(!row)return null;
  const candidates=[];
  for(const [i,line] of lines(row.head).entries()){
    const m=/^\s*([^：:]{1,60})[：:]\s*(\S.*)$/u.exec(line);
    if(m?.[1].trim().toLowerCase()!==title)continue;
    if(line.length>155||candidates.length)return null;
    candidates.push({line:i+1,excerpt:line});
  }
  if(!candidates.length)return null;
  return {id:row.id,title:row.title,sourceVersion:row.rev,recordedAt:row.created_at,
    author:row.source_key.startsWith('document-')?'document':'note',via:'exact-title',...candidates[0]};
}
async function harness(db,owner,path,p,personalMode=false){
  if(path==='/api/twin/ask')return workbenchEvidence(db,owner,p,{activeFiles:personalMode});
  if(path==='/api/twin/timeline')return cognitiveTimeline(db,owner,p);
  if(path==='/api/twin/history')return {entries:await memoryRows(db,owner,60,p.topic?ledgerKey(MEM,picker(p.topic,55)):null)};
  if(path==='/api/twin/changes')return dialogueChanges(db,owner);
  if(path==='/api/twin/patterns')return recurringPreferenceHints(db,owner,p);
  if(path==='/api/twin/study')return studyQueue(db,owner,p);
  if(path==='/api/twin/reviews'){
    const {cards}=await studyQueue(db,owner,{timeZone:p.timeZone});
    return {cards:cards.map(({id,title,line,due})=>({id,title,line,due}))};
  }
  if(path==='/api/twin/score'){
    if(typeof p.correct!=='boolean')fail('请选择复习结果。');
    const s=await verifiedSource(db,owner,safeID(p.source));if(!s)fail('找不到这条来源。',404);
    const line=p.line??1;
    if(!Number.isSafeInteger(line)||line<1||line>lines(s.body).length)fail('复习证据行不存在。');
    const data={source:s.id,line,correct:p.correct};
    const event=await save(db,owner,{source:REVIEW+crypto.randomUUID(),title:'学习自测',body:JSON.stringify(data),raw_only:true},true);
    return {recorded:!!event.id};
  }
  if(path==='/api/twin/stats'){
    if(p.basis==='first-per-day')return (await studyQueue(db,owner,{timeZone:p.timeZone})).summary.recall;
    const row=await db.prepare(`SELECT COUNT(*) AS attempts,COALESCE(SUM(json_extract(body,'$.correct')),0) AS correct
      FROM note_versions WHERE owner=? AND substr(source_key,1,8)=?
      AND json_type(body,'$.correct') IN ('true','false') AND COALESCE(json_extract(body,'$.mode'),'legacy')<>'peek'`).bind(owner,REVIEW).first();
    return row;
  }
  const policy=await governance(db,owner);
  if(!policy.enabled)fail('管事人已暂停记忆审核。',409);
  const s=await verifiedSource(db,owner,safeID(p.source));
  if(!s)fail('找不到这条来源。',404);
  const handoff=p.importHandoff!==undefined;
  if(handoff&&(path!=='/api/twin/propose'||Object.keys(p).length!==2||!Number.isSafeInteger(p.importHandoff)||
     !isIndexedPartKey(s.source_key)||p.importHandoff!==s.rev||
     !archiveRecords(s.body)?.some(record=>record.author==='user'&&record.branch==='selected')))
    fail('这次整理只能打开已确认保存的当前档案原话版本。',409);
  if(s.source_key.startsWith('document-')){
    if(path==='/api/twin/propose')return {choices:[],title:s.title};
    fail('导入文件只能作为资料证据，不能自动视为你的原话。');
  }
  if(s.source_key.startsWith('archive-')){
    const latest=await db.prepare('SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,s.source_key).first();
    if(latest?.id!==s.id){
      if(path==='/api/twin/propose'&&!handoff)return {choices:[],title:s.title,obsolete:true};
      fail('聊天已重新导入，请从最新版本核对。',409);
    }
  }
  const fromDialogue=s.source_key.startsWith(CHAT);
  const copied=fromDialogue?await dialogueCopySpans(db,owner,s.id):undefined;
  const choices=curator.examine(fromDialogue?splitTurn(s).user:s.body,s.source_key.startsWith('archive-'),copied);
  if(fromDialogue)for(const candidate of choices)candidate.line++; // account for the original-message heading
  if(handoff){
    const latest=await db.prepare('SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
      .bind(owner,s.source_key).first();
    const now=await governance(db,owner);
    if(!now.enabled||now.revision!==policy.revision||latest?.id!==s.id)fail('档案或权限刚变化，请重新核对。',409);
  }
  if(path==='/api/twin/propose')return {choices,title:s.title};
  if(path==='/api/twin/compare')return compareCuratedMemory(db,owner,p,s,choices,policy);
  return curator.confirm(db,owner,p,s,choices,policy);
}
async function reviewEvidence(db,owner,source,line,span){
  const row=await db.prepare(`SELECT s.id,s.title,s.source_key,s.body,s.created_at,s.rev,
      s.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=s.owner AND z.source_key=s.source_key) AS active,
      (SELECT z.created_at FROM note_versions z WHERE z.owner=s.owner AND z.source_key=s.source_key AND z.rev=1) AS original_at,
      CASE WHEN substr(s.source_key,1,10)='~dialogue-' THEN (SELECT o.body FROM note_versions o WHERE o.owner=s.owner AND o.source_key=s.source_key AND o.rev=1) END AS original_body
    FROM note_versions s WHERE owner=? AND id=? AND (substr(source_key,1,1)<>'~' OR substr(source_key,1,10)=?)`)
    .bind(owner,source,CHAT).first();
  return timelineEvidence(row,{source,line,span});
}
const chronologyReasons=Object.freeze({
  older:'这条档案原话比当前记忆的证据更早。晚导入不代表你后来改了主意。',
  same:'两条原话的时间相同，不能判断哪一条是后来决定的。',
  unknown:'旧档案或当前证据的原话时间未知，不能用导入时间判断先后。'
});
async function memoryReviewGate(db,owner,s,candidate,current,topic,policy,include=false){
  const archive=s.source_key.startsWith('archive-');
  if(!include&&(!archive||!current||candidate.value===current.value&&candidate.state===current.state))return {needsReview:false};
  const incoming=await reviewEvidence(db,owner,s.id,candidate.line,candidate.span);
  const prior=current?await reviewEvidence(db,owner,current.source,current.line,current.span):null;
  const comparison={current:current?{id:current.id,rev:current.rev,state:current.state,value:current.value,evidence:prior}:null,
    candidate:{state:candidate.state,value:candidate.value,evidence:incoming}};
  if(!archive||!current||candidate.value===current.value&&candidate.state===current.state)return {...comparison,needsReview:false};
  const a=Date.parse(incoming.sourceTime??''),b=Date.parse(prior.sourceTime??'');
  const order=!Number.isFinite(a)||!Number.isFinite(b)?'unknown':a<b?'older':a===b?'same':'newer';
  if(order==='newer')return {...comparison,needsReview:false,order};
  const reviewStamp=await hash(JSON.stringify([owner,s.id,s.rev,candidate.line,topic,candidate.state,candidate.value,current.id,current.rev,
    candidate.span??null,current.source,current.line,current.span??null,current.state,current.value,policy.revision,order,incoming.sourceTime,prior.sourceTime]));
  return {...comparison,needsReview:true,order,reviewStamp,reason:chronologyReasons[order]};
}
function selectCuratorClause(choices,p){
  const line=safeID(p.line), sameLine=choices.filter(c=>c.line===line);
  if(sameLine.some(c=>c.span)||p.span!==undefined){
    const choice=sameLine.find(x=>x.span&&p.span?.start===x.span.start&&p.span?.end===x.span.end);
    if(!choice)fail('这一行有分项候选，请明确选择要审核的原话片段。',409);
    return choice;
  }
  return sameLine[0];
}
async function compareCuratedMemory(db,owner,p,s,choices,policy){
  const topic=picker(p.topic,55),candidate=selectCuratorClause(choices,p);
  if(!candidate)fail('找不到可核对的候选。');
  const [current]=await memoryRows(db,owner,1,ledgerKey(MEM,topic));
  const result=await memoryReviewGate(db,owner,s,candidate,current,topic,policy,true);
  const now=await governance(db,owner);
  if(!now.enabled||now.revision!==policy.revision)fail('审核权限刚变化，请重新核对。',409);
  return {...result,blocked:!!current&&!canReplace(candidate.state,current.state)};
}
async function confirmCuratedMemory(db,owner,p,s,choices,policy){
  const lineNo=safeID(p.line), topic=picker(p.topic,55);
  const candidate=selectCuratorClause(choices,p);
  if(!candidate||p.confirm!==true)fail('请选择当前来源中的候选，并确认保存。');
  const key=ledgerKey(MEM,topic);
  const [current]=await memoryRows(db,owner,1,key);
  const expectedId=p.expectedId??0;
  // IDs are never reused, even if removing a source allows a revision number to recur.
  if((current?.rev??0)!==p.expected||(current?.id??0)!==expectedId){
    await consultGovernor(db,owner,'curator','stale_update');
    fail('这条记忆刚被更新，请重新核对当前版本。',409);
  }
  const data={source:s.id,line:lineNo,topic,value:candidate.value,state:candidate.state,...(candidate.span?{span:candidate.span}:{})};
  if(current&&!canReplace(candidate.state,current.state)){
    await consultGovernor(db,owner,'curator','uncertain_update');
    return {saved:false,reason:'管事人已保留当前决定。这条原话还不是决定，可以用另一个主题保留这个想法。'};
  }
  const gate=await memoryReviewGate(db,owner,s,candidate,current,topic,policy);
  if(gate.needsReview&&!(p.overrideArchiveChronology===true&&p.reviewStamp===gate.reviewStamp))
    return {saved:false,needsReview:true,order:gate.order,reason:gate.reason};
  const digest=await hash(JSON.stringify(data)),date=new Date().toISOString();
  const graphFacts=JSON.stringify([{line_no:lineNo,subject:'我',relation:topic,object:candidate.value,source:s.id,...(candidate.span?{span:candidate.span}:{})}]);
  const written=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    AND COALESCE((SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1),0)=?
    AND EXISTS(SELECT 1 FROM note_versions s WHERE s.owner=? AND s.id=? AND
      (substr(s.source_key,1,8)<>'archive-' OR s.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=s.owner AND z.source_key=s.source_key)))
    AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    AND NOT EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND rev=? AND content_hash=?)
    RETURNING id,rev`).bind(owner,key,'个人记忆：'+topic,JSON.stringify(data),graphFacts,digest,date,p.expected+1,
      owner,key,p.expected,owner,key,expectedId,owner,s.id,owner,GOVERNANCE_KEY,policy.revision,owner,key,p.expected,digest).first();
  if(!written){
    const [latest]=await memoryRows(db,owner,1,key);
    if(latest?.rev===p.expected&&latest.id===expectedId&&JSON.stringify(data)===JSON.stringify({source:latest.source,line:latest.line,topic:latest.topic,value:latest.value,state:latest.state,...(latest.span?{span:latest.span}:{})}))return {saved:true,revision:latest.rev,unchanged:true};
    fail('来源或记忆版本已改变，请刷新再确认。',409);
  }
  return {saved:true,revision:written.rev};
}

const CHAT='~dialogue-';
const chatIT=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
function splitTurn(row){
  return decodeDialogue(row.body,row.rev,row.original_body)??{user:'',reply:''};
}
async function chatTail(db,owner,personalMode=false){
  const rows=(await db.prepare(`SELECT v.id,v.body,v.rev,v.created_at,o.body AS original_body,c.body AS citations,d.body AS draft FROM note_versions v
    JOIN note_versions o ON o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1
    LEFT JOIN note_versions c ON c.owner=v.owner AND c.source_key=?||v.id AND c.rev=1
    LEFT JOIN note_versions d ON d.owner=v.owner AND d.source_key=?||v.id AND d.rev=1
    WHERE v.owner=? AND substr(v.source_key,1,10)=?
    AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ORDER BY v.id DESC LIMIT 20`).bind(CLOUD_CITE,WEEKEND_DRAFT,owner,CHAT).all()).results;
  const gap=fallbackReply({memories:[],evidence:[]});
  const ids=rows.map(row=>row.id);
  const [outputs,tools]=personalMode?await Promise.all([readPersonalOutputs(db,owner,ids),readChatToolTurns(db,owner,ids)]):[];
  return (await maskUnavailableDialogueCitations(db,owner,rows)).reverse().map(r=>{
    const parts=splitTurn(r);
    const template=fallbackCitationLines(parts.reply);
    const pinned=template?.archiveTitle&&template.ids[0]?{source:template.ids[0],line:template.line}:null;
    const answerPins=(template?.archiveAnswer||template?.archiveHybrid)?template.ids.flatMap((source,i)=>source?[{source,line:template.lines[i]}]:[]):[];
    const personalPins=template?.personal?template.ids.flatMap((source,i)=>source?[{source,line:template.lines[i]}]:[]):[];
    const project=personalPins.length&&template.project;
    const correction=personalMode&&r.id===ids[0]&&project&&projectCorrectionPrompt(template);
    const generated=outputs?.get(r.id);
    const report=template?.historical!==undefined&&!generated?{
      header:template.header,comparison:template.comparison,rows:template.parts.map((text,i)=>({text,source:template.ids[i],line:template.lines[i]}))
    }:null;
    return {id:r.id,at:r.created_at,...parts,...(pinned?{archiveTitleCitation:pinned}:{}),...(answerPins.length?(template.archiveHybrid?{archiveHybridCitations:answerPins}:{archiveAnswerCitations:answerPins}):{}),...(personalPins.length?{personalCitations:personalPins}:{}),...(project?{project}:{}),...(correction?{correction}:{}),...(report?{report}:{}),...(r.rev===1?{pending:true}:{}),...(parts.reply===gap&&!generated?{reviewAvailable:true}:{}),...(r.citations?{citationMap:JSON.parse(r.citations).refs}:{}),...(r.draft?{draft:JSON.parse(r.draft).draft}:{}),...generated,...tools?.get(r.id)};
  });
}
async function dialogueCopySpans(db,owner,before){
  const rows=(await db.prepare(`SELECT v.body,v.rev,o.body AS original_body FROM note_versions v
    JOIN note_versions o ON o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1
    WHERE v.owner=? AND v.id<? AND substr(v.source_key,1,10)=? AND v.rev=2
    ORDER BY v.id DESC LIMIT 8`).bind(owner,before,CHAT).all()).results;
  return assistantSpans(rows.map(r=>splitTurn(r).reply));
}
// No implicit room history. References are derived only after saving this exact owner turn.
async function localDialoguePermit(db,owner,p,personalMode=false){
  if(typeof p.id!=='string'||!chatIT.test(p.id)||p.confirmLocal!==true)fail('需要明确允许本次本机回复。');
  const row=await db.prepare(`SELECT id,body,rev,created_at FROM note_versions WHERE owner=? AND source_key=? AND rev=1`)
    .bind(owner,CHAT+p.id.toLowerCase()).first();
  const policy=await governance(db,owner);
  const base={allowed:!!row&&policy.enabled,revision:policy.revision};
  if(!base.allowed||p.confirmLocalContext!==true)return base;
  const age=Date.now()-Date.parse(row.created_at);
  if(!Number.isFinite(age)||age<0||age>10*60*1000)return {...base,references:[]};
  const question=splitTurn(row).user;
  const excluded=await rejectedSources(db,owner,question);
  const personal=personalMode?await personalDialogueSearch(db,owner,question,row.id,excluded):null;
  const found=personalMode?personal?.found??{memories:[],evidence:[]}:await dialogueEvidence(db,owner,question,excluded,true);
  const now=await governance(db,owner);
  if(!now.enabled||now.revision!==policy.revision)return {allowed:false,revision:now.revision};
  const references=[],seen=new Set();
  function push(item){
    const key=item.source+':'+item.line;
    if(references.length===3||seen.has(key))return;
    seen.add(key);references.push({number:references.length+1,...item});
  }
  for(const m of found.memories.slice(0,2))push({source:m.source,line:m.line,kind:'approved-memory',
    state:m.state,text:(m.topic+'：'+m.value).slice(0,155)});
  for(const e of found.evidence)push({source:e.id,line:e.line,kind:e.author,text:e.excerpt.slice(0,155),
    ...(e.via==='exact-title'?{match:e.via}:{}),
    ...(e.attachmentCoverage==='omitted'?{attachmentOmitted:true}:{})});
  const general=personalMode&&!references.length&&allowsGeneralPersonalAnswer(question);
  return {...base,references,...(personal?.history.length?{history:personal.history.slice().reverse()}:{}),...(general?{general:true}:{})};
}

// Explicitly reveal one current per-turn source line; never expose siblings,
// run model inference, or turn a source into a memory. Reuse Harness retrieval.
async function dialogueSourceInspect(db,owner,p){
  if(p.confirm!==true||!Number.isInteger(p.number)||p.number<1||p.number>3||
    Object.keys(p).some(k=>!['id','confirm','number','expected'].includes(k)))fail('请明确选择本轮来源 1 至 3。');
  const expected=p.expected;
  if(expected!==undefined&&(!expected||Object.keys(expected).length!==2||
    !Number.isSafeInteger(expected.source)||expected.source<1||!Number.isSafeInteger(expected.line)||expected.line<1))
    fail('来源指针无效。');
  const consent={id:p.id,confirmLocal:true,confirmLocalContext:true};
  const first=await localDialoguePermit(db,owner,consent);
  if(!first.allowed)return {status:'unavailable'};
  const selected=first.references?.find(r=>r.number===p.number);
  if(!selected)return {status:'unavailable'};
  if(expected&&(expected.source!==selected.source||expected.line!==selected.line))return {status:'changed'};
  const row=await db.prepare(`SELECT v.id,v.source_key,v.title,v.rev,v.body,
    CASE WHEN substr(v.source_key,1,10)='~dialogue-' THEN (SELECT o.body FROM note_versions o WHERE o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1) END AS original_body FROM note_versions v
    WHERE v.owner=? AND v.id=? AND v.rev=(SELECT MAX(n.rev) FROM note_versions n WHERE n.owner=v.owner AND n.source_key=v.source_key)
    AND (substr(v.source_key,1,1)<>'~' OR substr(v.source_key,1,10)=?)`)
    .bind(owner,selected.source,CHAT).first();
  if(!row)return {status:'changed'};
  let role, words;
  if(row.source_key.startsWith('archive-')){
    const messages=archiveRecords(row.body)??[];
    const m=messages.find(m=>m.branch==='selected'&&selected.line>=m.line&&selected.line<m.line+lines(m.text).length);
    if(m){role=m.author;words=lines(m.text)[selected.line-m.line];}
  }else if(row.source_key.startsWith(CHAT)){
    role='user';words=lines(splitTurn(row).user)[selected.line-2];
  }else{
    role=row.source_key.startsWith('document-')?'document':'note';words=lines(row.body)[selected.line-1];
  }
  if(!['user','assistant','document','note'].includes(role)||typeof words!=='string'||!words.trim()||
    (selected.kind!=='approved-memory'&&role!==selected.kind)||
    (selected.kind==='approved-memory'&&role==='assistant'))return {status:'changed'};
  const excerptIndex=selected.kind==='approved-memory'?-1:words.indexOf(selected.text);
  const offset=Math.max(0,excerptIndex-80);
  const text=words.slice(offset,offset+390).replace(/[\uD800-\uDBFF]$/u,'');
  const latest=await localDialoguePermit(db,owner,consent);
  const same=latest.references?.find(r=>r.number===selected.number);
  if(!latest.allowed||latest.revision!==first.revision||JSON.stringify(same)!==JSON.stringify(selected))return {status:'changed'};
  return {status:'linked',number:p.number,title:row.title,version:row.rev,line:selected.line,
    role,kind:selected.kind,state:selected.state,text,truncatedBefore:offset>0,truncatedAfter:offset+text.length<words.length,
    attachmentOmitted:selected.attachmentOmitted===true};
}

// Workbench-only, explicitly selected search. Never add these excerpts to a model request.
async function lookupDialogueOriginals(db,owner,terms){
  const evidence=new Map(), header=DIALOGUE_USER_HEADER;
  for(const term of terms){
    const rows=(await db.prepare(`SELECT v.id,v.body,v.rev,v.created_at,
       (SELECT MAX(z.id) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key) AS latest_id
       FROM note_versions v WHERE v.owner=? AND substr(v.source_key,1,10)=? AND v.rev=1
       AND substr(v.body,1,?)=? AND instr(lower(substr(v.body,?)),?)>0
       ORDER BY v.id DESC LIMIT 8`).bind(owner,CHAT,header.length,header,header.length+1,term).all()).results;
    for(const row of rows){
      const id=row.latest_id??row.id;
      if(evidence.has(id))continue;
      const utterance=splitTurn(row).user, userLines=lines(utterance), copied=await dialogueCopySpans(db,owner,row.id);
      const external=quotedExternalCritique(utterance),frame=trailingQuoteFrame(utterance);
      const i=userLines.findIndex((line,j)=>line.toLowerCase().includes(term)&&!copied.has(assistantLine(line))&&
        (!external||j<external.firstQuoteLine||j>external.lastQuoteLine)&&!['external-quote','quote-label'].includes(frame?.labels[j]));
      if(i<0)continue;
      const raw=userLines[i], index=raw.toLowerCase().indexOf(term), start=Math.max(0,index-80);
      evidence.set(id,{id,title:'站内对话',line:i+2,excerpt:raw.slice(start,start+390),author:'user',
        time:row.created_at,origin:'dialogue',...(frame?.labels[i]?{sourceFrame:frame.labels[i]}:{})});
      if(evidence.size===3)return [...evidence.values()];
    }
  }
  return [...evidence.values()];
}
// Read-only learning queue. A change is a hypothesis, not an approved memory.
async function dialogueChanges(db,owner){
  const policy=await governance(db,owner);
  if(!policy.enabled)return {paused:true,changes:[]};
  const scanLimit=24, resultLimit=12;
  const rows=(await db.prepare(`SELECT v.id,v.body,v.rev,original.body AS original_body,original.id AS original_id,original.created_at AS spoken_at
    FROM note_versions v JOIN note_versions original
    ON original.owner=v.owner AND original.source_key=v.source_key AND original.rev=1
    WHERE v.owner=? AND substr(v.source_key,1,10)=? AND v.rev=2
    ORDER BY original.id DESC LIMIT ?`).bind(owner,CHAT,scanLimit).all()).results;
  const latest=new Map();
  for(const row of rows){
    const candidates=curator.examine(splitTurn(row).user,false,await dialogueCopySpans(db,owner,row.id));
    const topics=new Map();
    for(const c of candidates){
      if(!c.label)continue;
      const key=ledgerKey(MEM,c.label);
      if(!topics.has(key))topics.set(key,c);
      else topics.set(key,null); // Conflicting statements in one turn need manual interpretation.
    }
    for(const [key,c] of topics){
      if(!latest.has(key)&&latest.size<48)latest.set(key,c?{row,c}:null);
    }
    if(latest.size===48)break;
  }
  if(!latest.size)return {paused:false,scanLimit,changes:[]};
  const keys=[...latest.keys()];
  const approved=(await db.prepare(`SELECT v.id,v.rev,v.source_key,v.body FROM note_versions v
    WHERE v.owner=? AND v.source_key IN (${keys.map(()=>'?').join(',')})
    AND v.rev=(SELECT MAX(m.rev) FROM note_versions m WHERE m.owner=v.owner AND m.source_key=v.source_key)`)
    .bind(owner,...keys).all()).results;
  const byKey=new Map(approved.map(r=>[r.source_key,{...JSON.parse(r.body),id:r.id,rev:r.rev}]));
  const changes=[];
  for(const [key,pending] of latest){
    if(!pending)continue;
    const {row,c}=pending, current=byKey.get(key);
    if(current&&(current.id>=row.original_id||
      (norm(c.value)===norm(current.value)&&c.state===current.state)))continue;
    changes.push({
      topic:c.label,source:row.id,line:c.line+1,time:row.spoken_at,quote:c.quote,value:c.value,state:c.state,...(c.span?{span:c.span}:{}),
      kind:!current?'new':canReplace(c.state,current.state)?'change':'tentative',
      current:current?{value:current.value,state:current.state,source:current.source,line:current.line,revision:current.rev,...(current.span?{span:current.span}:{})}:null
    });
    if(changes.length===resultLimit)break;
  }
  const now=await governance(db,owner);
  if(!now.enabled||now.revision!==policy.revision)return {paused:true,changes:[]};
  return {paused:false,scanLimit,changes};
}

// A read-only signal from recent indexed user statements, never a memory promotion.
async function recurringPreferenceHints(db,owner,p){
  const scanLimit=32;
  const policy=await governance(db,owner);
  const off={paused:true,scanLimit,patterns:[]};
  if(!policy.enabled)return off;
  const day=studyDayFormatter(p.timeZone);
  const rows=(await db.prepare(`WITH recent AS (
      SELECT v.id,v.body,v.rev,o.body AS original_body,o.id AS original_id,o.created_at AS spoken_at,q.body AS pointers
      FROM note_versions v JOIN note_versions o ON o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1
      JOIN note_versions q ON q.owner=v.owner AND q.source_key=?||v.id AND q.rev=1
      WHERE v.owner=? AND substr(v.source_key,1,10)=? AND v.rev=2
      ORDER BY o.id DESC LIMIT ?
    ) SELECT recent.*,(SELECT json_group_array(j.value) FROM json_each(
      CASE WHEN json_valid(pointers) THEN pointers ELSE '{}' END,'$.lines') j
      WHERE j.type='integer' AND COALESCE((SELECT json_extract(h.body,'$.hidden') FROM note_versions h
        WHERE h.owner=? AND h.source_key=?||recent.id||'-'||j.value ORDER BY h.rev DESC LIMIT 1),0)=0
    ) AS visible_lines FROM recent ORDER BY original_id DESC`).bind(LEARN,owner,CHAT,scanLimit,owner,LEARN_HIDE).all()).results;
  const topics=new Map();
  for(const row of rows){
    const eligible=new Set(JSON.parse(row.visible_lines));
    if(!eligible.size)continue;
    const timestamp=Date.parse(row.spoken_at);
    if(!Number.isFinite(timestamp))continue;
    const localDay=day.format(timestamp), inTurn=new Map();
    const choices=curator.examine(splitTurn(row).user,false,await dialogueCopySpans(db,owner,row.original_id));
    for(const c of choices){
      if(!c.label||!eligible.has(c.line+1))continue;
      const key=ledgerKey(MEM,c.label);
      inTurn.set(key,inTurn.has(key)?null:c);
    }
    for(const [key,c] of inTurn){
      const entry=topics.get(key);
      if(!c||c.state!=='preference'||(entry&&entry.value!==norm(c.value))){
        if(entry)entry.ended=true;
        else topics.set(key,{ended:true});
        continue;
      }
      if(entry?.ended)continue;
      const group=entry??{topic:c.label,label:c.value,value:norm(c.value),days:new Set(),copies:new Set(),evidence:[]};
      if(!entry)topics.set(key,group);
      const copy=norm(c.quote).replace(/[\p{P}\s]+/gu,'');
      if(group.days.has(localDay)||group.copies.has(copy)||group.evidence.length===3)continue;
      group.days.add(localDay);group.copies.add(copy);
      group.evidence.push({source:row.id,line:c.line+1,day:localDay,time:row.spoken_at,quote:c.quote,...(c.span?{span:c.span}:{})});
    }
  }
  const patterns=[];
  for(const [key,g] of topics){
    if(g.evidence?.length!==3)continue;
    const [current]=await memoryRows(db,owner,1,key);
    patterns.push({topic:g.topic,value:g.label,evidence:g.evidence,status:'candidate',current:current?{
      value:current.value,state:current.state,source:current.source,line:current.line,revision:current.rev,
      sameValue:norm(current.value)===g.value,...(current.span?{span:current.span}:{})
    }:null});
    if(patterns.length===5)break;
  }
  const final=await governance(db,owner);
  return final.enabled&&final.revision===policy.revision?{paused:false,scanLimit,patterns}:off;
}

function fallbackReply(search){
  if(search.scopeReply)return search.scopeReply;
  if(search.memories.length)return CONFIRMED_FALLBACK_HEADER+'\n'+search.memories.slice(0,3).map(x=>x.topic+'（'+({considering:'考虑中',planned:'计划',preference:'偏好',decided:'已决定'})[x.state]+'）：'+x.value+' [来源 '+x.source+']').join('\n');
  if(search.evidence[0]?.via==='archive-answer'){
    return (search.evidence.length===1?archiveAnswerHeader:archiveAnswerConflict)+'\n'+search.evidence.map(x=>
      '第 '+x.line+' 行：「'+x.excerpt+'」'+(x.attachmentCoverage==='omitted'?'（原附件未导入）':'')+' [来源 '+x.id+']').join('\n');
  }
  if(search.evidence[0]?.via==='archive-hybrid')return hybridHeader+'\n'+search.evidence.map(x=>
    (x.author==='assistant'?'历史助手':'用户原话')+'第 '+x.line+' 行：「'+x.excerpt+'」'+
    (x.attachmentCoverage==='omitted'?'（原附件未导入）':'')+' [来源 '+x.id+']').join('\n');
  if(search.evidence.length===1&&search.evidence[0].via==='archive-title'){
    const x=search.evidence[0];
    return archiveTitleReplyHeader(x)+'\n「'+x.excerpt+'」'+(x.attachmentCoverage==='omitted'?'（原附件未导入）':'')+' [来源 '+x.id+']';
  }
  if(search.evidence.length===1&&search.evidence[0].via==='exact-title'){
    const x=search.evidence[0];
    return '按你这轮提到的资料全名，找到了原文第 '+x.line+' 行。以下是资料原话，不是已确认记忆：\n「'+x.excerpt+'」 [来源 '+x.id+']';
  }
  if(search.evidence.length)return EVIDENCE_FALLBACK_HEADER+'\n'+search.evidence.slice(0,3).map(x=>evidenceLabel(x)+'：「'+x.excerpt+'」'+(x.attachmentCoverage==='omitted'?'（原附件未导入）':'')+' [来源 '+x.id+']').join('\n');
  return '这条已记录。我暂时没有找到相关资料，不能替你补全。你可以换成更具体的主题，或继续说。';
}
const curator=Object.freeze({examine:memoryCandidates,confirm:confirmCuratedMemory});
async function dialogueReceipt(db,owner,p){
  if(typeof p.id!=='string'||!chatIT.test(p.id))fail('无效的对话编号。');
  const row=await db.prepare('SELECT id,rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
    .bind(owner,CHAT+p.id.toLowerCase()).first();
  return row?{status:row.rev===1?'saved':'settled',source:row.id}:{status:'not-found'};
}
async function recoverDialogue(env,owner,p){
  if(!Number.isSafeInteger(p.source)||p.source<1||p.confirm!==true)fail('请明确选择恢复已保存的对话。');
  const row=await env.DB.prepare("SELECT source_key,body,rev FROM note_versions WHERE owner=? AND id=? AND rev=1 AND substr(source_key,1,10)=?")
    .bind(owner,p.source,CHAT).first();
  const message=row&&splitTurn(row).user, id=row?.source_key.slice(CHAT.length);
  if(!message||!chatIT.test(id))fail('没有找到要恢复的原话。',404);
  return agentChat(env,owner,'/api/agent/chat',{id,message},p.source);
}
async function agentChat(env,owner,path,p,recoverOriginalId=null){
  const db=env.DB;
  const personalMode=env.TWIN_PERSONAL_MODE===true;
  const permit=await authorizeAgent(db,owner,personalMode?{}:p);
  const settings=await readModelControl(db,owner);
  const cloud=settings.allowCloud?cloudDialogueConfig(env):{status:'owner-disabled'};
  const privateHybrid=personalMode?null:hostedHybrid(env,owner);
  const models=personalMode&&permit.profile?await selectedPersonalModels(env,owner):null;
  if(path==='/api/agent/state'){
    const personalRuntime=models?{dialogue:models.dialogue?{model:models.dialogue.model,provider:models.dialogue.provider}:null,
      selectedDialogue:!!models.selected.dialogue,
      vector:await personalVectorStatus(db,owner,models)}:null;
    return {turns:await chatTail(db,owner,personalMode),
      modelReady:permit.profile&&(personalMode?models?.dialogue?.provider==='hosted'&&settings.allowCloud:!!cloud.model),
      cloudStatus:personalMode&&personalRuntime?.dialogue?.provider==='hosted'?(settings.allowCloud?'configured-not-verified':'owner-disabled'):cloud.status,
      profileEnabled:permit.profile,offline:env.TWIN_OFFLINE===true,...(personalMode?{personalMode,personalRuntime}:{}),
      hybridStatus:env.TWIN_LOCAL_HYBRID?.status()??privateHybrid?.status()??'disabled'};
  }
  if(typeof p.id!=='string'||!chatIT.test(p.id))fail('无效的对话编号。');
  if(typeof p.message!=='string'||p.message.length>1800||!p.message.trim())fail('请输入 1 至 1,800 字。');
  const key=CHAT+p.id.toLowerCase(), userRecord=DIALOGUE_USER_HEADER+p.message;
  const latest=async()=>db.prepare(`SELECT v.id,v.body,v.rev,o.id AS original_id,o.body AS original_body,o.created_at FROM note_versions v
    JOIN note_versions o ON o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1
    WHERE v.owner=? AND v.source_key=? ORDER BY v.rev DESC LIMIT 1`).bind(owner,key).first();
  const initial=await latest();
  if(recoverOriginalId!==null&&initial?.original_id!==recoverOriginalId)fail('原话已删除或变化。',404);
  const chatIntent=personalMode&&permit.profile?parseChatToolIntent(p.message):null;
  const topic=prepareChatTopic(chatIntent,p.message);
  const explicitScope=permit.profile&&!permit.model&&!chatIntent&&explicitTitleCorrection(p.message);
  const archiveQuestion=permit.profile&&!permit.model&&!explicitScope&&!chatIntent?archiveLocationQuestion(p.message):null;
  const archiveIntent=permit.profile&&!explicitScope&&!archiveQuestion&&!chatIntent?archiveTitleIntent(p.message):null;
  const archiveMatch=archiveIntent&&(!permit.model||archiveIntent.explicit)?await archiveTitleGroups(db,owner,archiveIntent):null;
  const isArchiveTitle=!!archiveMatch&&(archiveIntent.explicit||archiveMatch.limited||archiveMatch.groups.length>0);
  const archiveChoices=isArchiveTitle&&!archiveMatch.limited&&archiveMatch.groups.length>=2&&archiveMatch.groups.length<=4?
    archiveMatch.groups:null;
  const archiveHit=isArchiveTitle&&archiveMatch.groups.length===1?
    archiveTitleQuote(archiveMatch.groups[0],await rejectedSources(db,owner,p.message)):null;
  const archiveResult=()=>({known:!!archiveHit,memories:[],evidence:archiveHit?[archiveHit]:[],
    ...(!archiveHit?{scopeReply:archiveChoices?archiveTitleChoiceReply:
      archiveMatch.limited||archiveMatch.groups.length>4?archiveTitleTooMany:
      archiveMatch.groups.length?archiveTitleNoQuote:archiveTitleNotFound}:{})});
  const archiveProofStamp=isArchiveTitle?await archiveTitleStamp(0,permit.policyRevision,archiveMatch.groups):null;
  async function proposedChoices(before=initial?.id??Number.MAX_SAFE_INTEGER){
    return permit.profile&&!explicitScope&&!isArchiveTitle&&!archiveQuestion?curator.examine(p.message,false,await dialogueCopySpans(db,owner,before)):[];
  }
  if(initial&&splitTurn(initial).user!==p.message)fail('对话编号已被使用。',409);
  if(initial&&splitTurn(initial).reply){
    const [visible]=await maskUnavailableDialogueCitations(db,owner,[initial]);
    const reply=splitTurn(visible).reply,clarification=permit.profile?savedClarificationKind(p.message,reply):null;
    const generated=personalMode?(await readPersonalOutputs(db,owner,[initial.id])).get(initial.id):null;
    const tools=personalMode?(await readChatToolTurns(db,owner,[initial.id])).get(initial.id):null;
    return {id:initial.id,reply,duplicate:true,choices:personalMode||clarification?0:(await proposedChoices()).length,
      ...(personalMode&&isPersonalMemoryReply(reply)?{personalMemory:true}:{}),...(clarification?{clarification}:{}),
      ...(archiveChoices&&reply===archiveTitleChoiceReply&&Date.now()-Date.parse(initial.created_at??0)<=scopeWindowMs?{
        scopeOptions:{stamp:await archiveTitleStamp(initial.id,permit.policyRevision,archiveChoices),titles:archiveChoices.map(x=>x.label),archiveTitle:true}}:{}),...generated,...tools};
  }
  let originalId=initial?.id;
  if(!initial){
    const digest=await hash(JSON.stringify(['分身对话',userRecord,[]]));
    const won=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      VALUES (?,?,?,?,?,?,?,1) ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
      .bind(owner,key,'分身对话',userRecord,'[]',digest,new Date().toISOString()).first();
    if(!won)fail('同一条消息正在处理中。请刷新查看，或稍后再试。',409);
    originalId=won.id;
  }
  let automatic=null;
  let chatSkill=chatIntent?.skill?await getChatSkill(env,owner,chatIntent):null;
  const skillPrompt=replyForSkill(chatSkill);
  if(personalMode&&permit.profile){
    env.TWIN_WAKE_PERSONAL_MEMORY?.();
    env.TWIN_WAKE_PERSONAL_VECTOR?.();
    if(!explicitScope&&!isArchiveTitle&&!archiveQuestion&&!skillPrompt){
      try{automatic=await personalDialogue(env,owner,topic,originalId,permit.policyRevision,!chatIntent&&!initial);}
      catch{
        await tally(db,owner,'system.error');
        automatic={found:{known:false,memories:[],evidence:[],scopeReply:'原话已保存，暂时无法核对本机资料。'}};
      }
    }
  }
  const paired=!personalMode&&permit.profile&&!permit.model&&!explicitScope&&!isArchiveTitle&&!archiveQuestion&&recoverOriginalId===null?await boundedClarification(db,owner,originalId,p.message):null;
  const proposals=paired?[]:await proposedChoices(originalId);
  const query=p.message.trim().slice(0,100);
  let result=automatic?.found??(isArchiveTitle?archiveResult():archiveQuestion?await archiveAnswerEvidence(db,owner,archiveQuestion,await rejectedSources(db,owner,p.message)):
    permit.profile&&!paired&&(!personalMode||explicitScope)?await dialogueEvidence(db,owner,p.message,await rejectedSources(db,owner,p.message),!permit.model):{known:false,memories:[],evidence:[]});
  const project=automatic?.project;
  if(automatic&&!result.scopeReply&&!result.propertyMatch&&(!result.known||result.header===PERSONAL_ORIGINALS)&&models?.embedding&&!automatic.receipt&&
    (!project||project.scope&&!project.overview&&!project.capture)){
    const semantic=await personalVectorEvidence(env,owner,models,project?.query||topic,originalId,automatic.excluded,project?.scope).catch(()=>null);
    if(semantic)result={...mergePersonalEvidence(result,semantic),...(project?{project:project.name}:{})};
  }
  if(skillPrompt)result.scopeReply=skillPrompt;
  if(chatSkill?.name==='project-brief'&&!skillPrompt&&!project){
    result={known:false,memories:[],evidence:[],scopeReply:'我还没找到这个项目的资料。可以给出项目名，或直接导入相关文件。'};
  }
  if(project&&!result.known&&!result.scopeReply){
    result.scopeReply=project.ambiguous?'这条提到了多个项目。你想先查哪个项目？':project.corrected?
      '已记下「'+project.name.label+'」项目的更正。后续问答、Wiki 和图谱会采用这条原话。':project.capture?
      '已记录「'+project.name.label+'」项目的原话。':
      '我暂时没在「'+project.name.label+'」项目里找到能回答这句话的原文。';
  }
  const activeHybrid=env.TWIN_OFFLINE===true?env.TWIN_LOCAL_HYBRID:
    p.usePrivateHybrid===true&&recoverOriginalId===null?privateHybrid:null;
  const hybridEligible=permit.profile&&!chatIntent&&!project&&!automatic?.found&&(!automatic?.receipt||automatic.hasQuestion)&&!permit.model&&!explicitScope&&!isArchiveTitle&&!paired&&activeHybrid&&hybridArchiveQuery(p.message);
  let retrievalStatus=result.header===PERSONAL_VECTOR_HEADER?'semantic':result.header===PERSONAL_MIXED_HEADER?'mixed':undefined;
  if(hybridEligible){
    const mixed=await archiveHybridEvidence(db,owner,activeHybrid,p.message,archiveQuestion,await rejectedSources(db,owner,p.message),privateHybrid?async()=>{
      const current=await governance(db,owner);return current.enabled&&current.revision===permit.policyRevision;
    }:null,personalMode?item=>item.author!=='user'||!personalSentences(item.text).some(text=>personalStatement(text)):null);
    retrievalStatus=mixed?'hybrid':'basic-fallback';
    if(mixed?.known&&!result.memories.length&&!(archiveQuestion&&result.known))result=mixed;
  }
  const indexPending=automatic&&automatic.excluded&&!project?.capture&&!project?.ambiguous&&!result.known&&!automatic.receipt&&models?.embedding&&
    ['building','switching','updating'].includes(await personalVectorStatus(db,owner,models,originalId));
  if(indexPending)retrievalStatus='index-pending';
  const lookup=personalMode&&permit.profile&&!explicitScope&&!isArchiveTitle&&!archiveQuestion?
    await prepareChatLookup(env,owner,p.message,chatIntent,result,automatic,indexPending,!!initial):null;
  if(permit.profile&&!paired&&!explicitScope&&!isArchiveTitle&&!result.known&&!automatic?.receipt&&!/^我/u.test(query))await consultGovernor(db,owner,'dialogue','evidence_gap');
  const scopeRows=explicitScope?.pick?await resolveScopeChoices(db,owner,p.message):null;
  let reply=scopeRows?scopeChoiceReply:paired?.reply,citations=[],cloudIssue,cloudSnapshot='[]',mode=permit.profile?'evidence':'paused';
  if(permit.model&&!isArchiveTitle&&project?.report!=='version'){
    if(initial)cloudIssue='retry-evidence-only';
    else if(!cloud.model)cloudIssue=cloud.status;
    else{
      const context=permit.context?await cloudReferenceData(db,owner,result):[];
      const refs=context.references??[];
      cloudSnapshot=JSON.stringify(refs.map(r=>({source:r.source,version:r.source_version})));
      try{
        if(!await cloudRefsCurrent(db,owner,p.message,refs,cloudSnapshot))throw cloudFailure('evidence-changed');
        const before=await governance(db,owner);
        const control=await readModelControl(db,owner);
        if(!before.enabled||before.revision!==permit.policyRevision||!control.allowCloud||control.revision!==settings.revision){cloudIssue='permission-changed';cloudSnapshot='[]';}
        else{
          const generated=await modelReply(env,cloud.model,p.message,context);
          if(!await cloudRefsCurrent(db,owner,p.message,refs,cloudSnapshot))throw cloudFailure('evidence-changed');
          ({reply,citations}=generated);mode='model';
        }
      }catch(e){
        cloudIssue=e?.cloudCode??'unavailable';mode='fallback';reply=undefined;citations=[];cloudSnapshot='[]';
        if(cloudIssue==='evidence-changed'){
          const policy=await governance(db,owner);
          if(policy.enabled&&policy.revision===permit.policyRevision)
            result=await dialogueEvidence(db,owner,p.message,await rejectedSources(db,owner,p.message),true);
        }else await consultGovernor(db,owner,'dialogue','model_unavailable');
      }
    }
  }
  let archiveChanged=false;
  if(isArchiveTitle){
    const current=await archiveTitleGroups(db,owner,archiveIntent);
    archiveChanged=current.limited!==archiveMatch.limited||
      await archiveTitleStamp(0,permit.policyRevision,current.groups)!==archiveProofStamp;
    if(archiveChanged)result={known:false,memories:[],evidence:[],scopeReply:'历史聊天资料刚发生变化，请按标题重新查询。'};
  }
  const latestPolicy=await governance(db,owner);
  const latestControl=mode==='model'?await readModelControl(db,owner):settings;
  const switched=latestPolicy.revision!==permit.policyRevision||!latestPolicy.enabled||
    (mode==='model'&&(!latestControl.allowCloud||latestControl.revision!==settings.revision));
  if(switched){
    citations=[];cloudSnapshot='[]';mode=latestPolicy.enabled?'evidence':'paused';
    reply=latestPolicy.enabled?'分身权限刚变化。原话已保存，请重新确认本次使用范围。':PAUSE_REPLY;
  }else{
    if(env.TWIN_FILE_LINKS&&permit.profile){
      for(const proof of result.evidence){
        if(proof.attachmentCoverage==='omitted'&&env.TWIN_FILE_LINKS.covered(proof.id,proof.line))
          proof.attachmentCoverage='linked';
      }
    }
    if(result.personal&&env.TWIN_ORIGINAL_FILES?.location&&result.report!=='version'){
      for(const proof of result.evidence){
        const loc=env.TWIN_ORIGINAL_FILES.location(owner,proof.id,proof.line);
        if(!loc)continue;
        Object.assign(proof,loc);
        if(loc.visual||loc.cell||!result.report)proof.excerpt+='（'+(loc.visual?.label??(loc.cell?loc.sheet+'!'+loc.cell:'第 '+loc.page+' 页'))+'）';
      }
    }
    if(result.personal)reply=personalEvidenceReply(result,automatic?.receipt);
    else if(automatic?.receipt&&!automatic.hasQuestion)reply=automatic.receipt;
    else if(automatic?.receipt&&!result.known)reply=automatic.receipt+' 这次的问题还没找到可核对的资料。';
    else if(indexPending)reply='原话已保存。资料的语义索引还在更新，目前暂未找到可核对的原文。';
    else reply=reply||fallbackReply(result);
    if(result.hybrid)cloudSnapshot=JSON.stringify(result.evidence.map(r=>({source:r.id,version:r.sourceVersion})));
  }
  const proofRule=personalMode?(['version','history','links'].includes(result.report)?projectHistorySQL:personalVectorSourceSQL):personalProofSourceSQL;
  const personalPins=!switched&&result.personal?result.evidence.map(x=>x.id):[];
  const full=userRecord+DIALOGUE_REPLY_HEADER+reply;
  const d=await hash(JSON.stringify(['分身对话',full,[]]));
  const completed=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,?,?,?,2 WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND rev=1 AND id=?)
    AND (?=0 OR COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?)
    AND (?=0 OR COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?)
    AND ${cloudRefsMatchSQL}
    AND NOT EXISTS (SELECT 1 FROM json_each(?) p WHERE NOT EXISTS
      (SELECT 1 FROM note_versions n WHERE n.owner=? AND n.id=p.value AND ${proofRule}))
    ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
    .bind(owner,key,'分身对话',full,'[]',d,new Date().toISOString(),owner,key,originalId,(mode==='model'||(paired||explicitScope||isArchiveTitle||archiveQuestion||result.hybrid||result.personal||automatic?.receipt)&&!switched)?1:0,owner,GOVERNANCE_KEY,permit.policyRevision,mode==='model'?1:0,owner,MODEL_CONTROL_KEY,settings.revision,cloudSnapshot,owner,JSON.stringify(personalPins),owner).first();
  if(!completed){
    const other=await latest();if(!other)fail('原始对话已删除。',409);
    const [visible]=await maskUnavailableDialogueCitations(db,owner,[other]);
    const answer=splitTurn(visible).reply;
    if(!answer)fail('原话已保存；发出回复前权限或资料有变化。重试只查站内证据，不会自动重发到模型。',409);
    return {id:other.id,reply:answer,duplicate:true,choices:personalMode?0:(await proposedChoices()).length,
      ...(personalMode&&isPersonalMemoryReply(answer)?{personalMemory:true}:{})};
  }
  if(citations.length){
    try{await save(db,owner,{source:CLOUD_CITE+completed.id,title:'云端回复引用指针',
      body:JSON.stringify({turn:completed.id,refs:citations}),raw_only:true},true);}
    catch{await tally(db,owner,'system.error');}
  }
  if(!switched&&paired?.draft){
    try{await save(db,owner,{source:WEEKEND_DRAFT+completed.id,title:'待核对试行草案',
      body:JSON.stringify({turn:completed.id,source:paired.draft.evidence[0].source,draft:paired.draft}),raw_only:true},true);}
    catch{await tally(db,owner,'system.error');}
  }
  if(!switched&&proposals.some(c=>c.label)){
    try{await insertLearningPointers(db,owner,completed.id,proposals,{enabled:permit.profile,revision:permit.policyRevision});}
    catch{await tally(db,owner,'system.error');} // Raw and reply are already durable; manual indexing can recover.
  }
  const [visible]=await maskUnavailableDialogueCitations(db,owner,[{id:completed.id,rev:2,body:full,original_body:userRecord}]);
  const localSkill=chatSkill?.status==='checklist'&&models?.dialogue?.provider==='ollama'?chatSkill:null;
  const answer=!initial&&!switched&&!indexPending&&personalMode&&!lookup&&!chatIntent?.kind&&
    (!chatSkill||localSkill)&&!explicitScope&&!isArchiveTitle&&!archiveQuestion?
    await generatePersonalAnswer(env,owner,models,settings,permit,{...p,message:topic},automatic,result,reply,localSkill):null;
  const generated=answer?.entry?await savePersonalAnswer(db,owner,completed.id,answer).catch(()=>null):null;
  if(chatSkill&&generated)chatSkill={...chatSkill,status:'applied'};
  if(chatSkill?.status==='applied'&&!generated&&!result.known)chatSkill={...chatSkill,status:'no-evidence'};
  const tools=!switched&&(chatSkill||lookup)?await recordChatTools(env,owner,completed.id,chatSkill,lookup,permit.policyRevision):null;
  return {id:completed.id,reply:splitTurn(visible).reply,mode:generated?'model':mode,choices:switched||personalMode?0:proposals.length,
    ...(!switched&&personalMode&&isPersonalMemoryReply(reply)?{personalMemory:true}:{}),
    ...(!switched&&!archiveChanged&&archiveChoices?{scopeOptions:{stamp:await archiveTitleStamp(completed.id,permit.policyRevision,archiveChoices),titles:archiveChoices.map(r=>r.label),archiveTitle:true}}:
      !switched&&scopeRows?{scopeOptions:{stamp:await scopeStamp(completed.id,permit.policyRevision,scopeRows),titles:scopeRows.map(r=>r.title)}}:{}),
    sources:switched?[]:result.evidence.map(x=>({id:x.id,line:x.line,title:x.title,...(x.visual?{visual:x.visual}:{}),...(x.cell?{sheet:x.sheet,cell:x.cell}:{}),...(x.page?{page:x.page}:{})})),...(!switched&&result.project?{project:result.project}:{}),...(!switched&&retrievalStatus?{retrievalStatus}:{}),...(cloudIssue?{cloudIssue}:{}),...(!switched&&paired?{clarification:paired.kind}:{}),
    ...(answer?.issue?{personalModelIssue:answer.issue}:{}),...generated,...tools};
}
