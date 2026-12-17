const trialSummary=(d,id,now=Date.now())=>({
  id,turn:d.turn,topic:d.topic,day:d.day,slot:d.slot,weeks:d.weeks,
  state:d.state==='revoked'?'revoked':Date.parse(d.expiresAt)<=now?'expired':'active',
  approvedAt:d.approvedAt,expiresAt:d.expiresAt,revokedAt:d.revokedAt,evidence:d.evidence
});
async function trialAPI(db,owner,p){
  const policy=await governance(db,owner);
  if(!policy.enabled)return {paused:true,plans:[]};
  if(p.action==='list'){
    const before=p.before==null?Number.MAX_SAFE_INTEGER:safeID(p.before);
    // Order by original approval ID, so revoking a plan cannot move it between pages.
    const rows=(await db.prepare(`SELECT b.id,v.id AS latest_id,v.body FROM note_versions b
      JOIN note_versions v ON v.owner=b.owner AND v.source_key=b.source_key AND
        v.rev=(SELECT MAX(r.rev) FROM note_versions r WHERE r.owner=b.owner AND r.source_key=b.source_key)
      WHERE b.owner=? AND b.source_key>=? AND b.source_key<? AND b.rev=1 AND b.id<?
      ORDER BY b.id DESC LIMIT 21`).bind(owner,TRIAL_KEY,TRIAL_KEY+'~',before).all()).results;
    const check=await governance(db,owner);
    return !check.enabled||check.revision!==policy.revision?{paused:true,plans:[]}:
      {plans:rows.slice(0,20).map(r=>trialSummary(JSON.parse(r.body),r.latest_id)),next:rows.length>20?rows[19].id:null};
  }
  if(!['preview','approve','revoke'].includes(p.action))fail('请选择试行计划操作。');
  const turn=safeID(p.turn),key=TRIAL_KEY+turn;
  const prev=await latestFeedback(db,owner,key);
  if(prev){
    const prior=JSON.parse(prev.body);
    if(p.action!=='revoke')return {plan:trialSummary(prior,prev.id),already:true};
    if(p.confirm!==true||p.expected!==prev.id||prior.state!=='active')fail('这条计划已变化，请刷新。',409);
    const date=new Date().toISOString(), data={...prior,state:'revoked',revokedAt:date}, body=JSON.stringify(data);
    const changed=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT owner,source_key,'已撤销的学习试行计划',?,'[]',?,?,2 FROM note_versions v
      WHERE v.owner=? AND v.id=? AND v.source_key=? AND v.rev=1
      AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
      ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
      .bind(body,await hash(body),date,owner,prev.id,key,owner,GOVERNANCE_KEY,policy.revision).first();
    if(!changed)fail('这条计划或权限已变化，请刷新。',409);
    return {plan:trialSummary(data,changed.id)};
  }
  if(p.action==='revoke')fail('未找到试行计划。',404);
  const draftRow=await latestFeedback(db,owner,WEEKEND_DRAFT+turn);
  if(!draftRow)fail('找不到这条试行草案或原话已经删除。',404);
  const {draft}=JSON.parse(draftRow.body);
  const [a,b,c]=[draft.evidence[0].source,draft.evidence[1].source,turn];
  const [first,second,record]=await Promise.all([a,b,c].map(id=>verifiedSource(db,owner,id)));
  const date=new Date().toISOString(),expiresAt=new Date(Date.parse(date)+draft.weeks*TRIAL_WEEK_MS).toISOString();
  const plan={...draft,turn,source:b,priorSource:a,state:'active',approvedAt:date,expiresAt,revokedAt:null};
  if(!consistentTrial(plan,{source_key:key,facts:[],rev:1,created_at:date},first,second,record))
    fail('原话或试行期限无法核对。',409);
  const stamp=await hash(JSON.stringify([key,owner,draftRow.id,draftRow.body,policy.revision]));
  if(p.action==='preview')return {draft,stamp};
  if(p.confirm!==true||p.stamp!==stamp)fail('草案或权限已变化，请重新核对。',409);
  const body=JSON.stringify(plan);
  const saved=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
   SELECT ?,?,'已确认的学习试行计划',?,'[]',?,?,1
   WHERE (SELECT COUNT(*) FROM note_versions WHERE owner=? AND id IN (?,?,?,?))=4
     AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
   ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
   .bind(owner,key,body,await hash(body),date,owner,a,b,c,draftRow.id,owner,GOVERNANCE_KEY,policy.revision).first();
  if(!saved)fail('原话或权限变化，或这条计划已被确认。请刷新。',409);
  return {plan:trialSummary(plan,saved.id)};
}
