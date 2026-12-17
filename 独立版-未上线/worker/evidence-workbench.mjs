// Bounded lexical matching, only for the user's explicit workbench search.
// Model context (local and cloud) continues using the existing, stricter retriever.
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
async function workbenchEvidence(db,owner,p){
  const initial=await governance(db,owner);
  const empty=extra=>({known:false,memories:[],evidence:[],...extra});
  if(!initial.enabled)return empty({paused:true});
  const q=picker(p.query,100),plan=lexicalPlan(q);
  const role=p.evidenceRole??'all';
  if(!['all','user','assistant','material'].includes(role))fail('请选择来源类型。');
  if(!plan.sqlKeys.length)return empty({});
  const isRole=e=>role==='all'||(role===e.author&&!e.quotedAssistant&&!e.labeledExternalAdvice)||(role==='material'&&(e.author==='document'||e.author==='note'));
  const rejected=await rejectedSources(db,owner,q);
  const memories=(await memoryRows(db,owner))
    .filter((x,i,all)=>all.findIndex(y=>y.key===x.key)===i)
    .filter(x=>!rejected.has(x.source)&&literalGrade(x.topic+' '+x.value,plan)).slice(0,6);
  const candidates=(await db.prepare(`SELECT v.id,v.title,v.body,v.rev,v.source_key,v.created_at,
    CASE WHEN substr(v.source_key,1,10)=? THEN (SELECT MAX(z.id) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
      ELSE v.id END AS link_id
    FROM note_versions v WHERE v.owner=? AND ((
      substr(v.source_key,1,1)<>'~' AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ) OR (?=1 AND substr(v.source_key,1,10)=? AND v.rev=1))
    AND (${plan.sqlKeys.map(()=>'instr(lower(v.body),?)>0').join(' OR ')})
    ORDER BY v.id DESC LIMIT ?`).bind(CHAT,owner,p.includeDialogue===true?1:0,CHAT,...plan.sqlKeys,BENCH_LIMIT+1).all()).results;
  const best=[];
  for(const row of candidates.slice(0,BENCH_LIMIT)){
    if(rejected.has(row.link_id))continue;
    let top;
    const copied=row.source_key.startsWith(CHAT)?await dialogueCopySpans(db,owner,row.id):undefined;
    for(const e of benchSpans(row,copied)){
      if(!isRole(e))continue;
      const hit=literalGrade(e.text,plan);
      if(!hit)continue;
      const order=hit.grade+(e.quotedAssistant||e.labeledExternalAdvice||e.fiction?-1:ROLE_POINT[e.author]);
      if(!top||top.order<order){
        const {text,...meta}=e;
        const at=Math.max(0,hit.position-72);
        top={id:row.link_id,title:row.title,...meta,excerpt:text.slice(at,at+390),match:hit.match,order};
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
