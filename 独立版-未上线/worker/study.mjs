// This is a record of self-assessed recall. It never scores or edits a portrait.
const STUDY_SCAN=2400, STUDY_DAYS=[3,7,14,30], DAY_MS=86400000;
function studyDayFormatter(zone){
  try{
    if(typeof zone==='string'&&zone.length<80)return new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'});
  }catch{}
  return new Intl.DateTimeFormat('en-CA',{timeZone:'UTC',year:'numeric',month:'2-digit',day:'2-digit'});
}
async function studyQueue(db,owner,p){
  const result=await db.prepare(`WITH attempts AS (
    SELECT id,owner,created_at, json_extract(body,'$.source') AS source_id,
      COALESCE(json_extract(body,'$.line'),1) AS line_no, json_extract(body,'$.correct') AS correct,
      COALESCE(json_extract(body,'$.mode'),'legacy') AS mode
    FROM note_versions WHERE owner=? AND substr(source_key,1,8)=?
  ) SELECT n.id,n.title,r.line_no AS line,r.correct,r.mode,r.created_at,
      (SELECT json_extract(c.body,'$.question') FROM note_versions c WHERE c.owner=n.owner
        AND c.source_key=?||n.id||'-'||r.line_no ORDER BY c.rev DESC LIMIT 1) AS question
    FROM attempts r JOIN note_versions n ON n.owner=r.owner AND n.id=r.source_id
    ORDER BY r.created_at DESC,r.id DESC LIMIT ?`).bind(owner,REVIEW,RECALL_CARD,STUDY_SCAN+1).all();
  const bySource=new Map(), day=studyDayFormatter(p?.timeZone), at=Date.now();
  const limited=result.results.length>STUDY_SCAN, extraAt=Date.parse(result.results[STUDY_SCAN]?.created_at);
  // A truncated local day cannot prove that its first exposure is present.
  const partialDay=limited&&Number.isFinite(extraAt)?day.format(extraAt):null;
  const recall={attempts:0,correct:0,limited};
  for(const row of result.results.slice(0,STUDY_SCAN)){
    const timestamp=Date.parse(row.created_at);
    if(!Number.isFinite(timestamp))continue;
    const date=day.format(timestamp);
    if(date===partialDay)continue;
    const key=row.id+':'+row.line;
    let card=bySource.get(key);
    if(!card){card={id:row.id,title:row.title,line:row.line,question:row.question,attempts:0,daily:new Map()};bySource.set(key,card);}
    const eligible=row.correct!==null&&row.mode!=='peek';
    if(eligible)card.attempts++;
    // Walk newest to oldest. If the first exposure was a peek or left unscored, later repeats cannot improve the interval.
    card.daily.set(date,{at:row.created_at,correct:row.correct===1,eligible});
  }
  const all=[];
  for(const {id,title,line,question,attempts,daily} of bySource.values()){
    const checks=[...daily.values()].filter(c=>c.eligible).map(({at,correct})=>({at,correct}));
    if(!checks.length)continue;
    recall.attempts+=checks.length;recall.correct+=checks.filter(x=>x.correct).length;
    const latest=checks[0],first=checks.at(-1);
    let streak=0;
    for(const check of checks){if(!check.correct)break;streak++;}
    const interval=streak?STUDY_DAYS[Math.min(STUDY_DAYS.length-1,streak-1)]:1;
    const due=new Date(Date.parse(latest.at)+interval*DAY_MS).toISOString();
    const struggled=checks.slice(0,3).filter(x=>!x.correct).length>=2&&!latest.correct;
    const improved=checks.length>1&&!first.correct&&latest.correct;
    all.push({id,title,line,question,attempts,days:checks.length,first,latest,recent:checks.slice(0,6),
      streak,interval,due,isDue:Date.parse(due)<=at,struggled,improved});
  }
  all.sort((a,b)=>a.due.localeCompare(b.due)||a.id-b.id||a.line-b.line);
  const filter=['due','hard','all'].includes(p?.filter)?p.filter:'all';
  const visible=all.filter(row=>filter==='all'||(filter==='due'?row.isDue:row.struggled));
  const page=Number.isSafeInteger(p?.page)&&p.page>=0?Math.min(149,p.page):0;
  return {cards:visible.slice(page*16,page*16+16),page,hasNext:visible.length>(page+1)*16,
    summary:{total:all.length,due:all.filter(x=>x.isDue).length,hard:all.filter(x=>x.struggled).length,
      improved:all.filter(x=>x.improved).length,recall},limited};
}

const RECALL_CARD='~study-card-';
const recallKey=(source,line)=>RECALL_CARD+source+'-'+line;
const recallAttempt=(id)=>typeof id==='string'&&chatIT.test(id)?REVIEW+id.toLowerCase():fail('复习编号无效。');
async function recallSource(db,owner,source,line){
  const s=await verifiedSource(db,owner,safeID(source));
  if(!s)fail('找不到这份原文。',404);
  safeID(line);
  let author=s.source_key.startsWith('document-')?'document':'note';
  const all=lines(s.body);
  let text=all[line-1];
  if(s.source_key.startsWith('archive-')){
    const m=(archiveRecords(s.body)??[]).find(x=>x.branch==='selected'&&line>=x.line&&line<x.line+lines(x.text).length);
    if(!m)fail('这条旧档案没有可核对的当前分支证据。');
    text=lines(m.text)[line-m.line];author=m.author;
  }else if(s.source_key.startsWith(CHAT)){
    text=lines(splitTurn(s).user)[line-2];author='user';
  }
  if(!text?.trim())fail('请选择一条有原话的证据。');
  return {source,line,author,answer:text};
}
async function recallAPI(db,owner,path,p){
  if(path==='/api/recall/cards'){
    const rows=(await db.prepare(`SELECT v.created_at,v.body FROM note_versions v WHERE owner=? AND source_key>=? AND source_key<?
      AND rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
      ORDER BY v.id DESC LIMIT 61`).bind(owner,RECALL_CARD,RECALL_CARD+'~').all()).results;
    return {cards:rows.slice(0,60).map(r=>{const {source,line,question}=JSON.parse(r.body);return {source,line,question};}),limited:rows.length>60};
  }
  if(path==='/api/recall/remove'){
    if(p.confirm!==true)fail('请确认移除这道题。');
    await db.prepare('DELETE FROM note_versions WHERE owner=? AND source_key=?')
      .bind(owner,recallKey(safeID(p.source),safeID(p.line))).run();
    return {removed:true};
  }
  if(path==='/api/recall/card'){
    if(p.confirm!==true)fail('请确认保存练习题。');
    const evidence=await recallSource(db,owner,p.source,p.line);
    let question;
    if(p.memory!==undefined){
      const row=await db.prepare("SELECT body FROM note_versions WHERE owner=? AND id=? AND substr(source_key,1,8)=?")
        .bind(owner,safeID(p.memory),MEM).first();
      if(!row)fail('找不到这条已确认记忆。',404);
      const m=JSON.parse(row.body);
      if(m.source!==evidence.source||m.line!==evidence.line)fail('记忆与所选原话不匹配。');
      question='你当时对「'+m.topic+'」的说法是什么？';
    }else question=field(p.question,120);
    if(!question.trim())fail('请填写一道复习题。');
    if(norm(question).includes(norm(evidence.answer))||(norm(question).length>3&&norm(evidence.answer).includes(norm(question))))
      fail('题目直接包含原文，请换一种问法。');
    const {source,line}=evidence;
    const body=JSON.stringify({source,line,question}),title='主动回忆题',key=recallKey(source,line);
    const h=await hash(JSON.stringify([title,body,[]]));
    const written=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT ?,?,?,?,'[]',?,?,COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)+1
      WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=?)
      AND COALESCE((SELECT content_hash FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1),'')<>?
      RETURNING id`).bind(owner,key,title,body,h,new Date().toISOString(),owner,key,owner,source,owner,key,h).first();
    return {source,line,question,unchanged:!written};
  }
  const key=recallAttempt(p.attempt);
  if(path==='/api/recall/reveal'){
    if(p.confirm!==true||!['recall','peek'].includes(p.mode))fail('请选择先回忆，或直接看答案。');
    const evidence=await recallSource(db,owner,p.source,p.line);
    const data={source:evidence.source,line:evidence.line,mode:p.mode,correct:null};
    const body=JSON.stringify(data),title='主动回忆作答',h=await hash(JSON.stringify([title,body,[]]));
    await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT ?,?,?,?,'[]',?,?,1 WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=?)
      ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`).bind(owner,key,title,body,h,new Date().toISOString(),owner,evidence.source).first();
    const saved=await latestFeedback(db,owner,key);
    if(!saved)fail('找不到这条证据。',404);
    const current=JSON.parse(saved.body);
    if(current.mode!==data.mode||current.source!==data.source||current.line!==data.line)fail('作答编号已使用。',409);
    return {...evidence,alreadyScored:current.correct!==null,countsForSchedule:p.mode==='recall'};
  }
  if(typeof p.correct!=='boolean')fail('请选择自评结果。');
  const saved=await latestFeedback(db,owner,key);
  if(!saved)fail('请先回忆并揭晓答案。',404);
  const data=JSON.parse(saved.body);
  if(!['recall','peek'].includes(data.mode))fail('这条不是主动回忆记录。',409);
  if(data.correct!==null){
    if(data.correct!==p.correct)fail('本次自评已经记录。',409);
    return {recorded:true,duplicate:true,countsForSchedule:data.mode==='recall'};
  }
  const body=JSON.stringify({...data,correct:p.correct}),h=await hash(JSON.stringify(['主动回忆作答',body,[]]));
  const updated=await db.prepare(`UPDATE note_versions SET body=?,content_hash=?
    WHERE owner=? AND id=? AND json_type(body,'$.correct')='null' AND
      EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=?) RETURNING id`)
    .bind(body,h,owner,saved.id,owner,data.source).first();
  if(!updated)fail('原话或本次自评已改变。',409);
  return {recorded:true,countsForSchedule:data.mode==='recall'};
}
