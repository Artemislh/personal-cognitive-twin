const PERSONAL_MEMORY_GENERATION=1;
const PERSONAL_RECALL='你之前这样说过，可以打开原话核对：';
const PERSONAL_CONFLICT='你以前对这件事有不同说法。现在以哪条为准？直接告诉我就好：';
const PERSONAL_REMINDER='你之前提到过一条相关的过敏信息：';
const PERSONAL_HEADERS=new Set([PERSONAL_RECALL,PERSONAL_CONFLICT,PERSONAL_REMINDER]);
const PERSONAL_SAVED='记下了。以后聊到相关内容时，我会用这条原话帮你回想。';
const PERSONAL_CORRECTED='记下这次更正了。以后会按你这次说的内容核对。';
const PERSONAL_FORGOTTEN='已停止召回这条记忆。你仍可查看或删除原话。';
const PERSONAL_EXCLUSION=/如果|假设|比如|举例|转述|引用|玩笑|开玩笑|小说|角色扮演|剧情|虚构|测试用例|示例|别人说|助手说|朋友说|据说|不是我说的/u;
const PERSONAL_REPORT=/^(?:我的?(?:朋友|同事|家人|孩子|同学|客户|室友|伴侣)|他|她|他们|她们|别人|用户|助手).*(?:说|过敏|吃|喝|想|准备|打算|可以|能不能)/u;
const personalSubject=/^[\p{L}\p{N}][\p{L}\p{N} .·+_-]{0,39}$/u;
const isPersonalMemoryReply=reply=>[PERSONAL_SAVED,PERSONAL_CORRECTED,PERSONAL_FORGOTTEN].includes(reply)||
  PERSONAL_HEADERS.has(reply.split('\n',1)[0]);

function personalAssertion(value){
  if(!value||PERSONAL_EXCLUSION.test(value)||/[?？]|什么|是否|可能|好像|不确定|(?:吗|么)[。！!]?$/u.test(value))return null;
  const text=value.replace(/[。！!]$/u,'').trim();
  const allergy=/^我(?:现在|以前)?(?:曾经)?对\s*(.{1,40}?)\s*(不过敏|没有过敏|不再过敏|过敏)$/u.exec(text);
  if(allergy){
    const subject=norm(allergy[1]);
    if(personalSubject.test(subject)&&!/[和与及或、]/u.test(subject))
      return {key:'allergy:'+subject,subject,kind:'allergy',value:allergy[2]==='过敏'?'yes':'no'};
  }
  const preference=/^我(?:现在)?(更喜欢|不喜欢|不爱|喜欢|爱吃|爱喝)\s*(.{1,40})$/u.exec(text);
  if(preference){
    const subject=norm(preference[2]);
    if(personalSubject.test(subject))return {key:'preference:'+subject,subject,kind:'preference',value:/^不/u.test(preference[1])?'no':'yes'};
  }
  const profile=/^我(?:现在|目前)?(住在|常住在|负责|从事|在用|使用)\s*(.{1,55})$/u.exec(text);
  if(profile&&personalSubject.test(norm(profile[2]))){
    const field={'住在':'居住地','常住在':'居住地','负责':'工作职责','从事':'行业','在用':'使用工具','使用':'使用工具'}[profile[1]];
    return {key:'profile:'+field,subject:field,kind:'profile',value:profile[2]};
  }
  const clause=parseMemoryClause(text);
  if(clause?.label&&['decided','preference'].includes(clause.state))
    return {key:'decision:'+norm(clause.label),subject:clause.label,kind:'decision',value:clause.value};
  return null;
}

function personalMemoryItems(raw,copied){
  if(explicitFiction(raw)||quotedExternalCritique(raw)||trailingQuoteFrame(raw)||
     PERSONAL_EXCLUSION.test(raw)||archiveSensitiveHints({title:'',messages:[{text:raw}]}).codes.length)return [];
  const items=[];
  let fenced=false;
  for(const [index,line] of lines(raw).entries()){
    const text=line.trim();
    if(/^(?:```|~~~)/u.test(text)){fenced=!fenced;continue;}
    if(fenced||PERSONAL_REPORT.test(text)||copied.has(assistantLine(text)))continue;
    const change=/^(?:(?:请)?(忘掉|忘记|别再记住)|(?:我)?(更正|纠正)[：:，,])\s*/u.exec(text);
    const statement=personalAssertion(change?text.slice(change[0].length):text);
    if(statement)items.push({...statement,line:index+2,operation:change?.[1]?'forget':change?.[2]||/^我现在改为/u.test(text)?'correct':'assert'});
  }
  return items.slice(0,16);
}

async function indexPersonalSource(db,owner,row,revision){
  const user=decodeDialogue(row.body,1)?.user;
  const items=user?personalMemoryItems(user,await dialogueCopySpans(db,owner,row.id)):[];
  await db.prepare(`INSERT INTO personal_memory_sources(owner,source,generation,items)
    SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=? AND rev=1 AND source_key GLOB '~dialogue-*')
    AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    ON CONFLICT(owner,source) DO UPDATE SET generation=excluded.generation,items=excluded.items
    WHERE personal_memory_sources.generation<>excluded.generation`)
    .bind(owner,row.id,PERSONAL_MEMORY_GENERATION,JSON.stringify(items),owner,row.id,owner,GOVERNANCE_KEY,revision).run();
}

export async function runPersonalMemoryBatch(env,owner,expectedPolicy=null){
  if(env.TWIN_PERSONAL_MODE!==true)return false;
  const db=env.DB,policy=await governance(db,owner);
  if(!policy.enabled||expectedPolicy!==null&&expectedPolicy!==policy.revision)return false;
  const {results}=await db.prepare(`SELECT n.id,n.body FROM note_versions n
    LEFT JOIN personal_memory_sources m ON m.owner=n.owner AND m.source=n.id
    WHERE n.owner=? AND n.source_key GLOB '~dialogue-*' AND n.rev=1
    AND (m.source IS NULL OR m.generation<>?) ORDER BY n.id DESC LIMIT 48`)
    .bind(owner,PERSONAL_MEMORY_GENERATION).all();
  for(const row of results)await indexPersonalSource(db,owner,row,policy.revision);
  return results.length===48;
}

function personalQueryMatches(message,item){
  const query=norm(message);
  if(PERSONAL_EXCLUSION.test(query)||PERSONAL_REPORT.test(query)||/^[「『“">]/u.test(query))return false;
  const subject=norm(item.subject);
  if(item.kind==='allergy')return query.includes(subject)&&
    /吃|尝|饮|喝|点|买|做|食用|食谱|过敏|配料|能不能|可不可以/u.test(query);
  if(item.kind==='profile'&&/我的|我现在|我目前/u.test(query)){
    const fields={'居住地':/住哪|住在|居住地/u,'工作职责':/负责|工作职责/u,'行业':/从事|行业/u,'使用工具':/在用|用的工具|使用的工具/u};
    if(fields[item.subject]?.test(query))return true;
  }
  return query.includes(subject)&&(/[?？]|之前|以前|多少|什么|哪里|哪儿|哪天|怎么|记得|有没有|是否|吗/u.test(message));
}

async function recallPersonalFacts(db,owner,message,before,excluded){
  const {results}=await db.prepare(`SELECT n.id,m.items FROM personal_memory_sources m
    JOIN note_versions n ON n.owner=m.owner AND n.id=m.source
    WHERE m.owner=? AND n.id<? AND m.generation=? AND m.items<>'[]'
    ORDER BY n.id DESC`).bind(owner,before,PERSONAL_MEMORY_GENERATION).all();
  const topics=new Map();
  for(const row of results){
    for(const item of JSON.parse(row.items).reverse()){
      if(!personalQueryMatches(message,item))continue;
      const history=topics.get(item.key)??{items:[],closed:false};
      if(history.closed)continue;
      topics.set(item.key,history);
      if(item.operation==='forget'){history.closed=true;continue;}
      if(!history.items.some(x=>x.value===item.value))history.items.push({...item,id:row.id});
      if(item.operation==='correct')history.closed=true;
    }
  }
  const stories=[];
  for(const history of topics.values()){
    const conflict=history.items.length>1;
    const relevant=history.items.filter((item,index)=>index<2&&!excluded.has(item.id));
    if(!relevant.length||conflict&&relevant.length<2)continue;
    const warning=relevant[0].kind==='allergy'&&relevant.some(x=>x.value==='yes');
    if(!warning&&relevant[0].kind==='allergy'&&!/过敏|之前|以前/u.test(message))continue;
    stories.push({conflict,warning,relevant});
  }
  stories.sort((a,b)=>Number(b.warning)-Number(a.warning)||Number(b.conflict)-Number(a.conflict));
  const first=stories[0];
  if(!first)return null;
  const ranked=first.conflict?first.relevant:stories.filter(x=>!x.conflict&&x.warning===first.warning).flatMap(x=>x.relevant);
  const evidence=[];
  for(const {id,line} of ranked.slice(0,3)){
    const row=await db.prepare("SELECT body FROM note_versions WHERE owner=? AND id=? AND rev=1 AND source_key GLOB '~dialogue-*'")
      .bind(owner,id).first();
    const excerpt=row&&lines(row.body)[line-1]?.trim();
    if(excerpt)evidence.push({id,line,title:'分身对话',excerpt,author:'user'});
  }
  if(!evidence.length||first.conflict&&evidence.length<2)return null;
  const header=first.conflict?PERSONAL_CONFLICT:first.warning?PERSONAL_REMINDER:PERSONAL_RECALL;
  return {known:true,memories:[],evidence,personal:true,scopeReply:header+'\n'+
    evidence.map(x=>'第 '+x.line+' 行：「'+x.excerpt+'」 [来源 '+x.id+']').join('\n')};
}

async function personalDialogue(env,owner,message,originalId,policy){
  const db=env.DB;
  await runPersonalMemoryBatch(env,owner,policy);
  const projection=await db.prepare('SELECT items FROM personal_memory_sources WHERE owner=? AND source=? AND generation=?')
    .bind(owner,originalId,PERSONAL_MEMORY_GENERATION).first();
  const items=projection?JSON.parse(projection.items):[];
  if(items.length){
    const reply=items.every(x=>x.operation==='forget')?PERSONAL_FORGOTTEN:
      items.some(x=>x.operation==='correct')?PERSONAL_CORRECTED:PERSONAL_SAVED;
    return {known:true,memories:[],evidence:[],personal:true,scopeReply:reply};
  }
  return recallPersonalFacts(db,owner,message,originalId,await rejectedSources(db,owner,message));
}
