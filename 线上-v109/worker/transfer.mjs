// Transfer outcomes measure the user's own judgment, not prompt performance,
// knowledge accuracy, or spaced-recall improvement.
const TRANSFER_TITLE='证据迁移练习';
const transferDescriptor=(d,stale)=>({source:d.source,priorSource:d.priorSource,question:d.question,state:d.state,stale,
  ...(d.state==='scored'?{explained:d.explained,applied:d.applied}:{})});
async function transferAPI(db,owner,p){
  const action=p.action, policy=await governance(db,owner);
  if(!policy.enabled)return {paused:true};
  if(action==='list'){
    const records=(await db.prepare(`SELECT c.body, v.rev=(SELECT MAX(n.rev) FROM note_versions n WHERE n.owner=v.owner AND n.source_key=v.source_key) AS active
      FROM note_versions c JOIN note_versions v ON v.owner=c.owner AND v.id=CASE WHEN c.source_key GLOB '~transfer-*' THEN json_extract(c.body,'$.source') ELSE NULL END
      WHERE c.owner=? AND c.source_key>=? AND c.source_key<? ORDER BY c.id DESC LIMIT 31`)
      .bind(owner,TRANSFER_KEY,TRANSFER_KEY+'~').all()).results;
    const current=await governance(db,owner);
    if(!current.enabled||current.revision!==policy.revision)return {paused:true};
    return {items:records.slice(0,30).map(r=>transferDescriptor(JSON.parse(r.body),!r.active)),limited:records.length>30};
  }
  const base=await verifiedSource(db,owner,safeID(p.source));
  if(!transferSource(base))fail('找不到可用于版本练习的普通笔记或文档。',404);
  const latest=await db.prepare('SELECT id,rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,base.source_key).first();
  if(action==='options'){
    const older=(await db.prepare(`SELECT id,rev FROM note_versions WHERE owner=? AND source_key=? AND rev<?
      ORDER BY rev DESC LIMIT 20`).bind(owner,base.source_key,latest.rev).all()).results;
    const current=await governance(db,owner);
    if(!current.enabled||current.revision!==policy.revision)return {paused:true};
    return {latest,older};
  }
  if(!['create','reveal','score'].includes(action))fail('请选择可用的练习操作。');
  if(p.confirm!==true)fail('请明确确认此操作。');
  const prior=await verifiedSource(db,owner,safeID(p.priorSource));
  if(!transferSource(prior)||prior.source_key!==base.source_key||prior.rev>=base.rev)fail('旧版必须是同一资料的历史版本。',404);
  if(latest.id!==base.id)fail('资料已有更新版本。原自评仍保留，但不能按旧版继续作答。',409);
  const key=transferKey(prior.id,base.id), recorded=await latestFeedback(db,owner,key);
  const existing=recorded?JSON.parse(recorded.body):null;
  const candidate=action==='create'?{source:base.id,priorSource:prior.id,line:safeID(p.line),priorLine:safeID(p.priorLine),question:field(p.question,240),state:'ready'}:existing;
  if(!candidate)fail('找不到这道练习。',404);
  const pair=transferPair(candidate,prior,base);
  if(!pair)fail('请为两版选各一条不同且非空的原文（每行最多 1200 字）。',409);
  const gate=`EXISTS(SELECT 1 FROM note_versions n WHERE n.owner=? AND n.id=? AND
    n.rev=(SELECT MAX(v.rev) FROM note_versions v WHERE v.owner=n.owner AND v.source_key=n.source_key))
    AND EXISTS(SELECT 1 FROM note_versions n WHERE n.owner=? AND n.id=?)
    AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?`;
  const args=[owner,base.id,owner,prior.id,owner,GOVERNANCE_KEY,policy.revision];
  const sameReady=(a,b)=>a.question===b.question&&a.line===b.line&&a.priorLine===b.priorLine;
  const stamp=JSON.stringify(candidate);
  async function verifyCurrent(){
    const [g,current]=await Promise.all([governance(db,owner),db.prepare('SELECT id FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
      .bind(owner,base.source_key).first()]);
    const older=await verifiedSource(db,owner,prior.id);
    if(!g.enabled||g.revision!==policy.revision||current?.id!==base.id||!older)fail('资料版本或权限已变化，请刷新。',409);
  }
  if(action==='create'){
    if(!transferQuestion(candidate.question,pair))fail('请写 8 至 240 字的一行新场景，不直接复制证据原句。');
    if(existing){
      if(!sameReady(existing,candidate))fail('这对版本已有练习，不能用另一道题覆盖原自评。',409);
      await verifyCurrent();return {card:transferDescriptor(existing,false),duplicate:true};
    }
    const h=await hash(JSON.stringify([TRANSFER_TITLE,stamp,[]]));
    const saved=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT ?,?,?,?,'[]',?,?,1 WHERE ${gate}
      ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
      .bind(owner,key,TRANSFER_TITLE,stamp,h,new Date().toISOString(),...args).first();
    if(!saved)fail('练习或资料版本变化，请刷新。',409);
    return {card:transferDescriptor(candidate,false)};
  }
  async function commit(next){
    const body=JSON.stringify(next),h=await hash(JSON.stringify([TRANSFER_TITLE,body,[]]));
    const saved=await db.prepare(`UPDATE note_versions SET body=?,content_hash=? WHERE owner=? AND source_key=? AND body=?
      AND ${gate} RETURNING id`).bind(body,h,owner,key,recorded.body,...args).first();
    if(!saved)fail('这次练习或资料已变化，请刷新。',409);
    return next;
  }
  if(action==='reveal'){
    if(!['attempt','peek'].includes(p.mode))fail('请选择独立作答或直接查看。');
    let next=candidate;
    if(candidate.state==='ready')next=await commit({...candidate,state:p.mode==='attempt'?'attempted':'peek'});
    else if(candidate.state==='attempted'&&p.mode==='peek')next=await commit({...candidate,state:'peek'});
    await verifyCurrent();
    return {card:transferDescriptor(next,false),evidence:[
      {source:prior.id,line:next.priorLine,version:prior.rev,text:pair.prior,role:'prior'},
      {source:base.id,line:next.line,version:base.rev,text:pair.current,role:'current'}]};
  }
  if(typeof p.explained!=='boolean'||typeof p.applied!=='boolean')fail('请分别自评能否说明变化和应用到新场景。');
  if(candidate.state==='scored'){
    if(candidate.explained!==p.explained||candidate.applied!==p.applied)fail('本次独立自评已记录，不能覆盖。',409);
    await verifyCurrent();return {card:transferDescriptor(candidate,false),duplicate:true};
  }
  if(candidate.state!=='attempted')fail('只有先独立作答并揭晓原文才计入自评。',409);
  const next=await commit({...candidate,state:'scored',explained:p.explained,applied:p.applied});
  return {card:transferDescriptor(next,false)};
}
