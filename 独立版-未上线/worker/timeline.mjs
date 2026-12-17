// Timeline is an owner-only reading of saved confirmations, not an interpretation of historic chats.
const timelineStates=['considering','planned','preference','decided'];
const stampOrNull=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))?s:null;
function unpackTimelineCard(row){
  let data;try{data=JSON.parse(row?.body);}catch{return null;}
  if(!data||typeof data.topic!=='string'||typeof data.value!=='string'||!timelineStates.includes(data.state)||
    !Number.isSafeInteger(data.source)||data.source<1||!Number.isSafeInteger(data.line)||data.line<1)return null;
  return {source:data.source,line:data.line,topic:data.topic,value:data.value,state:data.state,rev:row.rev,confirmedAt:stampOrNull(row.created_at),...(data.span?{span:data.span}:{})};
}
function timelineEvidence(row,entry){
  if(!row)return {status:'missing',source:entry.source,line:entry.line};
  const base={source:entry.source,line:entry.line,title:row.title,
    recordedAt:stampOrNull(row.created_at),sourceTime:null,timeBasis:null,
    sourceVersion:row.rev,olderSourceVersion:row.active!==1};
  let quote,author='note';
  if(row.source_key.startsWith('archive-')){
    const records=archiveRecords(row.body);
    if(!records)return {...base,status:'legacy'};
    const m=records.find(x=>entry.line>=x.line&&entry.line<x.line+lines(x.text).length);
    if(!m||m.author!=='user'||m.branch!=='selected')return {...base,status:'unverified'};
    quote=lines(m.text)[entry.line-m.line];author='user';
    base.sourceTime=stampOrNull(m.time);base.timeBasis=base.sourceTime?'archive-message':null;
    base.branch=m.branch;base.attachmentCoverage=m.attachmentCoverage;
  }else if(row.source_key.startsWith(CHAT)){
    quote=lines(splitTurn(row).user)[entry.line-2];author='user';
    base.sourceTime=stampOrNull(row.original_at);base.timeBasis=base.sourceTime?'site-utterance':null;
  }else{
    quote=lines(row.body)[entry.line-1];author=row.source_key.startsWith('document-')?'document':'note';
  }
  if(entry.span!==undefined)quote=exactQuoteSpan(quote,entry.span);
  if(typeof quote!=='string'||!quote.trim())return {...base,status:'unverified'};
  return {...base,status:'linked',author,...(entry.span?{span:entry.span}:{}),quote:quote.slice(0,300),truncated:quote.length>300};
}
function timelineChange(current,previous){
  if(!previous)return current.rev===1?'first':'gap';
  if(previous.rev+1!==current.rev)return 'gap';
  const state=previous.state!==current.state,value=previous.value!==current.value;
  return state&&value?'state-and-value':state?'state':value?'value':'confirmed-again';
}
async function cognitiveTimeline(db,owner,p){
  const policy=await governance(db,owner);
  if(!policy.enabled)return {paused:true,entries:[],next:null};
  if(p.state!=null&&!timelineStates.includes(p.state))fail('请选择有效的记忆状态。');
  const topic=p.topic==null||p.topic===''?'':norm(picker(p.topic,55));
  const cursor=p.before==null?Number.MAX_SAFE_INTEGER:safeID(p.before);
  const rows=(await db.prepare(`WITH page AS (
    SELECT v.id,v.source_key,v.rev,v.body,v.created_at,
      (SELECT prev.id FROM note_versions prev WHERE prev.owner=v.owner AND prev.source_key=v.source_key AND prev.rev<v.rev
       ORDER BY prev.rev DESC LIMIT 1) AS prev_id,
      v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key) AS current
    FROM note_versions v WHERE v.owner=? AND v.source_key>=? AND v.source_key<?
      AND v.id<? AND (?='' OR instr(substr(v.source_key,9),?)>0)
      AND (? IS NULL OR json_extract(v.body,'$.state')=?) ORDER BY v.id DESC LIMIT 13
  )
  SELECT page.*,prev.rev AS prev_rev,prev.body AS prev_body,prev.created_at AS prev_at
  FROM page LEFT JOIN note_versions prev ON prev.owner=? AND prev.id=page.prev_id ORDER BY page.id DESC`)
    .bind(owner,MEM,MEM.slice(0,-1)+'.',cursor,topic,topic,p.state??null,p.state??null,owner).all()).results;
  const versions=rows.slice(0,12).flatMap(r=>{
    const entry=unpackTimelineCard(r);if(!entry)return [];
    const previous=unpackTimelineCard({body:r.prev_body,rev:r.prev_rev,created_at:r.prev_at});
    return [{id:r.id,entry,previous,current:r.current===1}];
  });
  const ids=[...new Set(versions.flatMap(x=>[x.entry.source,...(x.previous?[x.previous.source]:[])]))];
  const sources=ids.length?(await db.prepare(`SELECT s.id,s.title,s.source_key,s.body,s.created_at,s.rev,
      s.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=s.owner AND z.source_key=s.source_key) AS active,
      (SELECT o.created_at FROM note_versions o WHERE o.owner=s.owner AND o.source_key=s.source_key AND o.rev=1) AS original_at,
      CASE WHEN substr(s.source_key,1,10)='~dialogue-' THEN (SELECT o.body FROM note_versions o WHERE o.owner=s.owner AND o.source_key=s.source_key AND o.rev=1) END AS original_body
    FROM note_versions s WHERE s.owner=? AND s.id IN (${ids.map(()=>'?').join(',')})
     AND (substr(s.source_key,1,1)<>'~' OR substr(s.source_key,1,10)=?)`).bind(owner,...ids,CHAT).all()).results:[];
  const latest=await governance(db,owner);
  if(!latest.enabled||latest.revision!==policy.revision)return {paused:true,entries:[],next:null};
  const byId=new Map(sources.map(s=>[s.id,s]));
  const enrich=e=>({...e,evidence:timelineEvidence(byId.get(e.source),e)});
  return {paused:false,entries:versions.map(({id,entry,previous,current})=>({
    id,current,change:timelineChange(entry,previous),after:enrich(entry),before:previous?enrich(previous):null
  })),next:rows.length>12?rows[11].id:null,excludedInvalid:rows.slice(0,12).length-versions.length};
}

// Dialogue can read a previously approved decision pair; it is not a model
// prompt, a curator proposal, or a write. Read only an immediately adjacent pair.
const DECISION_COMPARE='/api/agent/decision-compare';
async function decisionPairRows(db,owner,id){
  return (await db.prepare(`SELECT a.id,a.rev,a.body,a.created_at,b.id AS prior_id,
      b.rev AS prior_rev,b.body AS prior_body,b.created_at AS prior_at
    FROM note_versions a JOIN note_versions b ON b.owner=a.owner AND b.source_key=a.source_key AND b.rev=a.rev-1
    WHERE a.owner=? AND a.source_key>=? AND a.source_key<?
      AND a.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=a.owner AND z.source_key=a.source_key)
      AND json_extract(a.body,'$.state')='decided' AND json_extract(b.body,'$.state')='decided'
      AND json_extract(a.body,'$.value')<>json_extract(b.body,'$.value')
      ${id===null?'':'AND a.id=?'}
    ORDER BY a.id DESC LIMIT 21`).bind(owner,MEM,MEM.slice(0,-1)+'.',...(id===null?[]:[id])).all()).results;
}
function dialogueDecisionPair(row){
  if(!row)return null;
  const after=unpackTimelineCard(row),before=unpackTimelineCard({body:row.prior_body,rev:row.prior_rev,created_at:row.prior_at});
  return after&&before&&norm(after.topic)===norm(before.topic)&&
    (before.source!==after.source||before.line!==after.line||
      before.span?.start!==after.span?.start||before.span?.end!==after.span?.end)?{before,after}:null;
}
// Only accept an explicit same-topic reason in the same user message as the
// approved decision. Adjacent turns or a copied example are not explanations.
async function dialogueDecisionReason(db,owner,after){
  const row=await verifiedSource(db,owner,after.source);
  if(!row)return null;
  let message,copied,first;
  if(row.source_key.startsWith(CHAT)){
    message=splitTurn(row).user;first=2;
    copied=await dialogueCopySpans(db,owner,row.id);
  }else if(row.source_key.startsWith('archive-')){
    copied=new Set();
    for(const record of archiveRecords(row.body)??[]){
      if(record.line>after.line)break;
      if(record.branch!=='selected'||record.split)continue;
      if(record.line===after.line&&record.author==='user'){
        message=record.text;first=record.line;break;
      }
      if(record.author==='assistant')for(const text of assistantSpans([record.text]))copied.add(text);
    }
  }
  if(!message||first!==after.line||after.span||quotedExternalCritique(message))return null;
  const parts=lines(message);
  if(parts.length!==2||parts.some(t=>copied.has(assistantLine(t))))return null;
  const decision=parseMemoryClause(parts[0]);
  const reason=/^\s*(?:我改动的原因|改动原因)[：:]\s*([^：:；;]{1,36})[：:]\s*([^：:；;?？“”「」『』"`<>]{2,200})$/u.exec(parts[1]);
  if(decision?.state!=='decided'||norm(decision.label)!==norm(after.topic)||
     !reason||norm(reason[1])!==norm(after.topic)||reason[2].trim().length<2)return null;
  const evidence=await reviewEvidence(db,owner,row.id,first+1);
  return evidence.status==='linked'&&evidence.author==='user'&&!evidence.truncated&&evidence.quote===parts[1]?evidence:null;
}
async function dialogueDecisionCompare(db,owner,p){
  const listing=p.action==='list';
  if(listing?Object.keys(p).length!==1:p.action!=='view'||Object.keys(p).length!==4||
    !Number.isSafeInteger(p.policyRevision)||p.policyRevision<0)fail('请选择一个已确认的决策变化。');
  const id=listing?null:safeID(p.id), prior=listing?null:safeID(p.prior);
  const policy=await governance(db,owner);
  if(!policy.enabled)return {paused:true};
  if(!listing&&policy.revision!==p.policyRevision)return {changed:true};
  const rows=await decisionPairRows(db,owner,id);
  if(listing){
    const choices=rows.slice(0,20).flatMap(row=>{
      const pair=dialogueDecisionPair(row);
      return pair?[{id:row.id,prior:row.prior_id,topic:pair.after.topic}]:[];
    });
    const now=await governance(db,owner);
    if(!now.enabled)return {paused:true};
    if(now.revision!==policy.revision)return {changed:true};
    return {choices,policyRevision:policy.revision,truncated:rows.length>20};
  }
  const row=rows[0],pair=dialogueDecisionPair(row);
  if(!pair||row.prior_id!==prior)return {changed:true};
  const [oldEvidence,newEvidence]=await Promise.all([pair.before,pair.after].map(c=>reviewEvidence(db,owner,c.source,c.line,c.span)));
  const linked=[oldEvidence,newEvidence].every(x=>x.status==='linked'&&x.author==='user');
  const reason=linked?await dialogueDecisionReason(db,owner,pair.after):null;
  const [fresh]=await decisionPairRows(db,owner,id);
  const now=await governance(db,owner);
  if(!now.enabled)return {paused:true};
  if(now.revision!==policy.revision||fresh?.prior_id!==prior)return {changed:true};
  if(!linked)return {unavailable:true};
  return {topic:pair.after.topic,before:{...pair.before,evidence:oldEvidence},after:{...pair.after,evidence:newEvidence},reason};
}
