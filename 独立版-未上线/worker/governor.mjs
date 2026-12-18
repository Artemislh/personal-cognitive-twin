// Agent responsibilities are fixed in code; neither the model nor archive text grants authority.
const GOVERNANCE_KEY='~governance-policy';
const CASES=Object.freeze({
  evidence_gap:['dialogue','证据不足','说明不知道，不把猜测写入画像。'],
  model_unavailable:['dialogue','云端模型未成功回复','保留原话，降级到站内证据模式。'],
  uncertain_update:['curator','考虑或计划与当前决定不同','保留已确认决定；只接受人的明确更正。'],
  stale_update:['curator','候选的基准版本已变化','停止写入，重新拉取当前证据和版本。']
});
async function governance(db,owner){
  const rec=await db.prepare('SELECT body,rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,GOVERNANCE_KEY).first();
  return {enabled:!rec||JSON.parse(rec.body).enabled===true,revision:rec?.rev??0};
}
async function consultGovernor(db,owner,role,reason){
  const c=Object.hasOwn(CASES,reason)?CASES[reason]:null;
  if(!c||c[0]!==role)return {status:'denied'};
  // One deduplicated record per case. Only codes, never a prompt or quote.
  await save(db,owner,{source:'~case-'+reason,title:'角色协调记录',body:JSON.stringify({reason}),raw_only:true},true);
  return {status:'routed',action:c[2]};
}
async function authorizeAgent(db,owner,rough){
  const policy=await governance(db,owner);
  return {...scopeDecision(policy.enabled,rough.useModel,rough.useContext),policyRevision:policy.revision};
}
async function governorAPI(env,owner,path,p){
  const db=env.DB;
  if(path==='/api/governor/policy'){
    if(typeof p.enabled!=='boolean'||p.confirm!==true||!Number.isSafeInteger(p.expected)||p.expected<0)fail('请重新核对并确认。');
    const body=JSON.stringify({enabled:p.enabled}), digest=await hash(JSON.stringify(['角色权限',body,[]]));
    const written=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT ?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=? RETURNING rev`)
      .bind(owner,GOVERNANCE_KEY,'角色权限',body,'[]',digest,new Date().toISOString(),p.expected+1,owner,GOVERNANCE_KEY,p.expected).first();
    if(!written)fail('权限已在别处修改，请刷新。',409);
    env.TWIN_FILE_CHECKS?.policyChanged(p.enabled);
    env.TWIN_LOCAL_PROCESS?.changeCheck?.view(written.rev);
    env.TWIN_LOCAL_PROCESS?.reviewCheck?.invalidate(written.rev);
    if(p.enabled){env.TWIN_WAKE_PERSONAL_MEMORY?.();env.TWIN_WAKE_PERSONAL_VECTOR?.();}
    return {enabled:p.enabled,revision:written.rev};
  }
  const policy=await governance(db,owner);
  const cases=(await db.prepare("SELECT body,created_at FROM note_versions WHERE owner=? AND substr(source_key,1,6)='~case-' ORDER BY id DESC LIMIT 12").bind(owner).all()).results
    .map(r=>{const {reason}=JSON.parse(r.body),c=CASES[reason];return {role:c[0],reason:c[1],action:c[2],date:r.created_at};});
  const entries=await memoryRows(db,owner);
  return {policy,cases,modelConfigured:!!cloudDialogueConfig(env).model,profile:entries.filter((r,i)=>entries.findIndex(x=>x.key===r.key)===i)};
}
