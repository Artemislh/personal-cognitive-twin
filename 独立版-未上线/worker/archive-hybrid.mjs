const hybridHeader='我找到了这些相关的历史原文（未重新核实）：';
function hybridArchiveQuery(message){
  return message.length<=240&&!/[\r\n]/u.test(message)&&
    /(?:[?？]$|怎么|如何|哪些|什么|哪里|哪儿|是不是|多少|为何|有没有|是否|以前.*(?:说|聊)|查.*(?:历史|资料))/u.test(message)&&
    !archiveSensitiveHints({title:'',messages:[{text:message}]}).codes.length;
}
function archiveHybridDocuments(rows){
  const list=[];
  for(const row of rows){
    if(!isIndexedPartKey(row.source_key)||archiveSensitiveHints({title:row.title,messages:[]}).titleFlagged)continue;
    const turns=archiveRecords(row.body);
    if(!turns)continue;
    const spans=new Map(archiveEvidenceSpans(row.body).map(e=>[e.line,e]));
    let prior='';
    for(const turn of turns){
      if(turn.branch!=='selected'||turn.split){if(turn.branch==='selected')prior='';continue;}
      const sensitive=archiveSensitiveHints({title:'',messages:[turn]}).codes.length>0;
      const last=prior;
      prior=turn.author==='user'&&!sensitive&&!explicitFiction(turn.text)?turn.text.slice(0,200):'';
      if(sensitive)continue;
      for(const [i,text] of lines(turn.text).entries()){
        const line=turn.line+i,e=spans.get(line),quote=text.trim();
        if(!e||e.fiction||e.quotedAssistant||e.labeledExternalAdvice||quote.length<6||quote.length>1350)continue;
        // Source line is the retrieval/citation identity. Earlier context improves recall but is never quoted as if it were the answer.
        const statements=quote.match(/[^。！？!?；;]+[。！？!?；;]?/gu)?.filter(x=>!/\p{White_Space}*[?？]$/u.test(x)&&
          !/(?:吗|呢)[。！!]?$/u.test(x.trim()))??[];
        const exact=statements.map(t=>t.trim()).find(t=>t.length>=6);
        if(!exact)continue;
        list.push({id:row.id+'_'+line,source:row.id,line,title:row.title,sourceVersion:row.rev,sourceHash:row.content_hash,
          author:turn.author,attachmentCoverage:turn.attachmentCoverage,text:quote,
          context:turn.author==='assistant'?last:'',quote:exact.slice(0,230)});
        if(list.length>8000)return null;
      }
    }
  }
  return list;
}
function rankArchiveHybrid(found){
  const byID=new Map();
  for(const [weight,items] of [[1,found.keyword],[1,found.vector]]){
    const seen=new Set();
    for(const [i,id] of items.slice(0,20).entries()){
      if(typeof id!=='string'||seen.has(id))continue;
      seen.add(id);byID.set(id,(byID.get(id)??0)+weight/(40+i+1));
    }
  }
  return [...byID.keys()].sort((a,b)=>byID.get(b)-byID.get(a));
}
async function archiveHybridEvidence(db,owner,engine,message,location,excluded,canTransfer=null,accept=null){
  const {results}=await db.prepare(`SELECT v.id,v.title,v.body,v.source_key,v.rev,v.content_hash FROM note_versions v
    WHERE v.owner=? AND substr(v.source_key,1,8)='archive-' AND substr(v.source_key,49,1)='-'
      AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ORDER BY v.id DESC LIMIT 601`).bind(owner).all();
  const docs=results.length<601?archiveHybridDocuments(results):null;
  if(!docs||canTransfer&&!await canTransfer())return null;
  const found=await engine.search(message,docs.map(({id,title,text,context})=>({id,title,text,context})));
  if(!found||!Array.isArray(found.keyword)||!Array.isArray(found.vector))return null;
  const map=new Map(docs.map(d=>[d.id,d])), candidates=[], seen=new Set();
  for(const id of rankArchiveHybrid(found)){
    const d=map.get(id);
    if(!d||excluded.has(d.source)||accept&&!accept(d))continue;
    const claim=location&&(d.author==='assistant'?locationStatement(d.text,location):null);
    if(location&&!claim)continue;
    const quote=claim?.quote??d.quote, key=claim?.key??quote.normalize('NFKC');
    if(!quote||seen.has(key)||!d.text.includes(quote))continue;
    // Candidate services can never provide citation text. Resolve the exact current row with the owner's stable scope.
    const still=await db.prepare(`SELECT v.id FROM note_versions v
      WHERE v.owner=? AND v.id=? AND v.content_hash=? AND v.rev=?
        AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)`)
      .bind(owner,d.source,d.sourceHash,d.sourceVersion).first();
    if(!still)continue;
    seen.add(key);
    candidates.push({id:d.source,line:d.line,title:d.title,sourceVersion:d.sourceVersion,author:d.author,
      excerpt:quote,attachmentCoverage:d.attachmentCoverage,via:location?'archive-answer':'archive-hybrid'});
    if(candidates.length===3)break;
  }
  return {known:candidates.length>0,memories:[],evidence:candidates,hybrid:true};
}
