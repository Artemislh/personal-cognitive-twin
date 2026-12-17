const GRAPH_EXTRACT_API='/api/graph/extract';
function extractionText(text,max){
  if(typeof text!=='string'||text.length>max||wikiSensitive(text)||/[\p{Cf}\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u.test(text))fail('提取条件无效或包含疑似凭据。');
  return text.trim();
}
async function extractionSources(db,owner,ids,currentOnly=false){
  if(!Array.isArray(ids)||!ids.length||ids.length>8||!ids.every(wikiPositive)||new Set(ids).size!==ids.length)fail('请明确选择 1–8 份不同的资料版本。');
  const out=[];
  for(const id of ids){
    const row=await db.prepare('SELECT id,title,source_key,rev,body,content_hash,created_at,(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key) AS latest FROM note_versions v WHERE owner=? AND id=?').bind(owner,id).first();
    if(!row||!wikiSourceKey(row.source_key)||(row.source_key.startsWith(CHAT)&&row.rev!==1))fail('未找到所选资料版本。',404);
    if(currentOnly&&!row.source_key.startsWith(CHAT)&&row.rev!==row.latest)fail('资料已更新，请选择最新版本再预览。',409);
    const copied=row.source_key.startsWith(CHAT)?await dialogueCopySpans(db,owner,row.id):undefined;
    out.push({row,spans:benchSpans(row,copied).filter(e=>e.author!=='assistant'&&!e.labeledExternalAdvice&&!e.quotedAssistant&&!e.fiction&&!e.sourceFrame&&!wikiSensitive(e.text))});
  }
  return out;
}
async function suggestWiki(db,owner,input){
  const focus=extractionText(input.focus??'',100),requirements=input.requirements??'balanced';
  const maxQuotes={compact:2,balanced:4,detailed:6}[requirements];
  if(!Object.hasOwn({compact:1,balanced:1,detailed:1},requirements))fail('请选择简要、标准或详细的生成要求。');
  const granularity=input.granularity??'source';
  if(!['source','line'].includes(granularity))fail('请选择按资料或按证据行整理。');
  const policy=await governance(db,owner);
  if(!policy.enabled)fail('管事人已暂停整理。',403);
  const sources=await extractionSources(db,owner,input.ids), pages=[];
  for(const {row,spans} of sources){
    const selected=spans.filter(x=>x.text.trim()&&x.text.length<=800&&(!focus||norm(x.text).includes(norm(focus))));
    const base=wikiLabel(row.title)?row.title:'资料 #'+row.id;
    const makeItem=(title,items)=>({
      title,
      refs:items.map(x=>({id:row.id,from:x.line,to:x.line})),
      excerpts:items.map(x=>({id:row.id,revision:row.rev,line:x.line,quote:x.text}))
    });
    if(granularity==='source'&&selected.length)pages.push(makeItem(base,selected.slice(0,maxQuotes)));
    if(granularity==='line')for(const x of selected.slice(0,maxQuotes))pages.push(makeItem(base.slice(0,80)+' · 第 '+x.line+' 行',[x]));
  }
  const now=await governance(db,owner);
  if(now.revision!==policy.revision||!now.enabled)fail('管事人权限已变化。',409);
  return {mode:'deterministic',granularity,requirements,requirementsApplied:true,pages:pages.slice(0,12),truncated:pages.length>12};
}
function extractionFact(span){
  const text=span.text.trim();
  if(!text||/^[-*]?\s*[>#`\[~]/u.test(text)||HYP.test(text)||text.length>300)return null;
  const inline=text.replace(/^[-*] /u,'').split(/\s*(?:→|->)\s*/u);
  if(inline.length===3&&inline.every(wikiLabel))return {subject:inline[0],relation:inline[1],object:inline[2]};
  return propose(text)[0]??null;
}
function scopeMatches(scope,relation){
  if(scope==='all')return true;
  if(scope==='dependencies')return relation==='依赖';
  if(scope==='destinations')return ['写入','投递至'].includes(relation);
  return ['缓存有效期','最大重试次数'].includes(relation);
}
async function extractGraph(db,owner,input){
  if(!['preview','confirm'].includes(input.action))fail('请选择预览或确认。');
  const library=input.library,scope=input.scope??'all',focus=extractionText(input.focus??'',100);
  if(!wikiLabel(library)||!['all','dependencies','destinations','settings'].includes(scope))fail('请输入资料范围名称并选择抽取规则。');
  const policy=await governance(db,owner);
  if(!policy.enabled)fail('管事人已暂停整理。',403);
  const records=await extractionSources(db,owner,input.ids,true), items=[], preview=[];
  for(const {row,spans} of records){
    const actual=lines(row.body); let fence=false;
    const allowed=new Set();
    for(const [i,line] of actual.entries()){
      if(/^(?:```|~~~)/u.test(line.trim())){fence=!fence;continue;}
      if(!fence)allowed.add(i+1);
    }
    for(const span of spans){
      if(!allowed.has(span.line)||span.text!==actual[span.line-1]||(focus&&!norm(span.text).includes(norm(focus))))continue;
      const fact=extractionFact(span);
      if(!fact||!scopeMatches(scope,fact.relation))continue;
      const {subject,relation,object}=fact;
      if(![subject,relation,object].every(wikiLabel))continue;
      items.push({key:row.source_key,rev:row.rev,hash:row.content_hash,line:span.line,subject,relation,object});
      preview.push({source:row.id,revision:row.rev,title:wikiSensitive(row.title)?'资料':row.title,line:span.line,subject,relation,object,quote:span.text});
      if(items.length===31)break;
    }
    if(items.length===31)break;
  }
  const config={v:1,library,scope,items:items.slice(0,30)},digest=await hash(JSON.stringify([config,focus,input.ids,policy.revision]));
  if(input.action==='preview'){
    const now=await governance(db,owner);if(now.revision!==policy.revision||!now.enabled)fail('管事人权限已变化。',409);
    return {mode:'deterministic',library,scope,digest,edges:preview.slice(0,30),truncated:items.length>30};
  }
  if(input.confirm!==true||input.digest!==digest||!items.length)fail('请重新预览并明确确认至少一条关系。',409);
  const selected=input.selected;
  if(!Array.isArray(selected)||!selected.length||selected.length>config.items.length||!selected.every(n=>Number.isSafeInteger(n)&&n>=0&&n<config.items.length)||new Set(selected).size!==selected.length)fail('请选择要确认的关系。');
  config.items=config.items.filter((_,i)=>selected.includes(i));
  const body=JSON.stringify(config), key=EXTRACT_PREFIX+(await hash(body)).slice(0,40);
  if(body.length>20000||!readExtraction(body))fail('确认的关系无效。');
  const storedHash=await hash(JSON.stringify([EXTRACT_TITLE,body,[]]));
  const saved=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,'[]',?,?,1 WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key='~governance-policy'),0)=?
    AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM note_versions n WHERE n.owner=?
      AND n.source_key=json_extract(j.value,'$.key') AND n.rev=json_extract(j.value,'$.rev') AND n.content_hash=json_extract(j.value,'$.hash')
      AND (substr(n.source_key,1,10)='~dialogue-' OR n.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=n.owner AND z.source_key=n.source_key))))
    ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING id`).bind(owner,key,EXTRACT_TITLE,body,storedHash,new Date().toISOString(),owner,policy.revision,JSON.stringify(config.items),owner).first();
  if(!saved){
    const prior=await db.prepare('SELECT id FROM note_versions WHERE owner=? AND source_key=? AND content_hash=?').bind(owner,key,storedHash).first();
    if(!prior)fail('所选资料或管事人权限已变化，请重新预览。',409);
  }
  return {saved:config.items.length,unchanged:!saved};
}
async function extractedGraphRows(db,owner,history,limit){
  return (await db.prepare(`SELECT DISTINCT n.id AS version_id,n.title,n.rev,
    (n.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=n.owner AND z.source_key=n.source_key) OR (substr(n.source_key,1,10)='~dialogue-' AND n.rev=1)) AS active,
    NULL AS span_start,NULL AS span_end,NULL AS memory_state, json_extract(j.value,'$.line') AS line_no,
    json_extract(j.value,'$.subject') AS subject,json_extract(j.value,'$.relation') AS relation,json_extract(j.value,'$.object') AS object
    FROM note_versions v JOIN json_each(v.body,'$.items') j JOIN note_versions n ON n.owner=v.owner
      AND n.source_key=json_extract(j.value,'$.key') AND n.rev=json_extract(j.value,'$.rev') AND n.content_hash=json_extract(j.value,'$.hash')
    WHERE v.owner=? AND v.source_key GLOB '~graph-extract-*'
      AND (? OR n.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=n.owner AND z.source_key=n.source_key) OR (substr(n.source_key,1,10)='~dialogue-' AND n.rev=1))
    ORDER BY n.id DESC,line_no LIMIT ?`).bind(owner,history?1:0,limit).all()).results;
}
function mergeExtractedFacts(original,extra,max){
  const seen=new Set(),rows=[];
  for(const row of [...original,...extra]){
    const key=JSON.stringify([row.version_id,row.line_no,row.subject,row.relation,row.object]);
    if(!seen.has(key)){seen.add(key);rows.push(row);}
  }
  return {facts:rows.slice(0,max).map(graphFact),truncated:rows.length>max||original.length>max||extra.length>max};
}
