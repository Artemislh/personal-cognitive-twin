// A narrow Harness workflow. The optional standalone wake can only propose evidence, never approve or deliver it.
const CONSULT='~trace-consult-';
const consultKey=(job,source)=>CONSULT+job.id+'-'+source;
function consultationView(c, marker){
  if(!c)return null;
  return {run:c.run,state:marker?.run===c.run?'pending':'checkpoint',issue:'archive-chronology-conflict',
    roles:['curator','manager'],disposition:'retain-current-queue-review-only',
    next:c.next,prior:c.prior};
}
async function archiveConsultation(db,owner,p,policy,job,jobBody){
  const source=job.ids[job.cursor];
  if(!source)return {consultation:null};
  const key=consultKey(job,source);
  const checkpoint=await latestFeedback(db,owner,key);
  const c=checkpoint?JSON.parse(checkpoint.body):null;
  const marker=await latestFeedback(db,owner,pendingLearningKey(source));
  const queued=marker?JSON.parse(marker.body):null;
  if(p.action==='consult-view')return {consultation:consultationView(c,queued),
    revoked:!!c&&(c.policy!==policy.revision||c.expires<=secondsNow())};
  if(p.confirm!==true)fail('请确认这次角色协调。');
  if(p.action==='consult-cancel'){
    if(!c||p.run!==c.run)fail('找不到这次协调。',404);
    if(marker)fail('候选已经生成；请在待审核记忆中忽略。',409);
    const removed=await db.prepare(`DELETE FROM note_versions WHERE owner=? AND source_key=? AND body=?
       AND NOT EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=?)`)
      .bind(owner,key,checkpoint.body,owner,pendingLearningKey(source)).run();
    if(removed.meta?.changes!==1)fail('候选状态刚变化，请重新查看。',409);
    return {cancelled:true};
  }
  if(p.action==='consult-start'){
    if(c)return {consultation:consultationView(c,queued),revoked:c.policy!==policy.revision||c.expires<=secondsNow()};
    if(marker)fail('这份档案已有待审核记录，请直接核对。',409);
    const s=await verifiedSource(db,owner,source);
    const proposed=await analyzeSelectedArchive(db,owner,source);
    if(!s||proposed?.length!==1)fail('这个入口只适用于下一份档案恰好有一项明确候选。其他情况请使用普通批次。',409);
    const choice=proposed[0],mem=ledgerKey(MEM,choice.label);
    const [current]=await memoryRows(db,owner,1,mem);
    const review=await memoryReviewGate(db,owner,s,choice,current,choice.label,policy);
    if(!review.needsReview||review.candidate.evidence.status!=='linked'||review.current.evidence.status!=='linked'||review.current.evidence.olderSourceVersion)
      fail('没有可按本流程协调的归档冲突。请使用普通批次。',409);
    const pointer=e=>({source:e.source,line:e.line,...(e.span?{span:e.span}:{})});
    const run={run:crypto.randomUUID(),source,priorSource:current.source,policy:policy.revision,
      expires:secondsNow()+86400,job:job.id,cursor:job.cursor,memory:current.id,
      next:pointer(review.candidate.evidence),prior:pointer(review.current.evidence),
      from:'curator',decisionBy:'manager',disposition:'retain-current-queue-review-only',issue:'archive-chronology-conflict'};
    const body=JSON.stringify(run);
    await db.prepare(`DELETE FROM note_versions WHERE owner=? AND id IN (
      SELECT id FROM note_versions WHERE owner=? AND source_key>=? AND source_key<?
      AND json_extract(body,'$.expires')<=? ORDER BY id ASC LIMIT 32)`)
      .bind(owner,owner,CONSULT,CONSULT+'~',secondsNow()).run();
    const row=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
     SELECT ?,?,'归档冲突协调',?,'[]',?,?,1
     WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND body=?)
       AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
       AND NOT EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=?)
       AND (SELECT COUNT(*) FROM note_versions v WHERE v.owner=? AND v.id IN (?,?,?)
         AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)) =
         CASE WHEN ?=? THEN 2 ELSE 3 END
     ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`).bind(owner,key,body,await hash(body),
      new Date().toISOString(),owner,ARCHIVE_JOB,jobBody,owner,GOVERNANCE_KEY,policy.revision,owner,pendingLearningKey(source),owner,source,current.source,current.id,source,current.source).first();
    if(!row)fail('协调已改变，请重新查看。',409);
    return {consultation:consultationView(run,null)};
  }
  if(!c||p.run!==c.run)fail('找不到这次协调。',404);
  if(c.policy!==policy.revision||c.expires<=secondsNow())fail('协调权限已变化或过期，请重新处理。',409);
  if(marker){
    if(queued?.run!==c.run)fail('此档案已通过其他流程生成候选。',409);
    return {consultation:consultationView(c,queued),replayed:true};
  }
  const body=JSON.stringify({source,lines:[c.next.line],run:c.run});
  const result=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
   SELECT ?,?,'待确认记忆索引',?,'[]',?,?,1
   WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND body=?)
     AND EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=? AND body=?
       AND json_extract(body,'$.expires')>CAST(strftime('%s','now') AS INTEGER))
     AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
     AND (SELECT COUNT(*) FROM note_versions v WHERE v.owner=? AND v.id IN (?, ?, ?)
       AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)) =
       CASE WHEN ?=? THEN 2 ELSE 3 END
   ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`).bind(owner,pendingLearningKey(source),body,await hash(body),
    new Date().toISOString(),owner,ARCHIVE_JOB,jobBody,owner,key,checkpoint.body,owner,GOVERNANCE_KEY,c.policy,
    owner,source,c.priorSource,c.memory,source,c.priorSource).first();
  if(!result){
    const ready=await latestFeedback(db,owner,pendingLearningKey(source));
    const existing=ready?JSON.parse(ready.body):null;
    if(existing?.run===c.run)return {consultation:consultationView(c,existing),replayed:true};
    fail('来源、权限或当前记忆已变化，未生成候选。请重新核对。',409);
  }
  return {consultation:consultationView(c,JSON.parse(body)),replayed:false};
}

// Dialogue counterpart to the curator flow. One persisted slot per original
// turn; it never writes a new turn, changes a reply, or calls a provider.
const DIALOGUE_REVIEW='~trace-dialogue-review-';
const reviewReason='evidence_gap';
const dialogueDisposition='hold-answer-check-site-evidence-only';
// Each private workflow keeps only immutable pointers and transitions. Neither
// curator nor manager creates facts here; approval only unlocks showing references.
// A clue is an owner-supplied literal span, not a new question and not a
// suggestion from the model. It may locate only a current original body line.
async function dialogueClueCandidates(db,owner,clue){
  const term=clue.toLowerCase();
  const rows=(await db.prepare(`SELECT v.id,v.source_key,v.body,v.rev,v.created_at
    FROM note_versions v WHERE v.owner=? AND substr(v.source_key,1,1)<>'~'
    AND instr(lower(v.body),?)>0
    AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ORDER BY v.id DESC LIMIT 24`).bind(owner,term).all()).results;
  return rows.flatMap(row=>{
    const span=benchSpans(row).find(x=>x.author!=='assistant'&&!x.quotedAssistant&&!x.labeledExternalAdvice&&!x.fiction&&x.text.toLowerCase().includes(term));
    return span?[{id:row.id,line:span.line,author:span.author,sourceVersion:row.rev,via:'owner-clue'}]:[];
  });
}
const dialogueCorrectionStampSQL=`SELECT json_array(COUNT(*),COALESCE(MAX(id),0)) AS stamp FROM note_versions
  WHERE owner=? AND ((source_key>=? AND source_key<?) OR (source_key>=? AND source_key<?))`;
const dialogueCorrectionKeys=owner=>[owner,REJECT,REJECT+'~',FEEDBACK_LINK,FEEDBACK_LINK+'~'];
const dialogueCorrectionStamp=async(db,owner)=>(await db.prepare(dialogueCorrectionStampSQL).bind(...dialogueCorrectionKeys(owner)).first()).stamp;
async function dialogueReview(db,owner,p,manager=false,localWindow=null){
  const op=p.action;
  if(localWindow&&(manager||op!=='curate'||p.clue!==undefined||p.decisionPair!==undefined||!localWindow.active()))fail('本机整理许可已失效。',409);
  if(!(manager?['list','view','decide','revoke']:['view','prepare','curate','resume','discard']).includes(op))fail('请选择有效的追查操作。');
  if(p.clue!==undefined&&(manager||op!=='curate'))fail('线索只用于整理阶段。');
  if(p.decisionPair!==undefined&&(manager||op!=='curate'||p.clue!==undefined))fail('只能在整理阶段明确选择一项决定变化。');
  const policy=await governance(db,owner);
  if(!policy.enabled)return {paused:true};
  if(op==='list'){
    const rows=(await db.prepare(`SELECT body FROM note_versions
      WHERE owner=? AND source_key>=? AND source_key<? AND json_extract(body,'$.flow')=1
      AND json_extract(body,'$.policy')=? AND json_extract(body,'$.expires')>?
      ORDER BY CASE WHEN json_extract(body,'$.state') IN ('proposed','approved') THEN 0 ELSE 1 END, id DESC LIMIT 20`).bind(owner,DIALOGUE_REVIEW,DIALOGUE_REVIEW+'~',policy.revision,secondsNow()).all()).results;
    const latest=await governance(db,owner);
    return latest.enabled&&latest.revision===policy.revision?{runs:rows.map(r=>{
      const {turn,id,state}=JSON.parse(r.body);return {turn,id,state};
    })}:{paused:!latest.enabled,runs:[]};
  }
  const turn=safeID(p.turn),key=DIALOGUE_REVIEW+turn;
  const row=await verifiedSource(db,owner,turn);
  const parts=row?splitTurn(row):null;
  if(!row||!row.source_key.startsWith(CHAT)||row.rev!==2||
      parts.reply!==fallbackReply({memories:[],evidence:[]}))fail('没有可追查的证据缺口对话。',404);
  const old=await latestFeedback(db,owner,key), run=old?JSON.parse(old.body):null;
  const now=()=>Math.floor(Date.now()/1000);
  const scope=()=>run?.policy===policy.revision&&run.expires>now();
  async function currentRefs(refs){
    if(!refs.length)return [];
    const excluded=await rejectedSources(db,owner,parts.user);
    const valid=(await db.prepare(`SELECT v.id,v.rev FROM note_versions v WHERE v.owner=? AND v.id IN (SELECT value FROM json_each(?))
      AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)`)
      .bind(owner,JSON.stringify(refs.map(r=>r.source))).all()).results;
    return refs.filter(r=>!excluded.has(r.source)&&valid.some(v=>v.id===r.source&&(r.version==null||r.version===v.rev)));
  }
  // An explicitly selected comparison is a bounded read, not a new interpretation of the question.
  async function readPair(selection){
    if(!selection||Object.keys(selection).length!==3||
      !['id','prior','policyRevision'].every(k=>Object.hasOwn(selection,k)))fail('请选择当前的一项已确认决定变化。');
    return dialogueDecisionCompare(db,owner,{...selection,action:'view'});
  }
  async function report(entry){
    if(!entry)return {review:null};
    if(entry.policy!==policy.revision||entry.expires<=now())return {review:{id:entry.id,state:'expired'}};
    let refs=[],comparison;
    if((entry.state==='checked'||manager&&['proposed','approved'].includes(entry.state))&&entry.refs.length){
      const stamp=await dialogueCorrectionStamp(db,owner);
      refs=await currentRefs(entry.refs);
      if(entry.decisionPair){
        const pair=refs.length===entry.refs.length?await readPair(entry.decisionPair):null;
        if(!pair?.after)refs=[];
        else comparison=pair;
      }
      if(stamp!==await dialogueCorrectionStamp(db,owner))return {review:{id:entry.id,state:'changed'}};
    }
    const rt=await governance(db,owner);
    if(!rt.enabled||rt.revision!==policy.revision)return {paused:!rt.enabled,review:{id:entry.id,state:'expired'}};
    const live=await latestFeedback(db,owner,key);
    if(!live||JSON.parse(live.body).id!==entry.id)return {review:null};
    if(live.body!==JSON.stringify(entry))return {review:{id:entry.id,state:'changed'}};
    return {review:{id:entry.id,state:entry.state,reason:reviewReason,disposition:dialogueDisposition,refs,...(comparison?{comparison}:{}),
      ...((entry.flow===1)?{flow:1,proposedCount:entry.refs.length}:{}),
      removed:(entry.state==='checked'||manager)&&refs.length<entry.refs.length}};
  }
  if(op==='view')return manager&&p.run!==run?.id?{review:null}:report(run);
  if(p.confirm!==true)fail('请先确认本次追查。');
  if(op==='prepare'){
    if(run&&scope())return report(run);
    const gov=await consultGovernor(db,owner,'dialogue',reviewReason);
    if(gov.status!=='routed')fail('管事人没有授权这次追查。',409);
    const next={turn,id:crypto.randomUUID(),flow:1,policy:policy.revision,expires:now()+86400,state:'checkpoint',
      reason:reviewReason,requestedBy:'dialogue',decisionBy:'manager',disposition:dialogueDisposition,refs:[]};
    const body=JSON.stringify(next);
    await db.prepare(`DELETE FROM note_versions WHERE owner=? AND id IN (
      SELECT id FROM note_versions WHERE owner=? AND source_key>=? AND source_key<?
      AND json_extract(body,'$.expires')<=? ORDER BY id ASC LIMIT 32)`)
      .bind(owner,owner,DIALOGUE_REVIEW,DIALOGUE_REVIEW+'~',now()).run();
    const saved=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT ?,?,'对话证据追查',?,'[]',?,?,1
      WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=?)
      AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
      ON CONFLICT(owner,source_key,rev) DO UPDATE SET body=excluded.body,content_hash=excluded.content_hash,created_at=excluded.created_at
      WHERE note_versions.body=? RETURNING id`).bind(owner,key,body,await hash(body),new Date().toISOString(),
       owner,turn,owner,GOVERNANCE_KEY,policy.revision,old?.body??null).first();
    if(!saved)fail('对话或权限已变化，请刷新。',409);
    return report(next);
  }
  if(!run||p.run!==run.id)fail('找不到该次追查。',404);
  if(op==='discard'){
    const {meta}=await db.prepare('DELETE FROM note_versions WHERE owner=? AND source_key=? AND body=?')
      .bind(owner,key,old.body).run();
    if(meta?.changes!==1)fail('追查记录已变化，请刷新。',409);
    return {review:null};
  }
  if(!scope())fail('追查权限已变更或过期。请重新发起。',409);
  // One atomic CAS protects every stage, including replay after a lost reply.
  // Current source versions and original turn are checked inside the commit.
  async function commit(next,{verifyRefs=false}={}){
    const refs=verifyRefs?next.refs:[];
    const correctionStamp=refs.length?await dialogueCorrectionStamp(db,owner):null;
    const scopedPair=verifyRefs?next.decisionPair:null;
    if(refs.length!==(await currentRefs(refs)).length)
      fail('整理时的资料已更新、删除或被排除。未交付，请取消后重查。',409);
    const body=JSON.stringify(next), expected=JSON.stringify(refs), digest=await hash(body);
    // Standalone uses a single serialized owner/runner lane. No await that yields
    // to another action between this epoch check and the synchronous SQLite write.
    if(localWindow&&!localWindow.active())fail('本机整理许可已失效。',409);
    const cutoff=localWindow?.cutoff??null;
    const saved=await db.prepare(`UPDATE note_versions SET body=?,content_hash=?,created_at=? WHERE owner=? AND source_key=? AND body=?
      AND EXISTS(SELECT 1 FROM note_versions v WHERE v.owner=? AND v.id=?
        AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key))
      AND json_extract(body,'$.expires')>CAST(strftime('%s','now') AS INTEGER)
      AND (? IS NULL OR CAST(strftime('%s','now') AS INTEGER)<?)
      AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
      AND (? IS NULL OR (${dialogueCorrectionStampSQL})=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM note_versions a JOIN note_versions b
        ON a.owner=b.owner AND a.source_key=b.source_key AND b.rev=a.rev-1
        WHERE a.owner=? AND a.id=? AND b.id=? AND substr(a.source_key,1,8)=?
        AND a.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=a.owner AND z.source_key=a.source_key)))
      AND NOT EXISTS(SELECT 1 FROM json_each(?) r WHERE NOT EXISTS (
        SELECT 1 FROM note_versions v WHERE v.owner=? AND v.id=json_extract(r.value,'$.source') AND v.rev=json_extract(r.value,'$.version')
        AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key))) RETURNING id`)
      .bind(body,digest,new Date().toISOString(),owner,key,old.body,owner,turn,cutoff,cutoff,owner,GOVERNANCE_KEY,
        policy.revision,correctionStamp,...dialogueCorrectionKeys(owner),correctionStamp,
        scopedPair?.id??null,owner,scopedPair?.id??null,scopedPair?.prior??null,MEM,expected,owner).first();
    if(!saved){
      const reread=await latestFeedback(db,owner,key), written=reread?JSON.parse(reread.body):null;
      if(written?.id===run.id&&written.state===next.state&&written.decision===next.decision)
        return {...await report(written),replayed:true};
      fail('原话、资料、权限或任务已变化，未写入结果。',409);
    }
    return {...await report(next),replayed:false};
  }
  if(run.flow!==1){
    // An in-flight v41 checkpoint finishes the same legacy workflow.
    if(op!=='resume')fail('这是旧版追查，请从对话页继续。',409);
    if(run.state==='checked')return {...await report(run),replayed:true};
    const found=await answerEvidence(db,owner,{query:parts.user.trim().slice(0,100)},await rejectedSources(db,owner,parts.user));
    return commit({...run,state:'checked',refs:found.evidence.slice(0,3).map(e=>({source:e.id,line:e.line,author:e.author}))});
  }
  if(op==='curate'){
    if(run.state==='proposed'){
      if(p.decisionPair!==undefined&&JSON.stringify(run.decisionPair)!==JSON.stringify(p.decisionPair))
        fail('这次整理已经选定范围，不会替换。请取消后重选。',409);
      return {...await report(run),replayed:true};
    }
    if(run.state!=='checkpoint')fail('整理已结束，请刷新查看当前阶段。',409);
    if(p.decisionPair!==undefined){
      const pair=await readPair(p.decisionPair);
      if(!pair.after||pair.after.evidence.truncated||pair.before.evidence.truncated)
        fail('所选决定已变化或证据不完整；不会换用其他决定。',409);
      const refs=[pair.before,pair.after].map(({evidence:e})=>({source:e.source,line:e.line,author:e.author,version:e.sourceVersion}));
      return commit({...run,state:'proposed',refs,decisionPair:p.decisionPair},{verifyRefs:true});
    }
    let clue=null;
    if(p.clue!==undefined){
      if(typeof p.clue!=='string'||p.clue.length>36||/[\r\n]/u.test(p.clue))
        fail('线索须为一个不超过 36 字的主题短语。');
      clue=p.clue.trim();
      if(!/^[\p{L}\p{N}][\p{L}\p{N} ._+#-]*[\p{L}\p{N}+#]$/u.test(clue)||
        archiveSensitiveHints({title:clue,messages:[]}).titleFlagged)fail('线索须是一个主题短语，不要填写密钥或私人凭证。');
    }
    const excluded=await rejectedSources(db,owner,parts.user);
    const found=await answerEvidence(db,owner,{query:parts.user.trim().slice(0,100)},excluded);
    const refs=[];
    async function add(rows){
      for(const e of rows){
        if(refs.length===3)break;
        if(e.author==='assistant'||excluded.has(e.id)||refs.some(x=>x.source===e.id))continue;
        const checked=await reviewEvidence(db,owner,e.id,e.line);
        if(checked.status==='linked'&&!checked.olderSourceVersion&&checked.author===e.author){
          refs.push({source:e.id,line:e.line,author:e.author,version:e.sourceVersion,...(e.via?{via:e.via}:{})});
        }
      }
    }
    await add(found.evidence);
    if(clue&&refs.length<3)await add(await dialogueClueCandidates(db,owner,clue));
    return commit({...run,state:'proposed',refs},{verifyRefs:true});
  }
  if(op==='revoke'){
    if(run.state==='revoked')return {...await report(run),replayed:true};
    if(!['proposed','approved','checked'].includes(run.state))fail('此阶段没有可撤销的交接。',409);
    return commit({...run,state:'revoked',decision:'revoke',refs:[]});
  }
  if(op==='decide'){
    if(!['approve','reject'].includes(p.decision))fail('请选择是否允许交接。');
    const state=p.decision==='approve'?'approved':'rejected';
    if((run.state===state||run.state==='checked')&&run.decision===p.decision)
      return {...await report(run),replayed:true};
    if(run.state!=='proposed')fail('需要先完成整理；不能跳过阶段或替换已有裁决。',409);
    return commit({...run,state,decision:p.decision,refs:p.decision==='reject'?[]:run.refs},{verifyRefs:p.decision==='approve'});
  }
  if(run.state==='checked')return {...await report(run),replayed:true};
  if(run.state!=='approved'||run.decision!=='approve')fail('需要先在管事人处允许交接。',409);
  return commit({...run,state:'checked'},{verifyRefs:true});
}


// Only the offline, authenticated app can grant one current review. The runner
// uses this exact turn/run, and the normal review flow still needs owner approval.
async function localReviewWindowAPI(env,owner,p){
  const window=env.TWIN_OFFLINE===true&&env.TWIN_LOCAL_PROCESS?.reviewCheck;
  if(!window)fail('仅本机独立版可以安排这次整理。',404);
  if(Object.hasOwn(p,'jobs')){
    if(p.action!=='grant'||p.confirm!==true||Object.keys(p).some(k=>!['action','confirm','jobs'].includes(k))||
      !Array.isArray(p.jobs)||p.jobs.length!==2)fail('请确认本机只整理这两轮证据。');
    const jobs=p.jobs.map(j=>{
      if(!j||Object.keys(j).length!==2||!Object.hasOwn(j,'turn')||!Object.hasOwn(j,'run')||
        typeof j.run!=='string'||!chatIT.test(j.run))fail('请选择有效的追查任务。');
      return {turn:safeID(j.turn),run:j.run};
    });
    if(jobs[0].turn===jobs[1].turn)fail('请选择两轮不同的对话。');
    const policy=await governance(env.DB,owner);
    if(!policy.enabled)return {state:'paused'};
    for(const j of jobs){
      const {review}=await dialogueReview(env.DB,owner,{action:'view',...j});
      if(review?.id!==j.run||review.state!=='checkpoint'||review.flow!==1)
        fail('所选对话已变化，请核对后重新选择。',409);
    }
    const latest=await governance(env.DB,owner);
    if(!latest.enabled||latest.revision!==policy.revision)return {state:'paused'};
    const task=window.grantGroup(jobs,policy.revision);
    if(!task)fail('有本机整理许可仍有效，请等待或逐轮撤销。',409);
    return task;
  }
  const {action,run}=p,turn=safeID(p.turn);
  if(!['view','grant','revoke'].includes(action)||typeof run!=='string'||!chatIT.test(run)||
      Object.keys(p).some(k=>!['action','turn','run','confirm'].includes(k)))fail('请选择有效的追查任务。');
  const policy=await governance(env.DB,owner);
  if(!policy.enabled)return {state:'paused'};
  if(action==='view')return window.view(turn,run,policy.revision);
  if(p.confirm!==true)fail('请确认这次本机授权或撤销。');
  if(action==='revoke')return {state:window.revoke(turn,run,policy.revision)?'revoked':'idle'};
  const {review}=await dialogueReview(env.DB,owner,{action:'view',turn,run});
  if(review?.id!==run||review.state!=='checkpoint'||review.flow!==1)fail('只可授权当前尚未整理的这一轮。',409);
  const task=window.grant(turn,run,policy.revision);
  if(!task)fail('另一轮本机整理许可仍有效，请等待或撤销。',409);
  return task;
}
export async function runStandaloneDialogueReview(env,owner,task,active){
  if(env.TWIN_OFFLINE!==true||!env.TWIN_LOCAL_PROCESS?.reviewCheck||!active())return false;
  const policy=await governance(env.DB,owner);
  if(!policy.enabled||policy.revision!==task.revision||!active())return false;
  const data=await dialogueReview(env.DB,owner,{turn:task.turn,run:task.run,action:'curate',confirm:true},false,
    {active,cutoff:task.cutoff});
  return data.review?.id===task.run&&data.review.state==='proposed';
}
