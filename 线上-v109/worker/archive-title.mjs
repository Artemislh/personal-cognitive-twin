// Explicit, bounded archive-title retrieval. No graph, memory write, or model context.
const archiveTitleChoiceReply='找到了同名的历史聊天。请选择其中一条；选定前不会引用任何一条的正文。';
const archiveTitleNoQuote='找到了这段历史聊天的标题，但没有可安全核对的原话。我不会改查其他对话。';
const archiveTitleNotFound='没有找到这个完整标题的历史聊天。可以从资料库复制标题再试。';
const archiveTitleTooMany='同名历史聊天太多，暂不自动选用。请到资料库按时间核对具体记录。';
const archiveTitleReplyPattern=/^按标题找到了这段历史聊天（版本 ([1-9][0-9]{0,12})，第 ([1-9][0-9]{0,8}) 行）。以下是原话摘录，不是已确认记忆：$/u;
const archiveTitleReplyHeader=e=>'按标题找到了这段历史聊天（版本 '+e.sourceVersion+'，第 '+e.line+' 行）。以下是原话摘录，不是已确认记忆：';
const archiveTitleBudget=200;
function archiveTitleIntent(message){
  if(typeof message!=='string'||message.length>180||/[\r\n]/u.test(message))return null;
  const rest=message.trim();
  const explicit=/^(?:请\s*)?(?:(?:帮我)?(?:查找|查一下|找一下|搜索|找|打开|查|引用)\s*)?(?:历史聊天|历史对话|归档聊天|归档对话)(?:\s*[：:]\s*|\s+|(?=[《「“"]))(.*)$/u.exec(rest);
  const generic=/^(?:请\s*)?(?:帮我)?(?:查找|查一下|找一下|搜索|找|打开|查|引用)\s*(.+)$/u.exec(rest);
  if(!explicit&&!generic&&!/^[《「“"]|^\[(?:ChatGPT|Dot)(?:·归档)?\]/u.test(rest)&&!/^[-\p{L}\p{N} ._+#]{2,95}$/u.test(rest))return null;
  let raw=(explicit?.[1]??generic?.[1]??rest).trim();
  if(/[《「“"]/u.test(raw[0]??'')){
    const quoted=/^(?:《([^》]+)》|「([^」]+)」|“([^”]+)”|"([^"]+)")[。！!？?]?$/u.exec(raw);
    if(!quoted)return null;
    raw=quoted.slice(1).find(Boolean);
  }
  const title=raw.trim();
  if(title.length<2||title.length>120||/[\p{Cf}\x00-\x1f\x7f]/u.test(title)||archiveSensitiveHints({title,messages:[]}).titleFlagged)return null;
  const copied=/^\[(ChatGPT|Dot)(?:·归档)?\]\s+(.+)$/u.exec(title);
  return {title,explicit:!!explicit||!!copied,copied:copied?{provider:copied[1],title:copied[2]}:null};
}
function archiveTitleHeader(body){
  if(!body.startsWith(ARCHIVE_V2+'\n'))return null;
  const indexEnd=body.indexOf('\n',ARCHIVE_V2.length+1),end=body.indexOf('\n\n',indexEnd+1);
  if(indexEnd<0||end<0)return null;
  const rows=body.slice(indexEnd+1,end).split('\n');
  const provider=/^来源：(ChatGPT|Dot) · (已归档|未标注归档)$/u.exec(rows[0]);
  const title=rows.at(-1)?.startsWith('原始标题：')?rows.at(-1).slice('原始标题：'.length):null;
  const time=rows.length===4?rows[2].match(/^创建时间（UTC）：(\d{4}-\d\d-\d\d)(?:T.*)?$/u)?.[1]:null;
  return provider&&title?{title,provider:provider[1],archived:provider[2]==='已归档',date:time??null}:null;
}
async function archiveTitleGroups(db,owner,intent){
  const wanted=intent.copied?.title??intent.title;
  const unnumbered=intent.copied?wanted.replace(/ \d{1,8}\/\d{1,8}$/u,''):wanted;
  // Filter on exact exported header text. Re-parse the actual header so a line in a pasted message cannot masquerade as metadata.
  const matchKey=t=>('\n原始标题：'+t+'\n\n');
  const coarse=t=>t.slice(0,32).replace(/[\uD800-\uDBFF]$/u,'');
  const rows=(await db.prepare(`SELECT v.id,v.source_key,v.rev,v.body,v.created_at FROM note_versions v
    WHERE v.owner=? AND substr(v.source_key,1,8)='archive-' AND substr(v.source_key,49,1)='-'
    AND (instr(lower(v.title),?)>0 OR instr(lower(v.title),?)>0 OR instr(v.title,?)>0 OR instr(v.title,?)>0)
    AND (instr(lower(v.body),?)>0 OR instr(lower(v.body),?)>0 OR instr(v.body,?)>0 OR instr(v.body,?)>0)
    AND v.rev=(SELECT MAX(o.rev) FROM note_versions o WHERE o.owner=v.owner AND o.source_key=v.source_key)
    ORDER BY v.id DESC LIMIT ?`).bind(owner,coarse(wanted.toLowerCase()),coarse(unnumbered.toLowerCase()),coarse(wanted),coarse(unnumbered),
      matchKey(wanted.toLowerCase()),matchKey(unnumbered.toLowerCase()),matchKey(wanted),matchKey(unnumbered),archiveTitleBudget+1).all()).results;
  if(rows.length>archiveTitleBudget)return {groups:[],limited:true};
  const matching=rows.flatMap(row=>{
    if(!isIndexedPartKey(row.source_key))return [];
    const header=archiveTitleHeader(row.body);
    if(!header||intent.copied&&header.provider!==intent.copied.provider)return [];
    const title=header.title.toLowerCase();
    return title===wanted.toLowerCase()||title===unnumbered.toLowerCase()?[{row,header}]:[];
  });
  const exact=matching.some(x=>x.header.title.toLowerCase()===wanted.toLowerCase());
  const all=new Map();
  for(const {row,header} of matching){
    if(exact&&header.title.toLowerCase()!==wanted.toLowerCase())continue;
    const [_,key,part]=row.source_key.split('-');
    if(!all.has(key))all.set(key,{key,...header,rows:[]});
    all.get(key).rows.push({...row,part:Number(part)});
  }
  const groups=[...all.values()].sort((a,b)=>(b.date??'').localeCompare(a.date??'')||b.rows[0].id-a.rows[0].id);
  for(const [i,group] of groups.entries()){
    group.rows.sort((a,b)=>a.part-b.part);
    group.label=group.title+' · '+group.provider+(group.archived?'／归档':'')+' · '+(group.date??'日期未记录')+' · 记录 '+(i+1);
  }
  return {groups,limited:false};
}
function archiveTitleQuote(group,excluded){
  for(const row of group.rows){
    if(excluded.has(row.id))continue;
    const complete=new Set((archiveRecords(row.body)??[]).filter(x=>x.author==='user'&&x.branch==='selected'&&!x.split)
      .flatMap(x=>lines(x.text).map((_,i)=>x.line+i)));
    for(const e of archiveEvidenceSpans(row.body)){
      if(!complete.has(e.line)||!e.text.trim()||e.fiction||e.quotedAssistant||e.labeledExternalAdvice||
         archiveSensitiveHints({title:'',messages:[{text:e.text}]}).codes.length)continue;
      const excerpt=e.text.trim().slice(0,290).replace(/[\uD800-\uDBFF]$/u,'');
      if(!excerpt)continue;
      return {id:row.id,title:group.title,line:e.line,sourceVersion:row.rev,excerpt,author:e.author,
        ...(e.sourceFrame?{sourceFrame:e.sourceFrame}:{}),attachmentCoverage:e.attachmentCoverage,via:'archive-title'};
    }
  }
  return null;
}
const archiveTitleStamp=(id,revision,groups)=>hash(JSON.stringify(['archive-title',id,revision,
  groups.map(g=>[g.key,g.label,g.rows.map(r=>[r.id,r.rev])])]));
