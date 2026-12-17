// Site ingress owns the authentication header. This module never admits visitors to Sites.
const scopedAccessPrefix='~scope-access-';
const scopedReceiptKey=d=>scopedAccessPrefix+'nonce-'+d;
const scopedGrantKey=id=>scopedAccessPrefix+'grant-'+id;
const scopedAccessTitle='知识空间访问授权';
const scopedNoGrant=()=>fail('找不到可用的空间访问授权。',404);
function scopedReceiptShape(v){return typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);}
async function scopedAccessInsert(db,owner,key,body,guards='',bind=[]){
  const encoded=JSON.stringify(body),digest=await hash(JSON.stringify([scopedAccessTitle,encoded,[]]));
  return db.prepare('INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev) SELECT ?,?,?,?,\'[]\',?,?,1 WHERE 1=1 '+guards+' RETURNING id')
    .bind(owner,key,scopedAccessTitle,encoded,digest,new Date().toISOString(),...bind).first();
}
async function scopedAccessAPI(db,visitor,p){
  const action=p.action;
  if(action==='identity-receipt'){
    if(p.confirm!==true)fail('请确认生成访客身份回执。');
    const nonce=Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('');
    const expiresAt=new Date(Date.now()+15*60*1000).toISOString();
    // Only the authenticated visitor may mint a receipt. No recipient identity is accepted as input.
    const prior=await db.prepare("SELECT created_at FROM note_versions WHERE owner=? AND source_key GLOB '~scope-access-nonce-*' ORDER BY id DESC LIMIT 1").bind(visitor).first();
    if(prior&&prior.created_at>new Date(Date.now()-60*1000).toISOString())fail('请稍后再生成新的身份回执。',429);
    await db.prepare("DELETE FROM note_versions WHERE owner=? AND source_key GLOB '~scope-access-nonce-*' AND created_at<?")
      .bind(visitor,new Date(Date.now()-15*60*1000).toISOString()).run();
    await scopedAccessInsert(db,visitor,scopedReceiptKey(await hash(nonce)),{expiresAt});
    return {receipt:nonce,expiresAt};
  }
  if(action==='grant'){
    if(p.confirm!==true||!scopedReceiptShape(p.receipt))fail('请使用访问者本人生成的身份回执确认只读授权。');
    const space=await scopedRow(db,visitor,'space',p.spaceId);
    const receiptHash=await hash(p.receipt),key=scopedReceiptKey(receiptHash),now=new Date().toISOString();
    const subject=await db.prepare("SELECT owner FROM note_versions WHERE source_key=? AND owner<>? AND json_extract(body,'$.expiresAt')>?").bind(key,visitor,now).first();
    if(!subject)fail('身份回执无效、已过期或属于当前所有者。');
    const id=crypto.randomUUID();
    // This select/insert is atomic: enforce live nonce, single use across all spaces, and no duplicate active viewer.
    const inserted=await scopedAccessInsert(db,visitor,scopedGrantKey(id),{viewer:subject.owner,spaceId:space.id,active:true,receiptHash},`
      AND EXISTS (SELECT 1 FROM note_versions WHERE source_key=? AND owner=? AND json_extract(body,'$.expiresAt')>?)
      AND NOT EXISTS (SELECT 1 FROM note_versions WHERE source_key GLOB '~scope-access-grant-*' AND json_extract(body,'$.receiptHash')=?)
      AND NOT EXISTS (SELECT 1 FROM note_versions WHERE owner=? AND source_key GLOB '~scope-access-grant-*'
        AND json_extract(body,'$.viewer')=? AND json_extract(body,'$.spaceId')=? AND json_extract(body,'$.active')=1)`,
      [key,subject.owner,now,receiptHash,visitor,subject.owner,space.id]);
    if(!inserted)fail('这份回执已使用，或同一空间已有该访客授权。',409);
    return {grantId:id,spaceId:space.id,role:'viewer'};
  }
  if(action==='grants'){
    const space=await scopedRow(db,visitor,'space',p.spaceId);
    const rows=await db.prepare(`SELECT source_key,created_at FROM note_versions WHERE owner=? AND source_key GLOB '~scope-access-grant-*'
      AND json_extract(body,'$.spaceId')=? AND json_extract(body,'$.active')=1 ORDER BY id DESC LIMIT 200`).bind(visitor,space.id).all();
    return {grants:rows.results.map(r=>({grantId:r.source_key.slice(scopedGrantKey('').length),role:'viewer',issuedAt:r.created_at}))};
  }
  if(action==='revoke'){
    if(p.confirm!==true||!scopedId(p.grantId))fail('请确认撤销只读授权。');
    const space=await scopedRow(db,visitor,'space',p.spaceId);
    const row=await db.prepare(`UPDATE note_versions SET body=json_set(body,'$.active',json('false')) WHERE owner=? AND source_key=?
      AND json_extract(body,'$.spaceId')=? AND json_extract(body,'$.active')=1 RETURNING id`).bind(visitor,scopedGrantKey(p.grantId),space.id).first();
    if(!row)scopedNoGrant();
    return {revoked:true};
  }
  if(!['viewer-bases','viewer-browse','viewer-search','viewer-source'].includes(action)||
    !scopedId(p.grantId)||!scopedId(p.spaceId))scopedNoGrant();
  const grant=()=>db.prepare(`SELECT owner FROM note_versions WHERE source_key=? AND json_extract(body,'$.spaceId')=?
    AND json_extract(body,'$.viewer')=? AND json_extract(body,'$.active')=1`).bind(scopedGrantKey(p.grantId),p.spaceId,visitor).first();
  const access=await grant();
  if(!access)scopedNoGrant();
  // Positive allowlist; never forward an arbitrary action from the visitor.
  let result;
  if(action==='viewer-bases'){
    const {space,bases}=await scopedKnowledgeAPI(db,access.owner,{action:'bases',spaceId:p.spaceId});
    result={space:{id:space.id,name:space.name,description:space.description},bases};
  }else{
    result=await scopedKnowledgeAPI(db,access.owner,{action:{'viewer-browse':'browse','viewer-search':'search','viewer-source':'source'}[action],
      spaceId:p.spaceId,baseId:p.baseId,query:p.query,id:p.id});
  }
  if(!(await grant()))scopedNoGrant();
  return {...result,role:'viewer'};
}
