const materialDefaults=Object.freeze({parser:'paragraphs',target:600,overlap:80});
const materialAssets={'/material-admin':['material-admin.html','text/html'],'/material-admin.mjs':['material-admin.mjs','text/javascript']};
async function materialLibrary(db,owner,p){
  if(p.spaceId==null&&p.baseId==null)return 'default';
  if(typeof requireScopedKnowledgeBase!=='function')fail('多知识库尚未接通。',503);
  const base=await requireScopedKnowledgeBase(db,owner,p.spaceId,p.baseId);
  return base.id;
}
function materialProfile(p){
  const {parser,target,overlap}=p;
  if(!['paragraphs','lines','markdown'].includes(parser)||!Number.isInteger(target)||target<160||target>1800||
    !Number.isInteger(overlap)||overlap<0||overlap>=target/2)fail('分块大小需为 160–1800 字，重叠须小于分块大小的一半。');
  return {parser,target,overlap};
}
function materialChunks(body,{parser,target,overlap}){
  const starts=[0], breaks=[];
  for(const m of body.matchAll(/\r\n|\r|\n/gu)){
    const x=m.index+m[0].length;starts.push(x);
    if(parser==='lines'||!body.slice(starts.at(-3)??0,m.index).split(/\r\n|\r|\n/u).at(-1).trim()||
      parser==='markdown'&&/^#{1,6} /u.test(body.slice(x)))breaks.push(x);
  }
  const lineAt=pos=>{let left=0,right=starts.length;while(left+1<right){const mid=(left+right)>>1;if(starts[mid]<=pos)left=mid;else right=mid;}return left+1;};
  const out=[];
  const high=offset=>/[\uD800-\uDBFF]/u.test(body.charAt(offset-1));
  for(let start=0;start<body.length;){
    const ceiling=Math.min(body.length,start+target);
    let end=ceiling;
    if(ceiling<body.length){
      for(const b of breaks)if(b>=start+Math.ceil(target/2)&&b<=ceiling)end=b;
      if(high(end)||body[end-1]==='\r'&&body[end]==='\n')end--;
    }
    out.push({start,end,startLine:lineAt(start),endLine:lineAt(end-1),text:body.slice(start,end)});
    if(end===body.length)break;
    start=end-overlap;
    if(high(start)||body[start-1]==='\r'&&body[start]==='\n')start++;
  }
  return out;
}
const materialCanRestore=r=>!!r&&!(/^(?:archive-|~)/u.test(r.source_key))&&r.facts==='[]';
async function materialAdminApi(env,owner,action,p){
  const db=env.DB;
  if(!db)fail('数据库尚未就绪。',503);
  if(['versions','restore','revision'].includes(action)){
    if(p.spaceId!=null||p.baseId!=null)fail('请从资料原文选版本，不会在此重新分配知识库。');
    const id=safeID(p.id);
    const row=await verifiedSource(db,owner,id);
    if(row)row.facts=(await db.prepare('SELECT facts FROM note_versions WHERE owner=? AND id=?').bind(owner,id).first())?.facts;
    if(!row)fail('找不到资料版本。',404);
    const revSQL='SELECT id,rev,title,created_at,facts,source_key FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC';
    if(action==='versions'){
      const before=p.before??Number.MAX_SAFE_INTEGER;safeID(before);
      const {results}=await db.prepare(revSQL.replace(' ORDER BY',' AND rev<? ORDER BY')+' LIMIT 51').bind(owner,row.source_key,before).all();
      const latest=await db.prepare(revSQL+' LIMIT 1').bind(owner,row.source_key).first();
      if(!latest)fail('资料已删除。',404);
      return {latest:latest.id,versions:results.slice(0,50).map(r=>({id:r.id,revision:r.rev,title:r.title,at:r.created_at,
        restorable:materialCanRestore(r)&&materialCanRestore(latest)&&r.id!==latest.id})),next:results.length>50?results[49].rev:null};
    }
    if(action==='revision')return {id:row.id,revision:row.rev,title:row.title,body:/^(?:archive-|~)/u.test(row.source_key)?undefined:row.body};
    const current=safeID(p.current);
    if(p.confirm!==true||!materialCanRestore(row))fail('仅能显式恢复不含图谱关系的普通资料版本。');
    if(id===current)fail('这个版本已是当前版本。',409);
    const sql=`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
      SELECT old.owner,old.source_key,old.title,old.body,old.facts,old.content_hash,?,active.rev+1
      FROM note_versions old JOIN note_versions active ON active.owner=old.owner AND active.source_key=old.source_key
      WHERE old.owner=? AND old.id=? AND active.id=? AND old.facts='[]' AND active.facts='[]'
      AND old.content_hash<>active.content_hash AND active.rev=(SELECT MAX(n.rev) FROM note_versions n WHERE n.owner=old.owner AND n.source_key=old.source_key)
      RETURNING id,rev`;
    const result=await db.prepare(sql).bind(new Date().toISOString(),owner,id,current).first();
    if(!result)fail('当前版本刚变化，内容相同，或此资料不能恢复。请先重新核对。',409);
    return {id:result.id,revision:result.rev};
  }
  const key='~material-config-'+await materialLibrary(db,owner,p);
  const settings=await db.prepare('SELECT body,rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,key).first();
  const profile=settings?materialProfile(JSON.parse(settings.body)):materialDefaults;
  if(action==='state')return {profile,revision:settings?.rev??0,storage:{active:env.TWIN_OFFLINE===true?'sqlite':'d1',
    objects:env.TWIN_OBJECTS?'已绑定。单独上传的原文件不参与文本索引。':'未启用：当前资料原文不写入对象存储。'}};
  if(action==='settings'){
    if(p.confirm!==true)fail('请先确认保存设置。');
    const replacement=materialProfile(p.profile??{});
    const r=await save(db,owner,{source:key,title:'资料处理设置',body:JSON.stringify(replacement),raw_only:true},true);
    return {profile:replacement,revision:r.revision};
  }
  if(action==='preview'){
    const body=field(p.body,MAX_BODY,false);
    return {revision:settings?.rev??0,chunks:materialChunks(body,profile),bodyDigest:await hash(body)};
  }
  fail('找不到这项内容。',404);
}
