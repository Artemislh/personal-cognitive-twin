const PERSONAL_MEMORY_GENERATION=2;
const PERSONAL_RECALL='你之前这样说过，可以打开原话核对：';
const PERSONAL_ORIGINALS='我找到了相关原文，可以打开来源核对：';
const PERSONAL_VECTOR_HEADER='我从相关资料里找到了这些原话，可以打开来源核对：';
const PERSONAL_MIXED_HEADER='我结合关键词和语义找到了这些原话，可以打开来源核对：';
const PERSONAL_CONFLICT='你以前对这件事有不同说法。现在以哪条为准？直接告诉我就好：';
const PERSONAL_REMINDER='你之前提到过一条相关的过敏信息：';
const PERSONAL_HEADERS=new Set([PERSONAL_RECALL,PERSONAL_ORIGINALS,PERSONAL_VECTOR_HEADER,PERSONAL_MIXED_HEADER,PERSONAL_CONFLICT,PERSONAL_REMINDER]);
const PERSONAL_SAVED='记下了。以后聊到相关内容时，我会用这条原话帮你回想。';
const PERSONAL_CORRECTED='记下这次更正了。以后会按你这次说的内容核对。';
const PERSONAL_FORGOTTEN='已停止召回这条记忆。你仍可查看或删除原话。';
const PERSONAL_RECEIPTS=[PERSONAL_SAVED,PERSONAL_CORRECTED,PERSONAL_FORGOTTEN];
const PERSONAL_EXCLUSION=/如果|假设|比如|举例|转述|引用|玩笑|开玩笑|小说|角色扮演|剧情|虚构|测试用例|示例|别人说|助手说|朋友说|据说|不是我说的/u;
const PERSONAL_REPORT=/^(?:我的?(?:朋友|同事|家人|孩子|同学|客户|室友|伴侣)|他|她|他们|她们|别人|用户|助手).*(?:说|过敏|吃|喝|想|准备|打算|可以|能不能)/u;
const personalSubject=/^[\p{L}\p{N}][\p{L}\p{N} .·+_-]{0,39}$/u;
const personalHeader=text=>PERSONAL_RECEIPTS.reduce((header,receipt)=>header.startsWith(receipt+' ')?header.slice(receipt.length+1):header,text);
const isPersonalMemoryReply=reply=>PERSONAL_RECEIPTS.includes(reply)||
  SHEET_CHANGE_HEADER.test(reply.split('\n',1)[0])||VERSION_HEADER.test(reply.split('\n',1)[0])||reply.startsWith('版本查询 · ')||reply.startsWith('原件检查 · ')||reply.startsWith('附件核对 · ')||
  PROJECT_REPORT_HEADER.test(reply.split('\n',1)[0])||/^(?:已将「|已将来源 #|项目归类未改动。)/u.test(reply)||
  /^(?:我在「[^」]{2,40}」项目里发现了不同说法。|已记下「[^」]{2,40}」项目的更正。)/u.test(personalHeader(reply))||
  [PERSONAL_RECALL,PERSONAL_REMINDER,PERSONAL_CONFLICT].includes(personalHeader(reply.split('\n',1)[0]));
const currentPersonalSourceSQL=`((n.rev=1 AND n.source_key GLOB '~dialogue-*') OR
  (n.source_key GLOB 'archive-*' AND n.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=n.owner AND z.source_key=n.source_key)))`;
const PERSONAL_FOLLOW_UP=/^(?:那(?:么|样|这个|一种)?|这(?:个|样|事)|它|刚才|接着|继续|上面|再(?:具体|详细|说|解释))|(?:再详细一点|继续说)[。！!？?]?$/u;
const personalSentences=text=>text.split(/(?<=[。！？!?；;])\s*|[\r\n]+/u).map(x=>x.trim()).filter(Boolean);
const personalSensitive=text=>archiveSensitiveHints({title:'',messages:[{text}]}).codes.length>0;
const personalSearchAlias=text=>text.replace(/走查|\breview\b/giu,'评审');

function personalAssertion(value){
  if(!value||PERSONAL_EXCLUSION.test(value)||/[?？]|什么|是否|可能|好像|不确定|(?:吗|么)[。！!]?$/u.test(value))return null;
  const text=value.replace(/[。！!；;]$/u,'').trim();
  const allergy=/^我(?:现在|以前|之前|曾经|最近|也)?对\s*(.{1,40}?)\s*(没有过敏(?:反应)?|已经不过敏|不再过敏|不过敏|有过敏反应|会过敏|过敏)$/u.exec(text);
  if(allergy){
    const subject=norm(allergy[1]);
    if(personalSubject.test(subject)&&!/[和与及或、]/u.test(subject))
      return {key:'allergy:'+subject,subject,kind:'allergy',value:/^(?:有|会)?过敏/u.test(allergy[2])?'yes':'no',
        updated:/现在|不再|已经/u.test(text)};
  }
  const moved=/^(?:其实|对了[，,]?\s*)?我(?:现在|目前|刚刚?|已经|最近|上(?:个)?(?:月|周|星期)|去年|今年|前[一二两三四五六七八九十\d]+(?:天|周|个月))*\s*(?:搬(?:到|去|回)了?|改住|现住(?:在)?)\s*(.{1,40}?)(?:了)?$/u.exec(text);
  if(moved&&personalSubject.test(norm(moved[1])))return {key:'profile:居住地',subject:'居住地',kind:'profile',value:moved[1],updated:true};
  const preference=/^我(?:现在)?(更喜欢|不喜欢|不爱|喜欢|爱吃|爱喝)\s*(.{1,40})$/u.exec(text);
  if(preference){
    const subject=norm(preference[2]);
    if(personalSubject.test(subject))return {key:'preference:'+subject,subject,kind:'preference',
      value:/^不/u.test(preference[1])?'no':'yes',updated:/^我现在/u.test(text)};
  }
  const profile=/^我(?:现在|目前)?(住在|常住在|负责|从事|在用|使用)\s*(.{1,55})$/u.exec(text);
  if(profile&&personalSubject.test(norm(profile[2]))){
    const field={'住在':'居住地','常住在':'居住地','负责':'工作职责','从事':'行业','在用':'使用工具','使用':'使用工具'}[profile[1]];
    return {key:'profile:'+field,subject:field,kind:'profile',value:profile[2],updated:/^我(?:现在|目前)/u.test(text)};
  }
  // Only a named event with an explicit time can replace an earlier schedule.
  const schedule=/(?<name>[a-z][a-z0-9._-]{1,35}|[\p{Script=Han}]{2,24}(?=的))\s*的?\s*(?<event>评审|走查|review|例会|验收|上线|联调|交付)\s*(?<verb>改到|挪到|调整到|延到|提前到|推迟到|放在?|定在|约在|安排在|为)\s*(?<time>(?:[下本这]?(?:周|星期)[一二三四五六日天]|今天|明天|后天|\d{1,2}月\d{1,2}[日号])[^，,。；;]{0,22})/iu.exec(text)?.groups;
  if(schedule&&!/^(?:他说|她说|同事说|客户说|听说)/u.test(text)){
    const subject=personalSearchAlias(norm(schedule.name+' '+schedule.event));
    return {key:'schedule:'+subject,subject,kind:'schedule',value:schedule.time.replace(/了$/u,'').trim(),
      updated:/改|挪|调|延|提前|推迟/u.test(schedule.verb)};
  }
  const clause=parseMemoryClause(text);
  if(clause?.label&&['decided','preference'].includes(clause.state))
    return {key:'decision:'+norm(clause.label),subject:clause.label,kind:'decision',value:clause.value};
  return null;
}

function personalStatement(text){
  const change=/^(?:(?:请)?(忘掉|忘记|别再记住)|(?:我)?(更正|纠正)[：:，,])\s*/u.exec(text);
  const statement=personalAssertion(change?text.slice(change[0].length):text);
  if(!statement)return null;
  const {updated,...item}=statement;
  return {...item,operation:change?.[1]?'forget':change?.[2]||updated||/^我现在改为/u.test(text)?'correct':'assert'};
}

function personalMemoryItems(raw,copied,firstLine,at){
  if(explicitFiction(raw)||quotedExternalCritique(raw)||trailingQuoteFrame(raw)||personalSensitive(raw)||
     /^(?:如果|假设|比如|举例|转述|引用|玩笑|据说|以上是)/u.test(raw.trim()))return [];
  const items=[];
  let fenced=false;
  for(const [index,line] of lines(raw).entries()){
    const text=line.trim();
    if(/^(?:```|~~~)/u.test(text)){fenced=!fenced;continue;}
    if(fenced||PERSONAL_REPORT.test(text)||copied.has(assistantLine(text))||/^[>「『“"]/u.test(text))continue;
    for(const sentence of personalSentences(text)){
      if(copied.has(assistantLine(sentence)))continue;
      const statement=personalStatement(sentence);
      if(statement)items.push({...statement,line:firstLine+index,at});
    }
  }
  return items.slice(0,16);
}

async function indexPersonalSource(db,owner,row,revision){
  let items=[];
  if(row.source_key.startsWith(CHAT)){
    const user=decodeDialogue(row.body,1)?.user;
    if(user)items=personalMemoryItems(user,await dialogueCopySpans(db,owner,row.id),2,row.created_at);
  }else if(isIndexedPartKey(row.source_key)&&!personalSensitive(row.title)){
    const copied=new Set();
    for(const turn of archiveRecords(row.body)??[]){
      if(turn.branch!=='selected'||turn.split)continue;
      if(turn.author==='assistant'){
        for(const line of assistantSpans([turn.text]))copied.add(line);
      }else{
        items.push(...personalMemoryItems(turn.text,copied,turn.line,turn.time).filter(x=>x.operation!=='forget'));
      }
    }
  }
  await db.prepare(`INSERT INTO personal_memory_sources(owner,source,generation,items)
    SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM note_versions n WHERE n.owner=? AND n.id=? AND ${currentPersonalSourceSQL})
    AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    ON CONFLICT(owner,source) DO UPDATE SET generation=excluded.generation,items=excluded.items
    WHERE personal_memory_sources.generation<>excluded.generation`)
    .bind(owner,row.id,PERSONAL_MEMORY_GENERATION,JSON.stringify(items),owner,row.id,owner,GOVERNANCE_KEY,revision).run();
}

export async function runPersonalMemoryBatch(env,owner,expectedPolicy=null){
  if(env.TWIN_PERSONAL_MODE!==true)return false;
  const db=env.DB,policy=await governance(db,owner);
  if(!policy.enabled||expectedPolicy!==null&&expectedPolicy!==policy.revision)return false;
  const {results}=await db.prepare(`SELECT n.id,n.body,n.source_key,n.title,n.created_at FROM note_versions n
    LEFT JOIN personal_memory_sources m ON m.owner=n.owner AND m.source=n.id
    WHERE n.owner=? AND ${currentPersonalSourceSQL}
    AND (m.source IS NULL OR m.generation<>?) ORDER BY n.id DESC LIMIT 48`)
    .bind(owner,PERSONAL_MEMORY_GENERATION).all();
  for(const row of results)await indexPersonalSource(db,owner,row,policy.revision);
  return results.length===48;
}

const PERSONAL_AVOID=/不想|不打算|没打算|不准备|不再|不会|不要|避免|别|不/u;
const PERSONAL_CONSUMPTION=/吃|尝|饮|喝|点|买|做|食用|食谱|配料|能不能|可不可以/u;
const PERSONAL_ALLERGY_QUESTION=/过敏|忌口|哪些.{0,8}(?:不能|要避免|别)(?:吃|碰)|什么.{0,8}(?:不能|要避免)(?:吃|碰)/u;

function memoryQuestion(message){
  return personalSentences(message).filter(text=>!personalStatement(text)&&!PERSONAL_EXCLUSION.test(text)&&
    !PERSONAL_REPORT.test(text)&&!/^[「『“">]/u.test(text));
}

async function recentPersonalTurns(db,owner,before){
  const {results}=await db.prepare(`SELECT id,body FROM note_versions
    WHERE owner=? AND source_key GLOB '~dialogue-*' AND rev=1 AND id<?
    AND created_at>=? ORDER BY id DESC LIMIT 2`)
    .bind(owner,before,new Date(Date.now()-24*60*60*1000).toISOString()).all();
  return results.flatMap(row=>{
    const user=decodeDialogue(row.body,1)?.user;
    const context=user&&!personalSensitive(user)?memoryQuestion(user).join(' '):'';
    return context?[{id:row.id,user:context}]:[];
  });
}

function personalQueryMatches(question,prior,item){
  const query=norm(question);
  const subject=norm(item.subject);
  if(item.kind==='allergy'){
    const hasSubject=query.includes(subject);
    if(PERSONAL_ALLERGY_QUESTION.test(query))return hasSubject||/忌口|哪些|什么|有没有过敏|过敏史|过敏清单/u.test(query);
    if(!PERSONAL_CONSUMPTION.test(query)||(!hasSubject&&!prior.includes(subject)))return false;
    const action=query.match(/(?:吃|尝|饮|喝|点|买|做|食用|碰)/u);
    return !action||!PERSONAL_AVOID.test(query.slice(Math.max(0,action.index-4),action.index));
  }
  if(item.kind==='profile'&&/我(?:的|现在|目前|住|负责|在用|从事)/u.test(query)){
    const fields={'居住地':/住哪|住在|居住地/u,'工作职责':/负责|工作职责/u,'行业':/从事|行业/u,'使用工具':/在用|用的工具|使用的工具/u};
    if(fields[item.subject]?.test(query))return true;
  }
  if(item.kind==='schedule'){
    const subjectMatch=personalSearchTopic(question)?.includes(subject);
    return subjectMatch||personalSearchTopic(prior)?.includes(subject)&&/几点|何时|什么时候|哪天|上午|下午|几点钟|日期/u.test(query);
  }
  return query.includes(subject)&&/[?？]|之前|以前|多少|什么|哪里|哪儿|哪天|怎么|记得|有没有|是否|吗/u.test(question);
}

async function recallPersonalFacts(db,owner,questions,before,excluded,prior=''){
  if(!questions.length)return null;
  const {results}=await db.prepare(`SELECT n.id,m.items FROM personal_memory_sources m
    JOIN note_versions n ON n.owner=m.owner AND n.id=m.source
    WHERE m.owner=? AND n.id<=? AND m.generation=? AND m.items<>'[]' AND ${currentPersonalSourceSQL}`)
    .bind(owner,before,PERSONAL_MEMORY_GENERATION).all();
  const topics=new Map();
  const facts=results.flatMap(row=>JSON.parse(row.items).map(item=>({...item,id:row.id,sortTime:Date.parse(item.at)||0})));
  facts.sort((a,b)=>b.sortTime-a.sortTime||b.id-a.id||b.line-a.line);
  for(const item of facts){
    if(!questions.some(question=>personalQueryMatches(question,prior,item)))continue;
    const history=topics.get(item.key)??{items:[],closed:false};
    if(history.closed)continue;
    topics.set(item.key,history);
    if(item.operation==='forget'){history.closed=true;continue;}
    if(!history.items.some(x=>x.value===item.value))history.items.push(item);
    if(item.operation==='correct')history.closed=true;
  }
  const stories=[];
  for(const history of topics.values()){
    const conflict=history.items.length>1;
    const relevant=history.items.filter((item,index)=>index<2&&!excluded.has(item.id));
    if(!relevant.length||conflict&&relevant.length<2)continue;
    const warning=relevant[0].kind==='allergy'&&relevant.some(x=>x.value==='yes');
    if(!warning&&relevant[0].kind==='allergy'&&!questions.some(question=>PERSONAL_ALLERGY_QUESTION.test(question)))continue;
    stories.push({conflict,warning,relevant});
  }
  stories.sort((a,b)=>Number(b.warning)-Number(a.warning)||Number(b.conflict)-Number(a.conflict));
  const first=stories[0];
  if(!first)return null;
  const ranked=first.conflict?first.relevant:stories.filter(x=>!x.conflict&&x.warning===first.warning).flatMap(x=>x.relevant);
  const evidence=[];
  for(const {id,line} of ranked.slice(0,3)){
    const row=await db.prepare(`SELECT body,title FROM note_versions n WHERE n.owner=? AND n.id=? AND ${currentPersonalSourceSQL}`)
      .bind(owner,id).first();
    const excerpt=row&&lines(row.body)[line-1]?.trim();
    if(excerpt)evidence.push({id,line,title:row.title,excerpt,author:'user'});
  }
  if(!evidence.length||first.conflict&&evidence.length<2)return null;
  const header=first.conflict?PERSONAL_CONFLICT:first.warning?PERSONAL_REMINDER:PERSONAL_RECALL;
  return {known:true,memories:[],evidence,personal:true,header};
}

function personalSearchTopic(question){
  const core=norm(question).replace(/(?:[。！!?？；;])+$/u,'')
    .replace(/^(?:请|帮我|找一下|查一下|查查|找找|我想知道|你(?:还)?记得|关于|我们|我(?=之前|以前|上次)|(?:之前|以前|上次|当时)(?:说过|聊过|提到过|定的|定了)?)+\s*/u,'')
    .replace(/(?:最终|之前|后来)?(?:约在|定在|安排在|放在)?(?:什么时间|什么时候|哪天|几点|怎么安排|怎么样|在哪|的安排|是什么)(?:了|来着|吗|呢)?$/u,'')
    .replace(/[「」《》“”]/gu,'').trim();
  if(core.length<2||core.length>80||/^(?:那|这|它|然后|接着|接下来|怎么办|怎么样|什么|哪里|为什么|后来|刚才)$/u.test(core))return null;
  return personalSearchAlias(core)
    .replace(/([a-z\d])(?=\p{Script=Han})|(\p{Script=Han})(?=[a-z\d])/gu,'$1$2 ');
}

async function personalDialogueSearch(db,owner,message,before,excluded){
  const questions=memoryQuestion(message);
  if(!questions.length)return {found:null,history:[]};
  const follows=questions.some(question=>PERSONAL_FOLLOW_UP.test(question));
  const history=follows?await recentPersonalTurns(db,owner,before):[];
  const prior=norm(history[0]?.user??'');
  const facts=await recallPersonalFacts(db,owner,questions,before,excluded,prior);
  if(facts?.header===PERSONAL_REMINDER)return {found:facts,history};
  const project=await inferPersonalProject(db,owner,message,before);
  if(project?.ambiguous)return {found:null,history:[],project};
  if(project?.capture){
    const row=await db.prepare('SELECT id,source_key,body,rev,title FROM note_versions WHERE owner=? AND id=?').bind(owner,before).first();
    const spans=row?await projectSourceSpans(db,owner,row):[];
    const corrected=spans.some(({text})=>isProjectCorrection(row,text.trim(),project.name)&&projectProperty(text.trim(),project.name));
    return {found:null,history:[],project:{...project,corrected}};
  }
  if(project){
    const scope=resolveProjectFacts(await personalProjectScope(db,owner,project,before),project.name,excluded);
    const property=projectPropertyAnswer(scope,project);
    const evidence=property?.evidence??(project.overview?projectHighlights(scope,3).map(({source,span})=>projectEvidence(source,span)):
      project.query?(await workbenchEvidence(db,owner,{query:project.query,includeDialogue:true},{before,excluded,projectScope:scope})).evidence.slice(0,3):[]);
    const conflict=!property&&evidence.map(x=>projectConflictAt(scope,x.id,x.line)).find(Boolean);
    const found=evidence.length?{known:true,memories:[],evidence:conflict?projectConflictProofs(conflict):evidence,
      personal:true,header:PERSONAL_ORIGINALS,project:project.name,propertyMatch:!!(conflict||property),
      projectConflict:!!(conflict||property?.conflict)}:null;
    return {found,history:[],project:{...project,scope}};
  }
  if(facts)return {found:facts,history};
  const inherit=questions.some(question=>/^(?:那(?:是|定|安排|具体)|这个(?:是|定|安排)|刚才(?:是|具体)|接着|继续)/u.test(question));
  const topics=questions.filter(question=>!PERSONAL_CONSUMPTION.test(question)||/[?？]|查|找|记得|之前|上次/u.test(question));
  if(inherit&&prior)topics.push(history[0].user);
  const searches=new Set(topics.map(personalSearchTopic).filter(query=>query&&!PERSONAL_FOLLOW_UP.test(query)));
  for(const query of [...searches].slice(0,3)){
    const result=await workbenchEvidence(db,owner,{query,includeDialogue:true},{before,excluded});
    if(result.evidence.length)return {found:{...result,evidence:result.evidence.slice(0,3),personal:true,header:PERSONAL_ORIGINALS},history};
  }
  return {found:null,history};
}

function personalEvidenceReply(result,receipt){
  if(result.report==='links')return [result.header,...result.evidence.map(p=>p.excerpt+' · 第 '+p.line+' 行 [来源 '+p.id+']')].join('\n');
  if(result.report==='version')return [result.header,...result.evidence.map(versionReplyLine)].join('\n');
  if(result.report)return projectReportReply(result);
  const label=result.project?(result.projectConflict?PROJECT_DISAGREEMENT:PROJECT_HEADER).replace('{name}',result.project.label):result.header;
  const header=receipt?receipt+' '+label:label;
  return header+'\n'+result.evidence.map(x=>'第 '+x.line+' 行：「'+x.excerpt+'」'+
    (x.attachmentCoverage==='omitted'?'（原附件未导入）':'')+' [来源 '+x.id+']').join('\n');
}

async function personalDialogue(env,owner,message,originalId,policy,direct=false){
  if(direct&&env.TWIN_FILE_CHECKS&&/^(?:请|帮我|查一下|看看|查看)?(?:已有资料|旧资料|原件|文件|资料|后台|自动|的|\s)*(?:补解析|解析|补识别|识别|OCR)(?:的|工作|任务|现在|都|检查|进度|状态|情况|到哪了|怎么样了?|完成了?吗|结束了?吗|好了吗|完了?吗|[。？?！!\s])+$/iu.test(message)){
    const status=env.TWIN_ORIGINAL_FILES.checkStatus(owner);
    const notes=status.paused?['已暂停']:!status.total?['目前没有可检查的原文件。']:[
      '已检查 '+status.checked+' / '+status.total+' 份，自动补齐 '+status.updated+' 份。',
      status.pending?'还有 '+status.pending+' 份正在排队或识别。':'',
      status.retry?status.retry+' 份将自动重试。':'',
      status.review||status.withheld?'有 '+(status.review+status.withheld)+' 份未全部采用，可在资料库核对。':''
    ];
    return {history:[],hasQuestion:true,project:{report:'version'},found:{known:false,memories:[],evidence:[],
      scopeReply:'原件检查 · '+notes.join('')}};
  }
  if(env.TWIN_FILE_LINKS){
    const intent=fileLinkIntent(message);
    if(intent)return {found:fileLinkReply(env,intent,originalId,policy,direct),history:[],project:{report:'version'},hasQuestion:true};
    env.TWIN_FILE_LINKS.sync();
  }
  const question=versionQuestion(message);
  if(question){
    const found=await versionAnswer(env.DB,owner,question,originalId,policy,direct);
    return {found,history:[],project:{report:'version'},hasQuestion:true};
  }
  if(direct){
    const command=projectChangeIntent(message);
    if(command){
      const found=await applyProjectChange(env.DB,owner,originalId,command,policy);
      env.TWIN_FILE_LINKS?.reconsider();
      return {found,history:[],project:{action:true},hasQuestion:false};
    }
  }
  const db=env.DB;
  await runPersonalMemoryBatch(env,owner,policy);
  await refreshPersonalProjectSource(env,owner,originalId);
  const projection=await db.prepare('SELECT items FROM personal_memory_sources WHERE owner=? AND source=? AND generation=?')
    .bind(owner,originalId,PERSONAL_MEMORY_GENERATION).first();
  const items=projection?JSON.parse(projection.items):[];
  const receipt=!items.length?null:items.every(x=>x.operation==='forget')?PERSONAL_FORGOTTEN:
    items.some(x=>x.operation==='correct')?PERSONAL_CORRECTED:PERSONAL_SAVED;
  const excluded=await rejectedSources(db,owner,message);
  const report=projectReportIntent(message);
  if(report&&(message.includes('项目')||PROJECT_FOLLOW.test(message)||projectNameHits(message,await knownProjects(db,owner,originalId)).length)){
    const found=await projectReport(db,owner,message,originalId,report,excluded);
    return {found,history:[],project:{report},excluded,hasQuestion:true};
  }
  const {found,history,project}=await personalDialogueSearch(db,owner,message,originalId,excluded);
  return {found,history,project,excluded,receipt,hasQuestion:memoryQuestion(message).some(question=>/[?？]|请|帮我|怎么|什么|哪里|哪天|查|找/u.test(question))};
}
