// Owner-only durable learning inbox. It stores pointers rather than a second
// copy of a conversation. Only normal explicit curator confirmation can write
// an approved memory/graph fact.
const LEARN='~learn-', LEARN_HIDE='~hide-learn-', ARCHIVE_JOB='~archive-curation', ARCHIVE_LEASE='~archive-run-lease';
const PAUSE_REPLY='这条原话已保存。管事人已暂停分身调用，未读取你的画像或发送给模型。';
function pendingLearningKey(source){return LEARN+source;}
async function insertLearningPointers(db,owner,source,choices,policy,archiveJob=null,leaseBody=null){
  const offset=archiveJob===null?1:0;
  const picks=[...new Set(choices.filter(c=>c.label).map(c=>c.line+offset))].sort((a,b)=>a-b);
  if(!policy.enabled||!picks.length)return false;
  const body=JSON.stringify({source,lines:picks});
  const saved=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,'待确认记忆索引',?,'[]',?, ?,1
    WHERE EXISTS (SELECT 1 FROM note_versions s WHERE s.owner=? AND s.id=? AND (
      (? IS NULL AND substr(s.source_key,1,10)=? AND s.rev=2) OR
      (? IS NOT NULL AND substr(s.source_key,1,8)='archive-' AND s.rev=(SELECT MAX(n.rev) FROM note_versions n WHERE n.owner=s.owner AND n.source_key=s.source_key))
    ))
      AND (? IS NULL OR EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND body=?))
      AND NOT EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND body=?
        AND json_extract(body,'$.expires')>CAST(strftime('%s','now') AS INTEGER)))
      AND COALESCE((SELECT rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1),0)=?
      AND COALESCE((SELECT json_extract(body,'$.enabled') FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1),1)=1
    ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
    .bind(owner,pendingLearningKey(source),body,await hash(body),new Date().toISOString(),owner,source,archiveJob,CHAT,archiveJob,archiveJob,owner,ARCHIVE_JOB,archiveJob,owner,archiveJob?consultKey(JSON.parse(archiveJob),source):null,leaseBody,owner,ARCHIVE_LEASE,leaseBody,
      owner,GOVERNANCE_KEY,policy.revision,owner,GOVERNANCE_KEY).first();
  return !!saved;
}

// This route only manages a process-local, finite scope. It cannot run
// the scan via HTTP or admit callers in a hosted Worker.
async function standaloneChangeCheckAPI(db,owner,p,localProcess){
  const check=localProcess?.changeCheck;
  if(!check)fail('只有无 Docker 本机独立版允许此操作。',404);
  const grantFields=['action','expected','confirm'];
  const allowed={view:['action'],grant:grantFields,'grant-window':grantFields,revoke:['action','id','confirm']};
  if(!Object.hasOwn(allowed,p.action)||Object.keys(p).some(key=>!allowed[p.action].includes(key)))
    fail('不支持的检查操作。');
  const policy=await governance(db,owner),revision=policy.revision;
  if(!policy.enabled){check.view(revision);return {state:'paused'};}
  if(p.action==='view')return {...check.view(revision),revision};
  if(p.confirm!==true)fail('请确认这次本机操作。');
  if(p.action==='revoke'){
    if(typeof p.id!=='string'||!chatIT.test(p.id)||!check.revoke(revision,p.id))fail('这次许可已停止或变化。',409);
    return {state:'idle',revision};
  }
  if(p.expected!==revision)fail('管事人权限刚变化，请刷新。',409);
  const next=check.grant(revision,p.action==='grant-window');
  if(!next)fail('已有获准的检查，不会重复运行。',409);
  return {...next,revision};
}
export async function runStandaloneChangeCheck(env,owner,revision,deadline,now=Date.now){
  if(env.TWIN_OFFLINE!==true||!env.TWIN_LOCAL_PROCESS?.changeCheck||now()>=deadline)return null;
  const db=env.DB,policy=await governance(db,owner);
  if(!policy.enabled||policy.revision!==revision||now()>=deadline)return null;
  const result=await learningInbox(db,owner,'inbox',{});
  const current=await governance(db,owner);
  if(result.paused||!current.enabled||current.revision!==revision||now()>=deadline)return null;
  return result.items.reduce((count,row)=>count+(row.changes?.length??0),0);
}
async function learningInbox(db,owner,op,p,localProcess=null){
  if(op==='local-check')return standaloneChangeCheckAPI(db,owner,p,localProcess);
  if(op==='archives'&&p.action==='revoke')return revokeArchiveLease(db,owner,p);
  const policy=await governance(db,owner);
  if(!policy.enabled)return {paused:true,items:[]};
  if(op==='archives')return archiveCuration(db,owner,p,policy,{localProcess});
  if(op==='backfill'){
    if(p.confirm!==true)fail('请选择并确认检查旧站内对话。');
    const cursor=p.before==null?Number.MAX_SAFE_INTEGER:safeID(p.before);
    const rows=(await db.prepare(`SELECT v.id,v.body,v.rev,o.body AS original_body,o.id AS original_id FROM note_versions v
      JOIN note_versions o ON o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1
      WHERE v.owner=? AND substr(v.source_key,1,10)=? AND v.rev=2 AND v.id<?
      AND NOT EXISTS(SELECT 1 FROM note_versions q WHERE q.owner=v.owner AND q.source_key=?||v.id)
      ORDER BY v.id DESC LIMIT 13`).bind(owner,CHAT,cursor,LEARN).all()).results;
    let checked=0,added=0;
    for(const row of rows.slice(0,12)){
      const {user,reply}=splitTurn(row);checked++;
      if(reply===PAUSE_REPLY)continue;
      const candidates=curator.examine(user,false,await dialogueCopySpans(db,owner,row.original_id));
      if(await insertLearningPointers(db,owner,row.id,candidates,policy))added++;
    }
    return {checked,added,next:rows.length>12?rows[11].id:null};
  }
  if(op==='dismiss'){
    if(typeof p.hidden!=='boolean'||p.confirm!==true)fail('请选择待审核项。');
    const source=safeID(p.source),line=safeID(p.line);
    const found=await db.prepare(`SELECT q.id FROM note_versions q JOIN json_each(CASE WHEN json_valid(q.body) THEN q.body ELSE '{}' END,'$.lines') j
      JOIN note_versions s ON s.owner=q.owner AND s.id=?
      WHERE q.owner=? AND q.source_key=? AND j.value=?`).bind(source,owner,pendingLearningKey(source),line).first();
    if(!found)fail('这个候选或来源已不存在。',404);
    const body=JSON.stringify({source,line,hidden:p.hidden});
    const key=LEARN_HIDE+source+'-'+line;
    const previous=await db.prepare('SELECT body,rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,key).first();
    if(previous?.body===body||(!previous&&!p.hidden))return {saved:true,hidden:p.hidden};
    const written=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT ?,?,'待审候选处理记录',?,'[]',?,?,?
      WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=?)
        AND EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=?)
      ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`).bind(owner,key,body,await hash(body),new Date().toISOString(),
        (previous?.rev??0)+1,owner,source,owner,found.id).first();
    if(!written)fail('候选已经变化，请刷新。',409);
    return {saved:true,hidden:p.hidden};
  }
  const cut=p.before??null;
  const beforeId=cut==null?Number.MAX_SAFE_INTEGER:safeID(cut.id);
  const beforeLine=cut==null?1:safeID(cut.line);
  const hidden=p.hidden===true?1:0;
  const results=(await db.prepare(`SELECT q.id AS inbox,s.id AS source,s.body,s.rev,s.source_key,s.created_at,j.value AS line,
      CASE WHEN substr(s.source_key,1,10)='~dialogue-' THEN (SELECT o.body FROM note_versions o WHERE o.owner=s.owner AND o.source_key=s.source_key AND o.rev=1) END AS original_body,
      (SELECT json_group_array(json_extract(m.body,'$.span.start')||':'||json_extract(m.body,'$.span.end')) FROM note_versions m
        WHERE m.owner=q.owner AND substr(m.source_key,1,8)=? AND json_extract(m.body,'$.source')=s.id
          AND json_extract(m.body,'$.line')=j.value AND json_type(m.body,'$.span')='object') AS covered
    FROM note_versions q JOIN json_each(CASE WHEN json_valid(q.body) THEN q.body ELSE '{}' END,'$.lines') j
    JOIN note_versions s ON s.owner=q.owner AND s.id=json_extract(CASE WHEN json_valid(q.body) THEN q.body ELSE '{}' END,'$.source') AND
    ((substr(s.source_key,1,10)=? AND s.rev=2) OR (substr(s.source_key,1,8)='archive-' AND
      s.rev=(SELECT MAX(n.rev) FROM note_versions n WHERE n.owner=s.owner AND n.source_key=s.source_key)))
    WHERE q.owner=? AND substr(q.source_key,1,?)=? AND q.rev=1
      AND (q.id<? OR(q.id=? AND j.value>?))
      AND COALESCE((SELECT json_extract(h.body,'$.hidden') FROM note_versions h WHERE h.owner=q.owner
        AND h.source_key=?||s.id||'-'||j.value ORDER BY h.rev DESC LIMIT 1),0)=?
      AND NOT EXISTS(SELECT 1 FROM note_versions m WHERE m.owner=q.owner AND substr(m.source_key,1,8)=?
        AND json_extract(CASE WHEN json_valid(m.body) THEN m.body ELSE '{}' END,'$.source')=s.id AND json_extract(CASE WHEN json_valid(m.body) THEN m.body ELSE '{}' END,'$.line')=j.value AND json_type(m.body,'$.span') IS NULL)
    ORDER BY q.id DESC,j.value ASC LIMIT 17`)
    .bind(MEM,CHAT,owner,LEARN.length,LEARN,beforeId,beforeId,beforeLine,LEARN_HIDE,hidden,MEM).all()).results;
  const items=results.slice(0,16).flatMap(({source,body,rev,line,source_key,created_at,original_body,covered})=>{
    const archive=source_key.startsWith('archive-');
    let quote,time=created_at;
    if(!archive){const user=splitTurn({body,rev,original_body}).user;if(explicitFiction(user))return [];quote=lines(user)[line-2];if(quote===undefined)return [];}
    else{
      const msg=archiveRecords(body)?.find(m=>m.author==='user'&&m.branch==='selected'&&!m.split&&line>=m.line&&line<m.line+lines(m.text).length);
      if(!msg||explicitFiction(msg.text))return [];
      quote=lines(msg.text)[line-msg.line];time=msg.time;
    }
    const splits=separatedMemoryClauses(quote).filter(x=>x.span&&parseMemoryClause(x.quote)?.label);
    const done=new Set(JSON.parse(covered??'[]'));
    const remaining=splits.filter(x=>!done.has(x.span.start+':'+x.span.end)).length;
    if(splits.length&&!remaining)return [];
    return [{source,line,time,quote,...(archive?{origin:'archive'}:{}),...(splits.length?{remaining}:{})}];
  });
  // The existing changes scan is the authority for latest, unambiguous,
  // same-topic statements. Project it onto this page only; never persist it.
  if(!hidden&&items.some(item=>!item.origin)){
    const compare=await dialogueChanges(db,owner);
    if(compare.paused)return {paused:true,items:[]};
    const changes=new Map();
    for(const c of compare.changes){
      if(!c.current||norm(c.value)===norm(c.current.value))continue;
      const key=c.source+':'+c.line;
      if(!changes.has(key))changes.set(key,[]);
      changes.get(key).push(c);
    }
    for(const item of items){
      if(item.origin)continue;
      const matching=(changes.get(item.source+':'+item.line)??[])
        .filter(c=>c.span?exactQuoteSpan(item.quote,c.span)===c.quote:item.quote.trim()===c.quote.trim());
      if(matching.length)item.changes=matching;
    }
  }
  const now=await governance(db,owner);
  if(!now.enabled||now.revision!==policy.revision)return {paused:true,items:[]};
  return {paused:false,items,hidden:!!hidden,...(localProcess?.changeCheck?{localCheckAvailable:true}:{}),next:results.length>16?{id:results[15].inbox,line:results[15].line}:null};
}

const CURATION_BATCH=4, CURATION_SELECTION=40;
const narrowJob=(j)=>j?{id:j.id,total:j.ids.length,cursor:j.cursor,withCandidates:j.withCandidates,skipped:j.skipped,done:j.cursor===j.ids.length}:null;
const LEASE_SECONDS=300, MAX_CONTINUOUS_BATCHES=3, LOCAL_LEASE_SECONDS=120;
const secondsNow=()=>Math.floor(Date.now()/1000);
function activeArchiveLease(row,job,policy,epoch=null){
  if(!row||!job||!policy.enabled)return null;
  const lease=JSON.parse(row.body);
  const modeValid=lease.mode==='owner-page'||(epoch!==null&&lease.mode==='owner-local-process'&&lease.epoch===epoch);
  return modeValid&&lease.job===job.id&&lease.gov===policy.revision&&
    lease.expires>secondsNow()&&lease.end>job.cursor&&job.cursor<job.ids.length?lease:null;
}
function leaseView(lease,job){
  return lease?{id:lease.id,...(lease.mode==='owner-local-process'?{mode:'local-process'}:{}),expiresAt:new Date(lease.expires*1000).toISOString(),remainingBatches:Math.ceil((lease.end-job.cursor)/CURATION_BATCH)}:null;
}
async function revokeArchiveLease(db,owner,p){
  if(p.confirm!==true||typeof p.lease!=='string'||!chatIT.test(p.lease))fail('请选择要撤销的整理许可。');
  await db.prepare(`DELETE FROM note_versions WHERE owner=? AND source_key=? AND json_extract(body,'$.id')=?`)
    .bind(owner,ARCHIVE_LEASE,p.lease).run();
  return {revoked:true};
}
async function createArchiveLease(db,owner,p,policy,job,jobBody,prior,live,localProcess){
  const local=p.action==='grant-local',max=local?2:MAX_CONTINUOUS_BATCHES;
  if(local&&!localProcess)fail('只有无 Docker 本机独立版允许此操作。',404);
  if(!Number.isSafeInteger(p.batches)||p.batches<1||p.batches>max||job.cursor!==p.cursor||job.cursor>=job.ids.length)
    fail('许可批数不符，或任务刚变化。请刷新后重试。',409);
  if(live)fail('已有整理许可。请继续或先撤销。',409);
  const lease={id:crypto.randomUUID(),job:job.id,gov:policy.revision,mode:local?'owner-local-process':'owner-page',
    ...(local?{epoch:localProcess.epoch}:{}),expires:secondsNow()+(local?LOCAL_LEASE_SECONDS:LEASE_SECONDS),
    end:Math.min(job.ids.length,job.cursor+p.batches*CURATION_BATCH)};
  const body=JSON.stringify(lease);
  const wrote=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,'本页连续整理许可',?,'[]',?,?,1
    WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND body=?)
      AND COALESCE((SELECT rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1),0)=?
      AND ((? IS NULL AND NOT EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=?)) OR
        EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND body=?))
    ON CONFLICT(owner,source_key,rev) DO UPDATE SET body=excluded.body,content_hash=excluded.content_hash,created_at=excluded.created_at
    RETURNING id`).bind(owner,ARCHIVE_LEASE,body,await hash(body),new Date().toISOString(),
      owner,ARCHIVE_JOB,jobBody,owner,GOVERNANCE_KEY,policy.revision,prior?.body??null,owner,ARCHIVE_LEASE,owner,ARCHIVE_LEASE,prior?.body??null).first();
  if(!wrote)fail('任务或权限变更，请刷新。',409);
  if(local)localProcess.wake();
  return {job:narrowJob(job),lease:leaseView(lease,job)};
}
async function analyzeSelectedArchive(db,owner,source){
  const row=await db.prepare(`SELECT v.body FROM note_versions v WHERE owner=? AND id=? AND substr(v.source_key,1,8)='archive-'
    AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)`).bind(owner,source).first();
  const records=row?archiveRecords(row.body):null;
  if(!records?.some(x=>x.branch==='selected'))return null;
  return curator.examine(row.body,true).filter(c=>c.label);
}
// Called directly by the standalone process, never from an HTTP route.
export async function runStandaloneArchiveBatch(env,owner){
  const localProcess=env.TWIN_OFFLINE===true?env.TWIN_LOCAL_PROCESS:null;
  if(!localProcess)return false;
  const db=env.DB,policy=await governance(db,owner);
  if(!policy.enabled)return false;
  const row=await latestFeedback(db,owner,ARCHIVE_JOB);
  if(!row)return false;
  const job=JSON.parse(row.body),granted=await latestFeedback(db,owner,ARCHIVE_LEASE);
  const lease=activeArchiveLease(granted,job,policy,localProcess.epoch);
  if(lease?.mode!=='owner-local-process')return false;
  const {lease:more}=await archiveCuration(db,owner,{action:'continue-local',job:job.id,cursor:job.cursor,lease:lease.id,confirm:true},policy,
    {localProcess,fromProcess:true});
  return more?.mode==='local-process';
}
async function archiveCuration(db,owner,p,policy,{localProcess=null,fromProcess=false}={}){
  if(p.action==='continue-local'&&!fromProcess)fail('本机整理只能由当前程序运行。',404);
  const epoch=localProcess?.epoch??null;
  const active=await latestFeedback(db,owner,ARCHIVE_JOB);
  const job=active?JSON.parse(active.body):null;
  const prior=job?await latestFeedback(db,owner,ARCHIVE_LEASE):null;
  const lease=activeArchiveLease(prior,job,policy,epoch);
  if(p.action==='view'){
    if(job)return {job:narrowJob(job),lease:leaseView(lease,job),
      ...(localProcess?{localProcessAvailable:true,localProcessStopped:lease?.mode==='owner-local-process'&&localProcess.stopped()}:{})};
    const search=typeof p.search==='string'?norm(p.search).slice(0,80):'';
    const cursor=p.before==null?Number.MAX_SAFE_INTEGER:safeID(p.before);
    const rows=(await db.prepare(`SELECT v.id,v.title,v.rev FROM note_versions v WHERE owner=? AND v.id<?
      AND source_key>='archive-' AND source_key<'archive-~'
      AND substr(v.body,1,?)=? AND (?='' OR instr(lower(v.title),?)>0)
      AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
      ORDER BY v.id DESC LIMIT 21`).bind(owner,cursor,ARCHIVE_V2.length+1,ARCHIVE_V2+'\n',search,search).all()).results;
    // SQLite's substr counts code points; the marker is BMP-only.
    return {job:null,sources:rows.slice(0,20),next:rows.length>20?rows[19].id:null};
  }
  if(['consult-view','consult-start','consult-resume','consult-cancel'].includes(p.action)){
    if(!job||p.job!==job.id||p.cursor!==job.cursor)fail('这项整理已改变，请刷新。',409);
    if(lease?.mode==='owner-local-process'&&p.action!=='consult-view')fail('请先撤销本机后台许可，再处理协调。',409);
    return archiveConsultation(db,owner,p,policy,job,active.body);
  }
  if(p.confirm!==true)fail('请先确认这次归档整理。');
  if(p.action==='start'){
    if(job)fail('已有归档整理任务，请先继续或关闭。',409);
    if(!Array.isArray(p.ids)||!p.ids.length||p.ids.length>CURATION_SELECTION)fail('选 1 至 40 个归档版本。');
    const ids=[...new Set(p.ids.map(safeID))];
    const rows=(await db.prepare(`SELECT v.id FROM note_versions v WHERE owner=? AND id IN (
      ${ids.map(()=>'?').join(',')}) AND substr(v.source_key,1,8)='archive-' AND substr(v.body,1,?)=?
      AND v.rev=(SELECT MAX(n.rev) FROM note_versions n WHERE n.owner=v.owner AND n.source_key=v.source_key)`)
      .bind(owner,...ids,ARCHIVE_V2.length+1,ARCHIVE_V2+'\n').all()).results;
    if(rows.length!==ids.length)fail('选中的资料不存在、不是新版档案，或已换版本。',409);
    const next={id:crypto.randomUUID(),ids,cursor:0,withCandidates:0,skipped:0};
    const body=JSON.stringify(next);
    const inserted=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT ?,?,'归档整理进度',?,'[]',?,?,1
      WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
      ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
      .bind(owner,ARCHIVE_JOB,body,await hash(body),new Date().toISOString(),owner,GOVERNANCE_KEY,policy.revision).first();
    if(!inserted)fail('权限或已有任务刚变化，请刷新。',409);
    return {job:narrowJob(next)};
  }
  if(!job||job.id!==p.job)fail('这项整理已改变，请刷新。',409);
  if(p.action==='preview-batch'){
    if(p.cursor!==job.cursor)fail('任务进度刚变化，请刷新。',409);
    const ids=job.ids.slice(job.cursor,job.cursor+CURATION_BATCH);
    const counts={checked:ids.length,withCandidates:0,skipped:0,candidates:0};
    for(const id of ids){
      const current=await governance(db,owner);
      if(!current.enabled||current.revision!==policy.revision)fail('管事人权限已变更。',409);
      const list=await analyzeSelectedArchive(db,owner,id);
      if(!list){counts.skipped++;continue;}
      if(list.length){counts.withCandidates++;counts.candidates+=list.length;}
    }
    const current=await governance(db,owner),latest=await latestFeedback(db,owner,ARCHIVE_JOB);
    if(!current.enabled||current.revision!==policy.revision||latest?.body!==active.body)fail('任务或权限已变化，请刷新后再预览。',409);
    return {job:narrowJob(job),preview:counts};
  }
  if(p.action==='grant'||p.action==='grant-local')return createArchiveLease(db,owner,p,policy,job,active.body,prior,lease,localProcess);
  if(p.action==='close'){
    const del=await db.prepare('DELETE FROM note_versions WHERE owner=? AND source_key=? AND body=?').bind(owner,ARCHIVE_JOB,active.body).run();
    if(!del.meta?.changes)fail('任务进度刚变化，请刷新。',409);
    return {job:null};
  }
  const automatic=p.action==='continue-page'||p.action==='continue-local';
  if((!automatic&&p.action!=='step')||p.cursor!==job.cursor)fail('任务进度刚变化，请刷新。',409);
  if(!automatic&&lease?.mode==='owner-local-process')fail('请先撤销本机后台许可，再手动推进。',409);
  if(automatic&&(!lease||p.lease!==lease.id||
    lease.mode!==(fromProcess?'owner-local-process':'owner-page')))fail('整理许可已失效、撤销或不适用于此操作。',409);
  const leaseBody=automatic?prior.body:null;
  if(job.cursor===job.ids.length)return {job:narrowJob(job)};
  const next={...job};
  const batchEnd=Math.min(job.ids.length,job.cursor+CURATION_BATCH,automatic?lease.end:job.ids.length);
  for(const source of job.ids.slice(job.cursor,batchEnd)){
    const checkpoint=await latestFeedback(db,owner,consultKey(job,source));
    if(checkpoint&&!await latestFeedback(db,owner,pendingLearningKey(source)))
      fail('这一份已有管事人协调，请先继续或取消，普通批次不会越过协调。',409);
    if(automatic){
      const current=await governance(db,owner),permit=await latestFeedback(db,owner,ARCHIVE_LEASE);
      if(!activeArchiveLease(permit,job,current,epoch)||permit.body!==leaseBody)fail('本页许可已撤销、过期或暂停。',409);
    }
    const candidates=await analyzeSelectedArchive(db,owner,source);
    next.cursor++;
    if(!candidates){next.skipped++;continue;}
    if(candidates.length){
      await insertLearningPointers(db,owner,source,candidates,policy,active.body,leaseBody);
      if(await latestFeedback(db,owner,pendingLearningKey(source)))next.withCandidates++;
    }
  }
  const body=JSON.stringify(next);
  const written=await db.prepare(`UPDATE note_versions SET body=?,content_hash=?,created_at=?
    WHERE owner=? AND source_key=? AND body=?
      AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
      AND (? IS NULL OR EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND body=?
        AND json_extract(body,'$.expires')>CAST(strftime('%s','now') AS INTEGER)))
      AND NOT EXISTS(SELECT 1 FROM json_each(?) selected
        JOIN note_versions c ON c.owner=? AND c.source_key=? || selected.value
        WHERE NOT EXISTS(SELECT 1 FROM note_versions q WHERE q.owner=c.owner AND q.source_key=? || selected.value)) RETURNING id`)
    .bind(body,await hash(body),new Date().toISOString(),owner,ARCHIVE_JOB,active.body,owner,GOVERNANCE_KEY,policy.revision,
      leaseBody,owner,ARCHIVE_LEASE,leaseBody,JSON.stringify(job.ids.slice(job.cursor,batchEnd)),owner,CONSULT+job.id+'-',LEARN).first();
  if(!written)fail('任务或权限已变化。已写入的候选不会重复，请刷新后继续。',409);
  return {job:narrowJob(next),lease:leaseView(activeArchiveLease(prior,next,policy,epoch),next)};
}
