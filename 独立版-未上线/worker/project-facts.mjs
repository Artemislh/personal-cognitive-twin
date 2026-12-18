// Only group properties with a single expected value. Tasks, risks and dependencies may coexist.
const PROJECT_SINGLES=new Set(['负责人','上线时间','截止日期']);
const PROJECT_PROPERTY=/^(负责人|上线时间|截止日期)\s*(?:[:：]|是|为|改为|改成|定为|调整为|改到|定在)\s*(.{1,80}?)\s*[。！!]?$/u;

function projectProperty(text,name){
  if(text.length>300||PROJECT_QUESTION.test(text)||HYP.test(text)||PERSONAL_EXCLUSION.test(text)||/^(?:[>`「“"]|听说|据悉)|不确定|可能|(?:吗|呢)[。！!]?$/u.test(text))return null;
  let statement=text.replace(PROJECT_CORRECTION,'').normalize('NFKC').replace(/\s+/gu,' ');
  const prefix=projectNameHits(statement,[name])[0];
  if(prefix?.at===0)statement=statement.slice(prefix.end).replace(/^\s*(?:项目)?[的：:，,\s]*/u,'');
  statement=statement.replace(/^(.{1,80}?)以(.{1,80}?)为准[。！!]?$/u,'$1为$2');
  const field=PROJECT_PROPERTY.exec(statement);
  if(field&&!/[，,。；;！？]|说过|表示|改为|还是|待确认/u.test(field[2]))
    return {subject:name.label,relation:field[1],object:field[2]};
  // The project itself can own a setting without a named component.
  if(/^(?:最大重试次数|重试上限|缓存有效期|缓存 TTL)/u.test(statement)){
    const direct=propose('本项目'+statement)[0];
    if(direct&&SCOPED_SINGLE_VALUE.has(direct.relation))return {...direct,subject:name.label};
  }
  const fact=propose(statement)[0];
  if(fact&&SCOPED_SINGLE_VALUE.has(fact.relation))return fact;
  return null;
}

function projectPropertyValue(fact){
  const value=norm(fact.object).replace(/\s+/gu,'');
  const duration=fact.relation==='缓存有效期'&&/^(\d+)(毫秒|秒|分钟|小时|天)$/u.exec(value);
  return duration?String(Number(duration[1])*({毫秒:1,秒:1000,分钟:60000,小时:3600000,天:86400000})[duration[2]]):value;
}

function isProjectCorrection(row,text,name){
  // Only an explicit, single-line statement in a native user turn can supersede other evidence.
  return row.source_key.startsWith(CHAT)&&splitTurn(row).user.trim()===text&&
    projectHasKey(name,projectCue(text)?.key)&&
    (PROJECT_CORRECTION.test(text)||/改为|改成|调整为|改到|以.+为准[。！!]?$/u.test(text));
}

// Sources arrive newest first. A later contradictory upload reopens a disagreement.
// Filter superseded lines from lexical and vector retrieval as well as from summaries.
function resolveProjectFacts(scope,name,excluded=new Set()){
  const groups=new Map(),bySpan=new Map(),bySource=new Map();
  for(const [id,source] of scope.bySource){
    if(excluded.has(id))continue;
    const spans=[];
    for(const span of source.spans){
      const text=span.text.trim().replace(/^[-*]\s+/u,'');
      const original=source.row.reassigned&&projectCue(text);
      const context=original?{...name,aliases:[...(name.aliases??[]),original.label]}:name;
      const fact=projectProperty(text,context);
      if(fact){
        const key=JSON.stringify([projectKey(fact.subject),fact.relation]);
        if(!groups.has(key))groups.set(key,{subject:fact.subject,relation:fact.relation,values:new Map()});
        const group=groups.get(key);
        if(group.correction)continue;
        const item={source,span,fact,group};
        const value=projectPropertyValue(fact);
        if(isProjectCorrection(source.row,text,context)){
          group.correction=item;
          group.values.set(value,item);
        }else if(!group.values.has(value))group.values.set(value,item);
        bySpan.set(span,item);
      }
      spans.push(span);
    }
    if(spans.length)bySource.set(id,{...source,spans,lines:new Set(spans.map(span=>span.line))});
  }
  const properties=[...groups.values()];
  const conflicts=properties.filter(group=>group.values.size>1);
  return {...scope,bySource,ids:JSON.stringify([...bySource.keys()]),properties,conflicts,bySpan};
}

function projectPropertyMatch(group,name,query){
  const term=projectKey(query).replace(/[的\s]/gu,'').replace(/^(?:到底|现在|目前|当前|最新)+|(?:呢|吗|是|为|[?？。])+$/gu,'')
    .replace('重试上限','最大重试次数').replace('缓存ttl','缓存有效期')
    .replace(/(?:到底)?(?:是|为)?(?:几次|几秒|几分钟|多久|什么时候|哪天|多少|谁|哪位)$/u,'')
    .replace(/^谁负责$/u,'负责人').replace(/^上线$/u,'上线时间');
  const subject=projectKey(group.subject).replace(/[的\s]/gu,'');
  return term===group.relation||term===subject+group.relation||
    (projectKey(group.subject)===name.key&&term==='项目'+group.relation);
}

function projectConflictProofs(group){
  return [...group.values.values()].slice(0,3).map(({source,span})=>projectEvidence(source,span));
}

// A partial keyword or a semantic match can pick just one side of a disagreement.
function projectConflictAt(scope,id,line){
  if(!scope?.conflicts.length)return null;
  const span=scope.bySource.get(id)?.spans.find(x=>x.line===line);
  const group=scope.bySpan.get(span)?.group;
  return group?.values.size>1?group:null;
}

function projectPropertyAnswer(scope,project){
  const groups=project.overview?scope.conflicts:
    scope.properties.filter(group=>projectPropertyMatch(group,project.name,project.query));
  const conflict=groups.find(group=>group.values.size>1);
  if(!groups.length)return null;
  if(conflict)return {conflict:true,evidence:projectConflictProofs(conflict)};
  const selected=groups.slice(0,3).map(group=>group.values.values().next().value);
  return {conflict:false,evidence:selected.map(({source,span})=>projectEvidence(source,span))};
}

// Prefill only the field from the latest visible disagreement. The user supplies the value.
function projectCorrectionPrompt(template){
  const name=template?.project;
  if(!name||template.ids.some(id=>!id)||template.ids.length<2||
    personalHeader(template.header)!==PROJECT_DISAGREEMENT.replace('{name}',name.label))return null;
  const text=/^第 \d+ 行：「(.*)」/u.exec(template.parts[0])?.[1];
  const fact=text&&projectProperty(text.trim().replace(/^[-*]\s+/u,''),name);
  if(!fact||!PROJECT_LABEL.test(fact.subject))return null;
  const field=(projectKey(fact.subject)===name.key?'':fact.subject)+fact.relation;
  return {field,prefix:'更正：'+name.label+'项目的'+field+'为'};
}
