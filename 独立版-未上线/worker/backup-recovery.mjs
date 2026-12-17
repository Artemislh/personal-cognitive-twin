async function recoverBackupSource(db,owner,p){
  if(Object.keys(p).sort().join(',')!=='confirm,digest,entry'||p.confirm!==true||
    typeof p.digest!=='string'||!/^[a-f0-9]{64}$/u.test(p.digest))fail('请先核对原文，再确认另存为新资料。');
  let entry;try{entry=normalizeRecovery(p.entry);}catch(e){fail(e.message);}
  if(archiveSensitiveHints({title:entry.title,messages:[{text:entry.originalKey},{text:entry.body}]}).codes.length)
    fail('资料含疑似凭证，未保存。');
  const digest=await hash(recoveryCanonical(entry));
  if(digest!==p.digest)fail('所选原文已变化，请重新检查备份。',409);
  const key=RECOVERY_PREFIX+digest,title=recoveredTitle(entry),facts='[]';
  const contentHash=await hash(JSON.stringify([title,entry.body,[]]));
  const time=new Date().toISOString();
  // Check the latest policy and create exactly one new v1 in one statement.
  // No route ever appends a revision to the reserved recovery identity.
  const row=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,?,?,?,1
    WHERE COALESCE((SELECT json_extract(body,'$.enabled') FROM note_versions
      WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1),1)=1
      AND NOT EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND source_key=?)
    ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`).bind(owner,key,title,entry.body,facts,contentHash,time,owner,GOVERNANCE_KEY,owner,key).first();
  if(row)return {id:row.id,unchanged:false};
  if(!(await governance(db,owner)).enabled)fail('管事人已暂停；没有恢复资料。',409);
  const prior=await db.prepare('SELECT id, title, body, facts, rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,key).first();
  if(!prior||prior.rev!==1||prior.title!==title||prior.body!==entry.body||prior.facts!==facts)fail('恢复副本状态已变化，没有覆盖任何资料。',409);
  return {id:prior.id,unchanged:true};
}

// No data modification, title/body materialization, or returned source metadata.
// Unknown is not proof the note is absent outside this recent window.
async function compareBackupSource(db,owner,p){
  const hex=s=>typeof s==='string'&&s.length===64&&/^[a-f0-9]{64}$/u.test(s);
  if(Object.keys(p).sort().join(',')!=='confirm,key,nonce,version'||p.confirm!==true||
    typeof p.nonce!=='string'||!chatIT.test(p.nonce)||!hex(p.key)||!hex(p.version))
    fail('请在本机选定一条资料后核对。');
  const policy=await governance(db,owner);
  if(!policy.enabled)return {state:'paused'};
  const limit=160;
  const found=(await db.prepare(`WITH recent AS MATERIALIZED (SELECT id,source_key,content_hash,rev FROM note_versions WHERE owner=? ORDER BY id DESC LIMIT 240)
    SELECT v.source_key,v.content_hash,
    v.rev=(SELECT MAX(s.rev) FROM note_versions s WHERE s.owner=? AND s.source_key=v.source_key) AS active
    FROM recent v WHERE substr(v.source_key,1,1)<>'~'
    AND lower(v.source_key) NOT LIKE 'archive-%' AND lower(v.source_key) NOT LIKE 'recovered-%'
    ORDER BY v.id DESC LIMIT ?`).bind(owner,owner,limit+1).all()).results;
  let current=false,historical=false,changed=false;
  const keys=new Map();
  for(const row of found.slice(0,limit)){
    if(!recoveryOrdinaryKey(row.source_key))continue;
    if(!keys.has(row.source_key))keys.set(row.source_key,await hash(recoveryCompareInput(p.nonce,'key',row.source_key)));
    if(keys.get(row.source_key)!==p.key||!hex(row.content_hash))continue;
    const same=await hash(recoveryCompareInput(p.nonce,'content',row.content_hash))===p.version;
    if(row.active===1){current=same;changed=!same;}
    else if(same)historical=true;
  }
  const latest=await governance(db,owner);
  if(!latest.enabled||latest.revision!==policy.revision)return {state:'paused'};
  return {state:current?'current':historical?'historical':changed?'different':'unknown',limit,limited:found.length>limit};
}
