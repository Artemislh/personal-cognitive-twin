const WIKI_API='/api/wiki';
const wikiAssets={'/wiki':['wiki.html','text/html'],'/wiki.mjs':['wiki.mjs','text/javascript'],'/wiki.css':['wiki.css','text/css'],'/extract':['extract.html','text/html'],'/extract.mjs':['extract.mjs','text/javascript']};
async function wikiRefs(db,owner,refs){
  const results=[];
  for(const ref of refs){
    const r=await db.prepare('SELECT id,title,body,source_key,rev,created_at FROM note_versions WHERE owner=? AND source_key=? AND rev=? AND content_hash=?').bind(owner,ref.key,ref.rev,ref.hash).first();
    if(!r){results.push({available:false});continue;}
    const sourceLines=lines(r.body), selected=sourceLines.slice(ref.from-1,ref.to);
    if(ref.to>sourceLines.length||selected.join('\n').length>1800||!selected.some(s=>s.trim())||selected.some(wikiSensitive)||
      /[\p{Cf}\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u.test(selected.join('\n'))){
      results.push({available:false});continue;
    }
    const attributed=r.source_key.startsWith('archive-')||r.source_key.startsWith(CHAT);
    const annotations=attributed?benchSpans(r).filter(span=>span.line>=ref.from&&span.line<=ref.to).flatMap(span=>{
      const kind=span.sourceFrame??(span.labeledExternalAdvice||span.quotedAssistant?'external-quote':
        span.author==='assistant'?'historical-assistant':null);
      return kind?[{line:span.line,kind}]:[];
    }):[];
    results.push({available:true,id:r.id,title:wikiSensitive(r.title)?'资料':r.title,revision:ref.rev,from:ref.from,to:ref.to,
      quote:selected.join('\n'),...(annotations.length?{annotations}:{})});
  }
  return results;
}
async function wikiRow(db,owner,id){
  if(!wikiId(id))fail('Wiki 页面编号无效。');
  return db.prepare('SELECT title,body,rev,created_at FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,WIKI_PREFIX+id).first();
}
async function wikiAction(db,owner,input){
  const action=input.action;
  if(action==='suggest')return suggestWiki(db,owner,input);
  if(action==='sources'){
    const q=typeof input.query==='string'?input.query.trim():'';
    if(q.length>100)fail('搜索词过长。');
    const {results}=await db.prepare(`SELECT v.id,v.title,v.rev FROM note_versions v WHERE v.owner=? AND
      ((substr(v.source_key,1,1)<>'~' AND v.rev=(SELECT MAX(h.rev) FROM note_versions h WHERE h.owner=v.owner AND h.source_key=v.source_key)) OR
      (substr(v.source_key,1,10)='~dialogue-' AND v.rev=1)) AND (?='' OR INSTR(LOWER(v.title),LOWER(?))>0)
      ORDER BY v.id DESC LIMIT 25`).bind(owner,q,q).all();
    return {sources:results.map(r=>({...r,title:wikiSensitive(r.title)?'资料 #'+r.id:r.title}))};
  }
  if(action==='list'){
    const q=typeof input.query==='string'?norm(input.query):'';
    if(q.length>100)fail('搜索词过长。');
    const offset=input.offset??0;
    if(!Number.isSafeInteger(offset)||offset<0||offset>10000)fail('分页无效。');
    const {results}=await db.prepare(`SELECT substr(v.source_key,7) AS id,v.title,v.body,v.created_at FROM note_versions v
      WHERE v.owner=? AND v.source_key GLOB '~wiki-*' AND v.rev=(SELECT MAX(h.rev) FROM note_versions h WHERE h.owner=v.owner AND h.source_key=v.source_key)
      AND json_extract(v.body,'$.state')<>'withdrawn' AND (?='' OR INSTR(LOWER(v.title),?)>0)
      ORDER BY v.id DESC LIMIT 26 OFFSET ?`).bind(owner,q,q,offset).all();
    return {pages:results.slice(0,25).flatMap(r=>{const data=readWikiRecord(r.body);return data?[{id:r.id,title:data.title,state:data.state,updated:r.created_at}]:[];}),more:results.length>25};
  }
  if(action==='read'){
    const row=await wikiRow(db,owner,input.id),p=row&&readWikiRecord(row.body);
    if(!p||p.state==='withdrawn')fail('找不到 Wiki 页面。',404);
    const evidence=await wikiRefs(db,owner,p.refs), links=[];
    for(const id of p.links){const linked=await wikiRow(db,owner,id),data=linked&&readWikiRecord(linked.body);
      if(data?.state==='confirmed')links.push({id,title:data.title});}
    return {id:input.id,state:p.state,revision:row.rev,title:p.title,evidence,links,complete:evidence.every(r=>r.available)};
  }
  if(!['draft','confirm','withdraw'].includes(action))fail('未知的 Wiki 操作。');
  const policy=await governance(db,owner);
  if(action!=='withdraw'&&!policy.enabled)fail('管事人已暂停整理，请先恢复权限。',403);
  let id,p,current=0;
  if(action==='draft'){
    if(!wikiLabel(input.title)||!Array.isArray(input.refs)||!input.refs.length||input.refs.length>8)fail('请填写标题并选定 1–8 段原文。');
    const refs=[];
    for(const s of input.refs){
      if(!s||!wikiPositive(s.id)||!wikiPositive(s.from)||!wikiPositive(s.to)||s.to<s.from||s.to-s.from>7)fail('证据行范围无效，每段最多 8 行。');
      const r=await db.prepare('SELECT source_key,rev,content_hash FROM note_versions WHERE owner=? AND id=?').bind(owner,s.id).first();
      if(!r||!wikiSourceKey(r.source_key)||(r.source_key.startsWith('~dialogue-')&&r.rev!==1))fail('找不到所选原文。',404);
      refs.push({key:r.source_key,rev:r.rev,hash:r.content_hash,from:s.from,to:s.to});
    }
    id=crypto.randomUUID();
    p=readWikiRecord(JSON.stringify({v:1,title:input.title,state:'draft',refs,links:input.links??[]}));
    if(!p)fail('证据重复或 Wiki 链接格式不正确。');
  }else{
    if(input.confirm!==true||!wikiPositive(input.expected))fail('请明确确认并提供当前页面版本。');
    id=input.id;
    const row=await wikiRow(db,owner,id);p=row&&readWikiRecord(row.body);current=row?.rev??0;
    if(!p||p.state==='withdrawn')fail('找不到 Wiki 页面。',404);
    if(current!==input.expected)fail('页面已经更新，请重新打开。',409);
    if(action==='confirm'&&p.state!=='draft')fail('此页面已确认。',409);
    p.state=action==='confirm'?'confirmed':'withdrawn';
  }
  if(action!=='withdraw'){
    const evidence=await wikiRefs(db,owner,p.refs);
    if(evidence.some(r=>!r.available))fail('部分选定原文不可用、含疑似凭据，或超出范围；请重新选择。',409);
    for(const key of p.links){
      const linked=await wikiRow(db,owner,key);
      if(!linked||readWikiRecord(linked.body)?.state!=='confirmed')fail('只能关联已确认的 Wiki 页面。',409);
    }
  }
  const source=WIKI_PREFIX+id,body=JSON.stringify(p),digest=await hash(JSON.stringify([p.title,body,[]]));
  const row=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,'[]',?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    AND (?=1 OR (COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key='~governance-policy'),0)=?
      AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM note_versions n WHERE n.owner=?
        AND n.source_key=json_extract(j.value,'$.key') AND n.rev=json_extract(j.value,'$.rev') AND n.content_hash=json_extract(j.value,'$.hash')))
      AND NOT EXISTS(SELECT 1 FROM json_each(?) j WHERE COALESCE((SELECT json_extract(n.body,'$.state') FROM note_versions n WHERE n.owner=? AND n.source_key='~wiki-'||j.value ORDER BY n.rev DESC LIMIT 1),'')<>'confirmed')))
    RETURNING rev`).bind(owner,source,p.title,body,digest,new Date().toISOString(),current+1,owner,source,current,action==='withdraw'?1:0,owner,policy.revision,JSON.stringify(p.refs),owner,JSON.stringify(p.links),owner).first();
  if(!row)fail('页面、管事人权限或引用已更新，请刷新。',409);
  return {id,revision:row.rev,state:p.state};
}
