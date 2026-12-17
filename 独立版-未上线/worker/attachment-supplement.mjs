// Keep the original archive and its omission flag immutable. Each association
// is an independently saved raw document, bound to an exact archive version.
const SUPPLEMENT_KEY='document-sup-';
const SUPPLEMENT_MARK='[手动补档 · 非原附件核验] ';
function supplementMatches(row){
  if(!row||!/^archive-[a-f0-9]{40}-[1-9]\d*$/u.test(row.source_key))return [];
  return (archiveRecords(row.body)??[]).filter(m=>m.attachmentCoverage==='omitted'&&m.branch==='selected'&&!m.split);
}
async function supplementAnchor(db,owner,id){
  return db.prepare(`SELECT a.id,a.source_key,a.body,a.rev,a.content_hash,a.title,
    NOT EXISTS(SELECT 1 FROM note_versions newer WHERE newer.owner=a.owner AND newer.source_key=a.source_key AND newer.rev>a.rev) AS current
    FROM note_versions a WHERE a.owner=? AND a.id=?`).bind(owner,id).first();
}
function supplementStem(id,line,revisionHash){return SUPPLEMENT_KEY+id+'-'+line+'-'+revisionHash.slice(0,16)+'-';}
async function supplementInfo(db,owner,id){
  const row=await supplementAnchor(db,owner,id);
  if(!row)fail('找不到这份原档案。',404);
  const anchors=supplementMatches(row).map(m=>({line:m.line-1,author:m.author,time:m.time}));
  if(!anchors.length)return {current:false,anchors:[],supplements:[]};
  const linked=(await db.prepare(`SELECT id,source_key,title FROM note_versions
   WHERE owner=? AND source_key GLOB ? AND rev=1 ORDER BY id DESC LIMIT 101`).bind(owner,SUPPLEMENT_KEY+id+'-*').all()).results;
  const valid=new Set(anchors.map(a=>a.line));
  const supplements=linked.flatMap(x=>{
    const m=/^document-sup-([1-9]\d{0,13})-([1-9]\d{0,4})-([a-f0-9]{16})-[a-f0-9]{40}$/u.exec(x.source_key);
    return m&&m[3]===row.content_hash.slice(0,16)&&valid.has(+m[2])&&x.title.startsWith(SUPPLEMENT_MARK)?
      [{id:x.id,line:+m[2],title:x.title}]:[];
  }).slice(0,100);
  return {current:row.current===1,anchors,supplements,limited:linked.length>100};
}
async function supplementOrigin(db,owner,key){
  const m=/^document-sup-([1-9]\d{0,13})-([1-9]\d{0,4})-([a-f0-9]{16})-[a-f0-9]{40}$/u.exec(key);
  if(!m)return null;
  const row=await supplementAnchor(db,owner,+m[1]);
  if(row?.content_hash.slice(0,16)===m[3]&&supplementMatches(row).some(a=>a.line-1===+m[2]))
    return {id:row.id,line:+m[2],title:row.title,current:row.current===1};
  return null;
}
async function createSupplement(db,owner,p){
  const pdf=Object.hasOwn(p,'page');
  if(Object.keys(p).sort().join(',')!==(pdf?'body,confirm,line,page,source,title':'body,confirm,line,source,title')||p.confirm!==true||
    !Number.isSafeInteger(p.source)||p.source<1||p.source>=1e14||!Number.isSafeInteger(p.line)||p.line<1||p.line>20000)
    fail('请核对附件缺失消息、预览补档，再确认保存。');
  const ext=pdf?/^.+\.pdf$/iu:/^.+\.(txt|md)$/iu;
  if(pdf&&(!Number.isSafeInteger(p.page)||p.page<1||p.page>80))fail('请核对 PDF 原文件的实际页码（1 至 80）。');
  if(typeof p.title!=='string'||p.title.length>90||p.title.trim()!==p.title||
     /[/\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(p.title)||!ext.test(p.title)||
     typeof p.body!=='string'||!p.body.trim()||p.body.length>12000||/[\u0000\uD800-\uDFFF]/u.test(p.body))
    fail('只支持不超过 12,000 字的 TXT、Markdown，或一页 PDF 文字。');
  if(archiveSensitiveHints({title:p.title,messages:[{text:p.body}]}).codes.length)
    fail('补档含疑似凭证，未保存。');
  const policy=await governance(db,owner);
  if(!policy.enabled)fail('管事人已暂停，没有保存补档。',409);
  const row=await supplementAnchor(db,owner,p.source);
  if(!row)fail('找不到这份原档案。',404);
  if(!row.current||!supplementMatches(row).some(m=>m.line-1===p.line))
    fail('附件标记已变更，或所选消息不在当前已核对分支。请重新打开原档案。',409);
  const title=SUPPLEMENT_MARK+(pdf?'[PDF 提取文字 · 第 '+p.page+' 页] ':'')+p.title;
  const content=await hash(JSON.stringify([title,p.body,[]]));
  const key=supplementStem(row.id,p.line,row.content_hash)+content.slice(0,40);
  const date=new Date().toISOString();
  const created=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,?,?,?,1 FROM note_versions src
    WHERE src.owner=? AND src.id=? AND src.content_hash=?
      AND NOT EXISTS(SELECT 1 FROM note_versions newer WHERE newer.owner=src.owner AND newer.source_key=src.source_key AND newer.rev>src.rev)
      AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
      AND NOT EXISTS(SELECT 1 FROM note_versions prior WHERE prior.owner=? AND prior.source_key=?)
    ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`)
    .bind(owner,key,title,p.body,'[]',content,date,owner,row.id,row.content_hash,owner,GOVERNANCE_KEY,policy.revision,owner,key).first();
  if(created)return {id:created.id,unchanged:false};
  const now=await governance(db,owner);
  if(!now.enabled||now.revision!==policy.revision)fail('分身权限已变化，没有保存补档。',409);
  const current=await supplementAnchor(db,owner,row.id);
  if(!current?.current||current.content_hash!==row.content_hash)fail('原档案已变更，请重新核对。',409);
  const prior=await db.prepare('SELECT id,title,body,facts,rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,key).first();
  if(!prior||prior.rev!==1||prior.title!==title||prior.body!==p.body||prior.facts!=='[]')fail('未确认新增；没有覆盖既有资料。',409);
  return {id:prior.id,unchanged:true};
}
