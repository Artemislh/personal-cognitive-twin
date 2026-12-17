// Recognize a few literal subject + location questions; no knowledge or place-name table.
const archiveAnswerHeader='我在历史助手回复里找到了这句（未重新核实）：';
const archiveAnswerConflict='历史答案不一致，以下是当时的助手回复（未重新核实）：';
const archiveAnswerMissing='没有找到可引用的历史答案。旧提问本身不能当作答案；我不会猜。';
function archiveLocationQuestion(raw){
  if(typeof raw!=='string'||raw.length>72||/[\r\n]/u.test(raw))return null;
  const q=raw.trim().replace(/^(?:请问|想问一下|帮我查一下|以前聊过的)\s*/u,'');
  const m=/^([\p{L}\p{N}·-]{2,22}?)(?:的)?\s*(首都|省会|总部|出生地)\s*(?:(?:在|是|位于)?\s*(?:哪儿|哪里|哪座城市|哪个城市|什么地方|什么城市)|在哪|是什么)\s*[?？!！。]?$/u.exec(q);
  if(!m||/^(?:什么|哪里|一个|各个|哪个)/u.test(m[1]))return null;
  return {subject:m[1].toLowerCase(),field:m[2]};
}
function locationStatement(line,query){
  if(/(?:更正如下|刚才说错了|上述有误|上面说错了)/u.test(line))return null;
  for(const piece of line.matchAll(/[^。！？?!；;]+[。！？?!；;]?/gu)){
    const quote=piece[0].trim();
    if(!quote||quote.length>110||/[?？]/u.test(quote))continue;
    // Require the subject at the beginning of this statement; not a substring such as 古埃及.
    const prefix=quote.slice(0,query.subject.length).toLowerCase();
    if(prefix!==query.subject)continue;
    const after=quote.slice(query.subject.length).replace(/^\s*的?\s*/u,'');
    if(!after.startsWith(query.field))continue;
    const value=/^\s*(?:是|为|位于|在)\s*([\p{L}\p{N}· -]{1,28})(?:[。！；;!])?$/u.exec(after.slice(query.field.length))?.[1]?.trim();
    if(!value||/^(?:不知道|不清楚|不详|尚不明确|暂无|未知|无从|约为)|哪|什么|吗|呢|是否|可能|也许|大概|应该|似乎|不确定|待确认|据说|或是|或者|并非/u.test(value))continue;
    return {key:value.toLowerCase().replace(/\s+/gu,' '),quote};
  }
  return null;
}
async function archiveAnswerEvidence(db,owner,query,excluded){
  const empty=(msg=archiveAnswerMissing)=>({known:false,memories:[],evidence:[],scopeReply:msg});
  const limit=96;
  const {results}=await db.prepare(`SELECT v.id,v.title,v.body,v.source_key,v.rev FROM note_versions v
    WHERE v.owner=? AND substr(v.source_key,1,8)='archive-' AND substr(v.source_key,49,1)='-'
      AND instr(lower(v.body),?)>0 AND instr(v.body,?)>0
      AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ORDER BY v.id DESC LIMIT ?`).bind(owner,query.subject,query.field,limit+1).all();
  if(results.length>limit)return empty('历史聊天里符合关键词的片段太多，这次未完成核对。可以指定一条完整的聊天标题。');
  const claims=new Map();
  for(const row of results){
    if(excluded.has(row.id)||!isIndexedPartKey(row.source_key))continue;
    const usable=new Set((archiveRecords(row.body)??[]).filter(m=>m.author==='assistant'&&m.branch==='selected'&&!m.split)
      .flatMap(m=>lines(m.text).map((_,i)=>m.line+i)));
    for(const e of archiveEvidenceSpans(row.body)){
      if(!usable.has(e.line)||e.fiction||e.quotedAssistant||e.labeledExternalAdvice)continue;
      const statement=locationStatement(e.text,query);
      if(!statement||claims.has(statement.key)||archiveSensitiveHints({title:row.title,messages:[{text:e.text}]}).codes.length)continue;
      // For the same record, only include one exact source line per distinct claim.
      claims.set(statement.key,{id:row.id,line:e.line,sourceVersion:row.rev,title:row.title,author:'assistant',
        excerpt:statement.quote,attachmentCoverage:e.attachmentCoverage,via:'archive-answer'});
      if(claims.size===3)break;
    }
    if(claims.size===3)break;
  }
  const evidence=[...claims.values()];
  return evidence.length?{known:true,memories:[],evidence}:empty();
}
