const VERSION_QUERY=/\bv\s*([0-9]{1,8})(?![\d.])|第\s*([零一二两三四五六七八九十百\d]{1,8})\s*版/giu;
const SHEET_CHANGE_HEADER=/^(?:数字变化 · v\d+ → v\d+|关联表试算 · v\d+)$/u;
const VERSION_HEADER=/^(?:版本(?:对比|时间)|单元格查询|页面查询|插图查询|公式追踪) · v\d+(?: → v\d+ · 新增 (\d+) · 删除 (\d+) · 修改 (\d+) · 已列 (\d+)(?: · 图片未全部核实)?)?$/u;
function versionNumber(value){
  if(/^\d+$/u.test(value))return Number(value);
  let n=0,part=0;
  for(const c of value){
    if(c==='十'||c==='百'){n+=(part||1)*(c==='十'?10:100);part=0;}
    else part=c==='两'?2:'零一二三四五六七八九'.indexOf(c);
  }
  return n+part;
}

function versionQuestion(raw){
  if(!raw||raw.length>300||/[\r\n]/u.test(raw)||PERSONAL_EXCLUSION.test(raw.replace(/引用(?:了哪些|了哪|关系|来源|追踪|链|的表)/gu,''))||projectUnsafe(raw))return null;
  const text=raw.trim().normalize('NFC').replace(/[。！!]+$/u,'');
  const clean=text.replace(/《[^》]*》|「[^」]*」/gu,'').normalize('NFKC');
  // Reserve V1 as a coordinate when explicitly written as a cell.
  const query=clean.replace(/(?:[!！]|单元格\s*)\$?v\$?\d+/giu,'');
  const revisions=[...query.matchAll(VERSION_QUERY)].map(m=>versionNumber(m[1]??m[2]));
  const trace=sheetTraceQuestion(text,clean,revisions);
  if(trace)return trace;
  if(!/对比|比较|修改|变动|变化|区别|差异|改了|新增|删除|更新了/u.test(clean)){
    const sheet=/工作表\s*[「“《]([^」”》]+)[」”》]/u.exec(text)||
      /(?:^|[\s》的])([^\s!！《》]{1,31})[!！](?=\$?[A-Z]{1,3}\$?\d)/iu.exec(text);
    const object=/(?:第\s*([0-9一二三四五六七八九十两]+)\s*[张个幅份]?\s*)?(图片|截图|图表|文本框|插图|矢量图|关系图|流程图|嵌入式?对象|嵌入文件|SmartArt)(?:\s*([0-9]+))?/u.exec(clean);
    if(object&&(/\.((?:xls|ppt)x?|docx?)\b|工作表|幻灯片|Excel|PPT|旧版 Word/iu.test(text)||object[1]||object[3])&&
      /什么|多少|哪些|内容|写了|显示|查[看询]|[?？]|读一下|说了|文字/u.test(text)){
      const page=/第\s*([0-9一二三四五六七八九十百两]+)\s*页/u.exec(clean);
      const kind=object[2].startsWith('嵌入')?'object':
        ({图表:'chart',文本框:'shape',矢量图:'vector',关系图:'diagram',流程图:'diagram',SmartArt:'diagram'})[object[2]]??'image';
      const inner=kind==='object'?/内表\s*[「“《]([^」”》]+)[」”》]/u.exec(text):null;
      const cell=kind==='object'?/(?:^|[^a-z0-9.])(\$?[a-z]{1,3}\$?[1-9]\d{0,6})(?![a-z0-9.])/iu.exec(clean.replace(VERSION_QUERY,'')):null;
      const locationText=inner?text.replace(inner[0],''):text;
      return {kind:'visual',revisions,object:kind,sheet:sheet?.[1],page:page?versionNumber(page[1]):null,
        inner:inner?.[1],cell:cell?.[1].replaceAll('$','').toUpperCase(),
        index:object[1]||object[3]?versionNumber(object[1]??object[3]):null,text:sheet?locationText.replace(sheet[0],''):locationText};
    }
    const address=/(?:^|[^a-z0-9.])(\$?[a-z]{1,3}\$?[1-9]\d{0,6})(?![a-z0-9.])/giu;
    const cells=[...clean.replace(/工作表\s*“[^”]+”/gu,'').matchAll(address)]
      .filter(m=>!/^v\d+$/iu.test(m[1])||/(?:[!！]|单元格)\s*$/u.test(m.input.slice(0,m.index+m[0].length-m[1].length)));
    if(cells.length===1&&/\.xlsx?\b|工作表|单元格|Excel|![A-Z]+\d/iu.test(text)){
      const cell=cells[0][1].replaceAll('$','').toUpperCase();
      return {kind:'cell',revisions,cell,sheet:sheet?.[1],text:sheet?text.replace(sheet[0],sheet[0].startsWith('》')?'》':''):text};
    }
    const page=/第\s*([0-9一二三四五六七八九十百两]+)\s*页/u.exec(clean);
    if(page&&/\.(?:pptx?|docx?)\b|幻灯片|PPT|旧版 Word/iu.test(text))
      return {kind:'page',revisions,page:versionNumber(page[1]),text};
  }
  const hint=revisions.length||/(?:这|本|上|新|前|旧|首|两|最早|最初|最新|历史|当前|上一|第一)(?:个|一)?版|版本|刚上传的文件|这份文件|来源\s*#|这次.{0,4}上次|上次.{0,4}这次/u.test(clean)||
    /^(?:那|它的?|文件的?)?(?:实际)?(?:变更|修改|更新)(?:时间|日期)/u.test(clean)||
    /[《「].+[》」].*(?:变更|修改|更新)(?:时间|日期)/u.test(text);
  if(!hint)return null;
  const canCorrect=!/[?？]|什么|哪天|何时|是否|不要|不是|不用|别把|不确定|据说|别人|听说|可能|建议|预计|计划|请问|吗|^(?:[>“「"]|他说|她说)/u.test(clean);
  const correction=canCorrect&&(
    /(?:实际)?(?:变更|修改|更新)(?:时间|日期)(?:更正为|改为|是|为|[:：])\s*(.+)$/u.exec(clean)||
    /版(?:实际)?(?:是|是在|于)\s*((?:19|20)\d{2}.+?)\s*(?:改|修改|变更|更新)(?:的|了)$/u.exec(clean));
  const time=/(?:变更|修改|更新)(?:时间|日期)|实际变更|(?:什么时候|哪天|何时)(?:改|修改|更新|变更)|时间线/u.test(clean);
  const compare=/对比|比较|比一比|差异|区别|不同|改了|改动|修改了|变化|新增|删除了|变动|哪些(?:变更|修改|调整)|变了|改过|有什么改|更新了|变更了|改[在到哪]|哪里不一样|差别|变更点|改的地方|\bvs\b/iu.test(clean);
  if(!correction&&!compare&&!time)return null;
  const pair=revisions.length>=2||/对比|比较|差异|区别|不同|上(?:一)?版.{0,5}这版|这版.{0,5}上(?:一)?版/u.test(clean);
  const kind=correction&&!pair?'correct':time&&!pair?'time':'diff';
  return {text,revisions,kind,date:kind==='correct'?versionDate(correction[1]):null};
}

const versionPermittedSQL=`substr(n.source_key,1,1)<>'~' AND n.source_key NOT GLOB 'archive-*'
  AND n.source_key NOT GLOB 'recovered-*' AND n.source_key NOT GLOB 'document-sup-*'`;
const versionRowsSQL=`SELECT n.id,n.title,n.source_key,n.created_at,COALESCE(r.head,n.id) AS head,
  ${uploadOrderSQL} AS uploaded,COALESCE(r.rev,n.rev) AS version,r.name,r.name_key,seg.page,seg.position
  FROM note_versions n ${projectFileJoin}`;
const versionSeries=row=>row.name_key?'file:'+row.name_key:'note:'+row.source_key;
const versionName=row=>row.name??row.title.replace(/^\[[^\]]+\]\s*/u,'');
const versionStop=message=>({known:false,memories:[],evidence:[],scopeReply:'版本查询 · '+message});

async function previousVersionContext(db,owner,before){
  const turn=await db.prepare(`SELECT v.id,v.rev,v.body,o.body AS original_body FROM note_versions v
    JOIN note_versions o ON o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1
    WHERE v.owner=? AND v.id<? AND v.source_key GLOB '~dialogue-*' AND v.rev=2 ORDER BY v.id DESC LIMIT 1`)
    .bind(owner,before).first();
  if(!turn)return null;
  const reply=splitTurn(turn).reply;
  const template=fallbackCitationLines(reply);
  const generated=(await readPersonalOutputs(db,owner,[turn.id])).get(turn.id);
  const ids=generated?.citationMap?.map(item=>item.source)??(template?.personal?template.ids:[]);
  let pins=ids.map((id,i)=>({id,line:generated?.citationMap?.[i]?.line??template?.lines?.[i]})).filter(p=>p.id&&p.line);
  if(template?.comparison?.total===1&&template.parts.some(s=>s.startsWith('修改后 · ')))pins=pins.filter((_,i)=>template.parts[i].startsWith('修改后 · '));
  const numeric=/^(?:公式追踪|数字变化|关联表试算)/u.test(template?.header??'');
  if(numeric)pins=template.header.startsWith('公式追踪')?pins.slice(0,1):pins.slice(1,2);
  return {at:turn.id,ids:numeric?pins.map(p=>p.id):ids.filter(Boolean),pins,comparison:!!template?.comparison,ambiguous:reply.startsWith('版本查询 · 找到了多份'),failed:reply.startsWith('版本查询 · ')};
}

async function selectVersionSeries(db,owner,before,command){
  const {text}=command;
  const outside=text.replace(/《[^》]*》|「[^」]*」/gu,'');
  const numbers=[...outside.matchAll(/(?:来源\s*#?|文件\s*#)\s*(\d{1,14})/gu)];
  if(numbers.length>1||(text.match(/《[^》]+》|「[^」]+」/gu)??[]).length>1)
    return versionStop('请指定同一份资料的两个版本。');
  const number=numbers[0];
  const quoted=/《([^》]+)》|「([^」]+)」/u.exec(text);
  const requested=quoted?.[1]??quoted?.[2];
  const rows=(await db.prepare(`${versionRowsSQL} WHERE n.owner=? AND n.id<? AND ${versionPermittedSQL}
    AND NOT EXISTS(SELECT 1 FROM original_file_needs g WHERE g.owner=n.owner AND g.source=n.id AND g.kind='document' AND g.target IS NOT NULL)
    AND (r.head=n.id OR r.head IS NULL) ORDER BY uploaded DESC,n.id DESC`).bind(owner,before).all()).results;
  const catalog=new Map();
  for(const row of rows){
    const key=versionSeries(row);
    if(!catalog.has(key))catalog.set(key,[]);
    catalog.get(key).push(row);
  }
  let choices=[...catalog.values()];
  if(['trace','why'].includes(command.kind))choices=choices.filter(([r])=>/\.(?:xlsx?|pptx?|docx?)$/iu.test(r.name));
  if(command.kind==='visual')choices=choices.filter(([r])=>/\.(?:xlsx?|pptx?|docx?)$/iu.test(r.name));
  if(command.kind==='cell')choices=choices.filter(([r])=>/\.xlsx?$/iu.test(r.name));
  if(command.kind==='page')choices=choices.filter(([r])=>/\.(?:pptx?|docx?)$/iu.test(r.name));
  const candidates=choices.filter(series=>series.some(row=>requested?versionName(row).normalize('NFC')===requested:
    versionName(row).length>=2&&text.includes(versionName(row))));
  if(requested||candidates.length)choices=candidates;
  const filename=candidates.flat().map(versionName).filter(name=>outside.includes(name)).sort((a,b)=>b.length-a.length)[0];
  const mentions=projectNameHits(filename?outside.replace(filename,''):outside,await knownProjects(db,owner,before));
  const names=uniqueProjects(mentions);
  if(names.length>1)return versionStop('请指定同一个项目中的一份文件。跨项目可以直接问“对比两个项目的进度”。');
  if(names.length){
    const directory=await projectDirectory(db,owner,before);
    const scope=await personalProjectScope(db,owner,{name:names[0],names:await knownProjects(db,owner,before,directory),directory},before);
    const keys=new Set([...scope.bySource.values()].map(s=>s.row.filename?s.row.family:'note:'+s.row.source_key));
    choices=choices.filter(series=>keys.has(versionSeries(series[0])));
  }else if(!requested&&!candidates.length&&!number&&/项目/u.test(text)&&!/(这个|该|本)项目/u.test(text)){
    return versionStop('没有定位到这个项目，请告诉我文件全名。');
  }
  if(!requested&&!candidates.length&&/[^\s《》]+\.(?:pdf|docx?|xlsx?|pptx?|txt|md|csv|png|jpe?g|json|log|html?)\b/iu.test(text))
    return versionStop('没有找到这份文件。请核对文件名。');
  const implicit=!number&&!names.length&&!requested&&!candidates.length;
  const context=implicit&&!/刚(?:刚|才)?(?:上传|导入)|最新上传/u.test(text)?await previousVersionContext(db,owner,before):null;
  const newest=choices[0]?.[0];
  if(command.kind==='correct'&&context?.failed&&newest?.uploaded<context.at&&choices.length>1)
    return versionStop('上一轮没有定位到唯一资料。请带上文件名或来源编号再更正日期。');
  let focus=null;
  const tracing=['trace','why'].includes(command.kind)&&!command.cell&&!command.number;
  if(tracing&&implicit&&context?.comparison&&!command.revisions.length&&(command.kind!=='why'||context.pins.length!==1))
    return versionStop('上一轮同时引用了两版，请指明版本和单元格，例如“v2 汇总!B2 怎么算的？”');
  if(tracing&&implicit&&context&&!context.pins.length)return versionStop('上一轮没有明确的表格引用，请说明要核对的单元格。');
  if(number||context?.ids.length&&(tracing||newest?.uploaded<context.at)){
    const ids=number?[Number(number[1])]:context.ids;
    const pins=(await db.prepare(`${versionRowsSQL} WHERE n.owner=? AND n.id<? AND ${versionPermittedSQL}
      AND n.id IN (SELECT value FROM json_each(?))`).bind(owner,before,JSON.stringify(ids)).all()).results;
    const families=new Set(pins.map(versionSeries));
    choices=choices.filter(series=>families.has(versionSeries(series[0])));
    if(choices.length===1&&pins.length){
      const latest=choices[0][0];
      focus=!number&&command.kind==='why'&&newest?.uploaded>context.at?latest.version:!number&&pins.some(pin=>pin.head===latest.uploaded)?latest.version:Math.max(...pins.map(pin=>pin.version));
    }
  }else if(implicit&&newest&&!(context?.ambiguous&&newest.uploaded<context.at)){
    choices=[choices[0]];
  }
  if(!choices.length)return versionStop('没有找到对应文件，可以告诉我文件全名或来源编号。');
  if(choices.length>1){
    const options=choices.slice(0,6).map(([row])=>'来源 #'+row.head+'（'+(personalSensitive(versionName(row))?'文件':versionName(row))+' · v'+row.version+'）');
    return versionStop('找到了多份资料，'+options.join('、')+'。请指定一个来源编号和要比较的版本。');
  }
  return {series:choices[0],focus,pins:context?.pins};
}

function unsafeVersionPart(part){
  return projectUnsafe(part.title)||projectUnsafe(part.body)||!!part.cells&&personalSensitive(part.cells);
}

async function revisionParts(db,owner,head){
  const parts=(await db.prepare(`SELECT n.id,n.body,n.title,seg.page,r.head,n.created_at,c.sheet,c.cells,f.visual,
    CASE WHEN lower(r.name) LIKE '%.xls' OR lower(r.name) LIKE '%.xlsx' OR lower(r.name) LIKE '%.ppt'
      OR lower(r.name) LIKE '%.pptx' OR lower(r.name) LIKE '%.doc' OR lower(r.name) LIKE '%.docx'
      THEN NOT EXISTS(SELECT 1 FROM original_file_checks ch WHERE ch.owner=n.owner AND ch.source=r.head
        AND ch.generation LIKE 'office-images-4-%' AND ch.state='complete') ELSE 0 END AS partial
    FROM note_versions n
    ${projectFileJoin} LEFT JOIN original_file_cells c ON c.owner=n.owner AND c.source=n.id
    LEFT JOIN original_file_figures f ON f.owner=n.owner AND f.source=n.id
    WHERE n.owner=? AND ${versionPermittedSQL}
    AND (r.head=? OR (r.head IS NULL AND n.id=?)) ORDER BY seg.position`).bind(owner,head,head).all()).results;
  for(const p of parts)if(p.visual)p.visual=JSON.parse(p.visual);
  // Omit only a legacy empty attachment anchor, never blank lines in real text.
  if(parts.length>1&&parts[0].id===head&&parts[0].body===' '&&/\.(?:docx?|pptx?|xlsx?)$/iu.test(parts[0].title))parts.shift();
  return parts;
}

function versionPair(command,series,focus){
  const {revisions,kind}=command,latest=series[0].version;
  const text=command.text.replace(/《[^》]*》|「[^」]*」/gu,'');
  let high=focus??latest;
  if(/最新版|当前版|本版|最新版本/u.test(text))high=latest;
  if(!revisions.length&&kind!=='diff'&&/上(?:一|个)?版|前一版/u.test(text))high--;
  if(!revisions.length&&kind!=='diff'&&/最初版|最早版|首版/u.test(text))high=1;
  let versions;
  if(kind!=='diff')versions=[revisions[0]??high];
  else if(revisions.length===2)versions=revisions;
  else if(revisions.length===1&&!/最新|这版|当前|本版|现在/u.test(text))versions=[revisions[0]-1,revisions[0]];
  else versions=[revisions[0]??(/最初版|最早版|首版/u.test(text)?1:high-1),high];
  if(revisions.length>versions.length||new Set(versions).size!==versions.length)
    return versionStop('请指定'+(kind==='diff'?'两个不同的版本，例如 v1 和 v3。':'一个版本。'));
  if(versions.some(v=>v<1))return versionStop('这份资料没有可用的上一版。');
  const selected=versions.sort((a,b)=>a-b).map(version=>series.find(row=>row.version===version));
  if(selected.some(row=>!row))return versionStop('没有找到指定版本，这份资料当前为 v'+latest+'。');
  return selected;
}

function diffExcerpt(row,other){
  const value=row.text;
  let offset=0,i=0;
  if(other&&value.length>260){
    while(i<value.length&&value[i]===other.text[i])i++;
    offset=Math.max(0,Math.min(i-80,value.length-240));
  }
  const ref=row.more?.findLast(item=>item.offset<=i)??row;
  if(offset&&/[\uDC00-\uDFFF]/u.test(value[offset]))offset--;
  const excerpt=(offset?'…':'')+value.slice(offset,offset+260).replace(/[\uD800-\uDBFF]$/u,'')+(offset+260<value.length?'…':'');
  return {...ref,excerpt:(row.changed?row.changed+' · ':'')+(excerpt||'（空行）')};
}

function versionReplyLine(item){
  return item.label+' · v'+item.version+(item.page?' · 第 '+item.page+' 页':'')+
    ' · 第 '+item.line+' 行：「'+(item.visual?item.visual.label+' · ':item.cell?item.sheet+'!'+item.cell+' · ':'')+item.excerpt+'」 [来源 '+item.id+']';
}

function versionCitationLines(header,parts){
  const match=VERSION_HEADER.exec(header)??SHEET_CHANGE_HEADER.exec(header);
  if(!match||!parts.length||parts.length>44)return null;
  const ids=[],lines=[];
  for(const part of parts){
    const row=/^(?:版本|单元格|页面|插图|原结果|新结果|原依据|新依据|目标单元格|中间公式|引用值|时间依据|新增|删除|修改前|修改后) · v\d+(?: · 第 \d+ 页)? · 第 (\d+) 行：「[^\r\n]*」 \[来源 (\d{1,14})\]$/u.exec(part);
    if(!row)return null;
    lines.push(Number(row[1]));ids.push(Number(row[2]));
  }
  const diff=match[1]!==undefined;
  const total=diff?Number(match[1])+Number(match[2])+Number(match[3]):0;
  return {header,parts,ids,lines,historical:true,personal:true,version:true,
    ...(diff?{comparison:{from:ids[0],to:ids[1],total,shown:Number(match[4])}}:{})};
}

async function versionAnswer(db,owner,command,before,policy,direct){
  const selection=await selectVersionSeries(db,owner,before,command);
  if(selection.scopeReply)return selection;
  const linkedOnly=command.kind==='why'&&command.revisions.length<=1&&
    (selection.series.length===1||/只看关联表|按关联表|主表没变|主表未变/u.test(command.text));
  const selected=versionPair(command.kind==='why'&&!linkedOnly?{...command,kind:'diff'}:command,selection.series,selection.focus);
  if(selected.scopeReply)return selected;
  const heads=selected.map(row=>row.head);
  const [parts,times,blocked]=await Promise.all([
    Promise.all(heads.map(id=>revisionParts(db,owner,id))),revisionTimings(db,owner,heads,before),
    rejectedSources(db,owner,command.text)
  ]);
  if(parts.some(group=>!group.length||group.some(part=>blocked.has(part.id)||unsafeVersionPart(part))))
    return versionStop('资料不可用、已排除或含疑似凭证，未展示内容。请从资料库核对。');
  await Promise.all(parts.map((group,i)=>resolveSheetView(db,owner,group,selected[i],blocked,before,linkedOnly?'latest':'history',command.kind==='why')));
  if(command.kind==='why')return explainSheetChange(db,owner,parts,selected,selection.pins,command,blocked,before,linkedOnly);
  if(command.kind==='trace')return sheetTraceAnswer(parts[0],selected[0],command,selection.pins);
  if(command.kind==='visual'){
    const row=selected[0],version=row.version;
    const matches=parts[0].filter(p=>p.visual?.kind===command.object&&(!command.index||p.visual.index===command.index)
      &&(!command.page||p.page===command.page)&&(!command.sheet||p.visual.sheet===command.sheet)
      &&(!command.inner||p.visual.detail==='内表「'+command.inner+'」'));
    if(!matches.length)return versionStop('这个位置没有单独收录的图中文字，可能与正文重复或未能核实。');
    const slots=new Set(matches.map(p=>JSON.stringify([p.page,p.visual.sheet,p.visual.index])));
    if(slots.size>1)return versionStop('找到了多处匹配，请指定工作表或页码和对象编号。');
    const points=revisionLines(matches).filter(p=>!command.cell||p.visual.ref===command.cell);
    if(!points.length)return versionStop('没有找到这个嵌入单元格的可读内容。');
    if(command.cell&&points.length>1)return versionStop('多个内表都有此单元格，请指定内表名称。');
    if(command.cell&&points.length===1&&linkedSheetCell(parts[0],points[0]))
      return sheetTraceAnswer(parts[0],row,{...command,embedded:true},null);
    const evidence=points.slice(0,10).map(p=>({...diffExcerpt(p),version,title:row.title,label:'插图'}));
    return {known:true,personal:true,propertyMatch:true,memories:[],evidence,report:'version',header:'插图查询 · v'+version};
  }
  if(command.kind==='cell'||command.kind==='page'){
    const cell=command.kind==='cell',row=selected[0],version=row.version;
    let hits=revisionLines(parts[0]).filter(p=>cell?p.cell===command.cell:p.page===command.page&&p.text.trim());
    if(cell){
      const names=[...new Set(parts[0].map(p=>p.sheet).filter(Boolean))];
      const explicit=command.text.replace(row.name,'').replace(VERSION_QUERY,'').replace(command.cell,'');
      const sheet=command.sheet??names.sort((a,b)=>b.length-a.length).find(s=>explicit.includes(s));
      if(sheet)hits=hits.filter(p=>p.sheet.normalize('NFC').toLowerCase()===sheet.normalize('NFC').toLowerCase());
      if(hits.length>1)return versionStop('多个工作表都有 '+command.cell+'，请指定工作表「'+hits[0].sheet+'」等名称。');
    }
    if(!hits.length)return versionStop('这一版没有找到该位置的可读正文。');
    if(cell&&hits.length===1&&linkedSheetCell(parts[0],hits[0]))
      return sheetTraceAnswer(parts[0],row,{...command,sheet:hits[0].sheet,native:true},null);
    const evidence=hits.slice(0,10).map(p=>({...diffExcerpt(p),version,title:row.title,label:cell?'单元格':'页面'}));
    return {known:true,personal:true,propertyMatch:true,memories:[],evidence,report:'version',
      header:(cell?'单元格查询':'页面查询')+' · v'+version};
  }
  if(command.kind==='correct'){
    if(!direct||!command.date)return versionStop('请单独说明准确日期，例如「v2 实际变更时间是 2026年3月8日 14:30」。');
    const saved=await db.prepare(`INSERT INTO personal_version_times(owner,source,turn,changed_at)
      SELECT ?,?,?,? WHERE ${currentSettingRevisionSQL}=? AND EXISTS(
        SELECT 1 FROM note_versions WHERE owner=? AND id=? AND rev=1 AND source_key GLOB '~dialogue-*')
      AND EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=?)
      ON CONFLICT(turn) DO NOTHING RETURNING turn`)
      .bind(owner,heads[0],before,command.date,owner,GOVERNANCE_KEY,policy,owner,before,owner,heads[0]).first();
    if(!saved)return versionStop('资料或权限已变化，时间未更新。');
    const info=times.get(heads[0]);
    info.change={kind:'更正',id:before,line:2,date:command.date};
    info.dates=[info.change,...info.dates.filter(x=>x.kind==='生效')];
  }
  const evidence=selected.map((row,i)=>{
    const info=times.get(row.head);
    return {id:row.head,line:1,page:parts[i][0].page,version:row.version,title:row.title,label:'版本',
      excerpt:versionName(row)+(row.uploaded!==row.head?' · 自动补识别，原文件未变':'')+' · '+versionTimeLabel(info)};
  });
  for(const row of selected){
    for(const point of times.get(row.head).dates){
      evidence.push({...point,label:'时间依据',version:row.version,title:row.title,excerpt:point.kind+' '+point.date});
    }
  }
  let header='版本时间 · v'+selected[0].version;
  if(command.kind==='diff'){
    if(parts.some(group=>!group.some(part=>part.body.trim())))
      return versionStop('至少有一版缺少可比较的文字。请补充识别结果，不能据此判定全文被删除。');
    const partial=parts.some(group=>group[0]?.partial);
    const {counts,changes}=compareRevisionText(...parts,partial);
    const sample=changes.slice(0,10);
    const add=(label,row,other,version)=>evidence.push({label,...diffExcerpt(row,other),version:version.version,title:version.title});
    for(const {old,next} of sample){
      if(old)add(next?'修改前':'删除',old,next,selected[0]);
      if(next)add(old?'修改后':'新增',next,old,selected[1]);
    }
    header='版本对比 · v'+selected[0].version+' → v'+selected[1].version+' · 新增 '+counts.added+
      ' · 删除 '+counts.removed+' · 修改 '+counts.modified+' · 已列 '+sample.length+(partial?' · 图片未全部核实':'');
  }
  return {known:true,personal:true,propertyMatch:true,memories:[],evidence,report:'version',header};
}

async function versionDiffAPI(env,owner,url){
  const db=env.DB,policy=await governance(db,owner);
  if(!policy.enabled)fail('已暂停资料调用。',403);
  const ids=['from','to'].map(key=>Number(url.searchParams.get(key)));
  const offset=Number(url.searchParams.get('offset')??0);
  if(ids.some(id=>!Number.isSafeInteger(id)||id<1)||!Number.isSafeInteger(offset)||offset<0)
    fail('请选择两个不同的版本。');
  const rows=(await db.prepare(`${versionRowsSQL} WHERE n.owner=? AND ${versionPermittedSQL}
    AND n.id IN (?,?) AND (r.head IS NULL OR r.head=n.id) ORDER BY version`).bind(owner,...ids).all()).results;
  if(rows.length!==2||versionSeries(rows[0])!==versionSeries(rows[1]))fail('找不到同一资料的这两个版本。',404);
  const parts=await Promise.all(rows.map(row=>revisionParts(db,owner,row.head)));
  if(parts.some(group=>!group.some(p=>p.body.trim())||group.some(unsafeVersionPart)))
    fail('无法核对完整文字。',409);
  const blocked=await rejectedSources(db,owner,'');
  if(parts.some(group=>group.some(p=>blocked.has(p.id))))fail('资料已被排除。',409);
  await Promise.all(parts.map((group,i)=>resolveSheetView(db,owner,group,rows[i],blocked,Number.MAX_SAFE_INTEGER)));
  const {counts,changes}=compareRevisionText(...parts,parts.some(group=>group[0]?.partial));
  const current=await governance(db,owner);
  if(!current.enabled||current.revision!==policy.revision)fail('资料权限已变化。',409);
  const page=changes.slice(offset,offset+50);
  return json({from:rows[0].version,to:rows[1].version,counts,changes:page,
    next:offset+page.length<changes.length?offset+page.length:null});
}
