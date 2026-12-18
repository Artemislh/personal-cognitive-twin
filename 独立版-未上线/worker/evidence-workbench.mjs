// Bounded lexical matching shared by workbench search and personal dialogue.
// Dialogue asks for earlier sources and filters lines that cannot answer it.
const ROLE_POINT=Object.freeze({user:4,document:2,note:1,assistant:0});
const BENCH_LIMIT=48;
const STOP_WORDS=new Set(['资料','内容','记录','信息','情况','东西','主题','试试','现在','之前','关于','相关','我的','数据','有没有']);
function lexicalPlan(text){
  const direct=norm(text).replace(/^(?:可以请你|请问|告诉我|帮我(?:查一下|找一下|看看|查询|找)|我想知道|我想查)+\s*/u,'')
    .replace(/[?？。！!]+$/u,'').trim();
  const core=direct.replace(/^(?:(?:我|我们|这个项目)的|关于|现在|目前|之前|当时)+/u,'')
    .replace(/(?:是什么|有哪些|怎么样|多久|多长时间|多少|多大|何时|什么时候|吗|呢)+$/u,'');
  const keys=[...new Set(core.replace(/(?:的数据|关于|现在|目前|当时|是用什么|用什么|是什么|选哪种|选什么|需要|是不是|要不要|有没有|要保留|要保存)/gu,
    token=>token==='要保留'?' 保留':token==='要保存'?' 保存':' ')
    .split(/[\s,，、:：;；。?？!?/]+/u).map(x=>x.trim()).filter(x=>x.length>=2&&!STOP_WORDS.has(x)))];
  const phrase=core.length>=2&&!STOP_WORDS.has(core)?core:null;
  const meaningful=keys.length>=1&&keys.length<=5?keys:[];
  const sqlKeys=[...new Set([phrase,...meaningful].filter(Boolean))].slice(0,6);
  return {phrase,keys:meaningful,sqlKeys};
}
function literalGrade(text,plan){
  // Case-fold only here; positions must still refer to the exact stored line.
  const hay=text.toLowerCase();
  if(plan.phrase){
    const pos=hay.indexOf(plan.phrase);
    if(pos>=0)return {grade:100,position:pos,match:'literal'};
  }
  if(!plan.keys.length)return null;
  const positions=plan.keys.map(k=>hay.indexOf(k));
  if(positions.some(p=>p<0))return null;
  const lo=Math.min(...positions),hi=Math.max(...positions);
  if(hi-lo>160)return null; // Independent fragments far apart are not supporting evidence.
  return {grade:80,position:lo,match:'keywords'};
}
function benchSpans(row,copied=new Set()){
  if(row.source_key.startsWith('archive-'))return archiveEvidenceSpans(row.body);
  if(row.source_key.startsWith(CHAT)){
    const user=splitTurn(row).user,external=quotedExternalCritique(user),fiction=explicitFiction(user),frame=trailingQuoteFrame(user);
    return lines(user).map((text,i)=>({text,line:i+2,author:'user',time:row.created_at,origin:'dialogue',...(fiction?{fiction}:{}),
      ...(copied.has(assistantLine(text))?{quotedAssistant:true}:{}),
      ...(frame?.labels[i]?{sourceFrame:frame.labels[i]}:{}),
      ...(frame?.labels[i]==='external-quote'||frame?.labels[i]==='quote-label'||external&&i>=external.firstQuoteLine&&i<=external.lastQuoteLine?{labeledExternalAdvice:true}:{})}));
  }
  const author=row.source_key.startsWith('document-')?'document':'note';
  return lines(row.body).map((text,i)=>({text,line:i+1,author,time:null}));
}
function personalEvidenceSpans(span,structured,topic){
  const sentences=personalSentences(span.text);
  const parts=structured||sentences.some(text=>personalStatement(text))?
    sentences.flatMap(text=>text.split(/[，,]/u)):sentences;
  return parts.map(text=>text.trim()).filter(text=>text&&!personalStatement(text)&&
    !PERSONAL_REPORT.test(text)&&!/[?？]|(?:吗|呢)[。！!]?$/u.test(text)&&(topic===null||personalSearchTopic(text)!==topic))
    .map(text=>({...span,text}));
}
async function workbenchEvidence(db,owner,p,{before=null,excluded=null,projectScope=null,activeFiles=before!==null}={}){
  const initial=await governance(db,owner);
  const empty=extra=>({known:false,memories:[],evidence:[],...extra});
  if(!initial.enabled)return empty({paused:true});
  const personal=before!==null;
  const q=picker(p.query,100),plan=lexicalPlan(q);
  const role=p.evidenceRole??'all';
  if(!['all','user','assistant','material'].includes(role))fail('请选择来源类型。');
  if(!plan.sqlKeys.length)return empty({});
  const keys=personal?[...new Set(plan.sqlKeys.flatMap(key=>key.includes('评审')?
    [key,key.replaceAll('评审','走查'),key.replaceAll('评审','review')]:[key]))]:plan.sqlKeys;
  const isRole=e=>role==='all'||(role===e.author&&!e.quotedAssistant&&!e.labeledExternalAdvice)||(role==='material'&&(e.author==='document'||e.author==='note'));
  const rejected=excluded??await rejectedSources(db,owner,q);
  const memories=personal?[]:(await memoryRows(db,owner))
    .filter((x,i,all)=>all.findIndex(y=>y.key===x.key)===i)
    .filter(x=>!rejected.has(x.source)&&literalGrade(x.topic+' '+x.value,plan)).slice(0,6);
  const candidates=(await db.prepare(`SELECT v.id,v.title,v.body,v.rev,v.source_key,v.created_at,
    CASE WHEN substr(v.source_key,1,10)=? THEN (SELECT MAX(z.id) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
      ELSE v.id END AS link_id${personal?',m.items AS personal_items':''}
    FROM note_versions v ${personal?'LEFT JOIN personal_memory_sources m ON m.owner=v.owner AND m.source=v.id':''}
    WHERE v.owner=? ${personal?'AND v.id<?':''} AND ((
      substr(v.source_key,1,1)<>'~' AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ) OR (?=1 AND substr(v.source_key,1,10)=? AND v.rev=1))
    ${activeFiles?'AND '+activeOriginalNote('v'):''}
    ${projectScope?'AND v.id IN (SELECT value FROM json_each(?))':''}
    AND (${keys.map(()=>'instr(lower(v.body),?)>0').join(' OR ')})
    ORDER BY v.id DESC LIMIT ?`).bind(CHAT,owner,...(personal?[before]:[]),p.includeDialogue===true?1:0,CHAT,
      ...(projectScope?[projectScope.ids]:[]),...keys,BENCH_LIMIT+1).all()).results;
  const best=[];
  for(const row of candidates.slice(0,BENCH_LIMIT)){
    if(rejected.has(row.link_id)||personal&&rejected.has(row.id))continue;
    if(personal&&(row.source_key.startsWith(ARCHIVE_COPY_KEY)||personalSensitive(row.title)))continue;
    let top;
    const copied=row.source_key.startsWith(CHAT)?await dialogueCopySpans(db,owner,row.id):undefined;
    const archivedLines=personal&&row.source_key.startsWith('archive-')?new Set((archiveRecords(row.body)??[])
      .filter(turn=>turn.author==='user'&&turn.branch==='selected'&&!turn.split&&!personalSensitive(turn.text))
      .flatMap(turn=>lines(turn.text).map((_,index)=>turn.line+index))):null;
    const memoryLines=personal&&row.personal_items?new Set(JSON.parse(row.personal_items).map(item=>item.line)):null;
    const spans=(projectScope?projectScope.bySource.get(row.id).spans:benchSpans(row,copied)).filter(isRole);
    const matches=!personal?spans:spans
      .filter(e=>e.author!=='assistant'&&!e.quotedAssistant&&!e.labeledExternalAdvice&&!e.fiction&&!personalSensitive(e.text)&&
        (!archivedLines||archivedLines.has(e.line)))
      .flatMap(e=>e.author==='user'?personalEvidenceSpans(e,memoryLines?.has(e.line),plan.phrase):[e]);
    for(const e of matches){
      const hit=literalGrade(personal?personalSearchAlias(e.text):e.text,plan);
      if(!hit)continue;
      const order=hit.grade+(e.quotedAssistant||e.labeledExternalAdvice||e.fiction?-1:ROLE_POINT[e.author]);
      if(!top||top.order<order){
        const {text,...meta}=e;
        const at=Math.max(0,hit.position-72);
        const excerpt=text.slice(at,at+390);
        top={id:personal?row.id:row.link_id,title:row.title,...meta,excerpt:personal?excerpt.trim():excerpt,match:hit.match,order};
      }
    }
    if(top)best.push(top);
  }
  const now=await governance(db,owner);
  if(!now.enabled||now.revision!==initial.revision)return empty({paused:true});
  best.sort((a,b)=>b.order-a.order||b.id-a.id);
  const evidence=best.slice(0,6).map(({order,...rest})=>rest);
  return {known:!!(memories.length||evidence.length),memories,evidence,scanLimited:candidates.length>BENCH_LIMIT};
}
