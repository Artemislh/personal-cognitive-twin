const PROJECT_REPORT_HEADER=/^项目(对比|沿革) · 「([^」]{2,40})」(?:、?「[^」]{2,40}」){0,3}（(?:按入库顺序，最多显示最近 12 条原文|按变更日期，未知时间另列，最多 12 条|按项目列出当前原文)）$/u;

function projectReportIntent(raw){
  if(!raw||raw.length>200||/[\r\n]/u.test(raw)||PERSONAL_EXCLUSION.test(raw)||projectUnsafe(raw))return null;
  if(/对比|比较一下|^(?:请|帮我|请帮我)?比较|有何区别|有什么区别|有哪些差异|有什么不同|有什么差别|有何差异|分别是|分别由|对照一下|哪里不一样|有什么差异/u.test(raw))return 'compare';
  if(/实际变更时间|实际变更日期|历史变化|历史版本|变更历史|变更记录|变化记录|时间线|沿革|历次|变化过程|历史记录|怎么变的|怎么变了|怎么变化|怎么改的|如何变化|如何变更|有过哪些变化|有哪些变化|有什么变化|改过几次|变了几次|之前叫什么|以前叫什么|改名记录|有哪些别名|别名有哪些|别名是什么|旧名是什么|原来叫什么|项目的?历史[?？。]?$|从.+到.+怎么变|变化历史|历史变更|曾用名|历史沿革|有哪些变更|的变化[?？。]?$/u.test(raw))return 'history';
  return null;
}

const PROJECT_REPORT_FIELD=/(?:负责人|截止日期|上线时间|最大重试次数|重试次数|重试上限|缓存有效期|缓存\s*TTL|风险|阻塞|下一步|待办|状态|进度|进展|里程碑|决定|结论)/iu;
function projectReportField(text){
  const field=PROJECT_REPORT_FIELD.exec(text)?.[0];
  if(!field)return null;
  if(/重试/u.test(field))return '最大重试次数';
  if(/缓存/u.test(field))return '缓存有效期';
  if(/状态|进度|进展/u.test(field))return '进度';
  return field;
}
function matchesReportField(text,field){
  if(field==='进度')return /进度|进展|状态|已完成|里程碑|上线了/u.test(text);
  if(field==='最大重试次数')return /重试次数|重试上限/u.test(text);
  if(field==='缓存有效期')return /缓存有效期|缓存\s*TTL/iu.test(text);
  return text.includes(field);
}

async function projectTimeline(db,owner,selection,before,field=null,excluded=new Set(),namesOnly=false){
  const {name,directory}=selection;
  const entries=[];
  for(const event of directory.events){
    if(field||excluded.has(event.turn)||namesOnly&&event.kind==='move')continue;
    if(![event.prior,event.label].some(label=>label&&projectHasKey(name,projectKey(label))))continue;
    const original=decodeDialogue(event.body,1)?.user;
    if(original)entries.push({id:event.turn,recordedAt:event.created_at,author:'user',title:'项目变更',
      line:2,excerpt:original.trim(),kind:event.kind});
  }
  if(!namesOnly){
    const scope=await personalProjectScope(db,owner,selection,before,true);
    const heads=[...scope.bySource.values()].filter(({row})=>!row.source_key.startsWith('~')&&
      !row.source_key.startsWith('archive-')).map(({row})=>row.file_head??row.id);
    const timings=await revisionTimings(db,owner,heads,before);
    const last=new Map();
    for(const {row,spans} of [...scope.bySource.values()].reverse()){
      if(excluded.has(row.id))continue;
      const lines=spans.filter(span=>!declaredProject(span.text)&&(!field||matchesReportField(span.text,field)));
      const important=lines.filter(span=>PROJECT_FIELD.test(span.text.trim())||projectReportField(span.text)||propose(span.text).length);
      for(const span of field?lines:important.length?important:lines.slice(0,1)){
        const fact=projectProperty(span.text.trim(),name);
        const key=JSON.stringify([row.family,fact?.subject,fact?.relation??projectReportField(span.text)??span.line]);
        const value=fact?projectPropertyValue(fact):norm(span.text);
        if(last.get(key)===value)continue;
        last.set(key,value);
        const info=timings.get(row.file_head??row.id);
        const direct=statedEventDate(span.text);
        const time=direct?{date:direct,id:row.id,line:span.line,kind:'变更'}:info?.change;
        const inScope=time&&(time.kind==='更正'||scope.bySource.get(time.id)?.lines.has(time.line));
        const changed=inScope&&!excluded.has(time.id)?time:null;
        entries.push({...projectEvidence({row},span),changed,modifiedAt:info?.modifiedAt,kind:row.filename?'file':span.author==='user'?'chat':'note',
          ...(row.page?{page:row.page}:{})});
      }
    }
  }
  return entries.sort((a,b)=>(a.changed?.date??'').localeCompare(b.changed?.date??'')||a.id-b.id||a.line-b.line);
}

function compareProjectEvidence(scope,field){
  const groups=scope.properties.filter(group=>field?group.relation===field:group.values.size>1);
  if(groups.length){
    const conflict=groups.find(group=>group.values.size>1);
    if(conflict)return projectConflictProofs(conflict).map(x=>({...x,conflict:true}));
    return groups.slice(0,3).map(group=>{
      const {source,span}=group.values.values().next().value;
      return projectEvidence(source,span);
    });
  }
  if(field){
    const matches=[];
    for(const source of scope.bySource.values()){
      for(const span of source.spans){
        if(matchesReportField(span.text,field))matches.push(projectEvidence(source,span));
        if(matches.length===3)return matches;
      }
    }
    return matches;
  }
  return projectHighlights(scope,3).map(({source,span})=>projectEvidence(source,span));
}

async function projectReport(db,owner,message,before,kind,excluded){
  const directory=await projectDirectory(db,owner,before);
  const names=await knownProjects(db,owner,before,directory);
  const selected=uniqueProjects(projectNameHits(message,names)).map(item=>projectByKey(names,item.key));
  if(!selected.length&&kind==='history'&&PROJECT_FOLLOW.test(message)){
    const prior=await inferPersonalProject(db,owner,message,before);
    if(prior?.name)selected.push(prior.name);
  }
  const history=kind==='history';
  const stop=scopeReply=>({known:false,memories:[],evidence:[],scopeReply});
  if(history?selected.length!==1:selected.length<2||selected.length>4)
    return stop(history?'请说出要查看变化的一个项目名。':'请说出要对比的两个到四个已有项目名。别名和旧名按同一个项目计算。');
  const fields=[...new Set((message.match(new RegExp(PROJECT_REPORT_FIELD,'giu'))??[]).map(projectReportField))];
  if(history&&!fields.length){
    const subject=/(?:项目|这份资料)的?([\p{L}\p{N}._-]{2,32}?)(?:的)?(?:历史变化|变更记录|变更历史|怎么变的|怎么改的|的变化)[?？。]?$/u.exec(message)?.[1];
    if(subject&&!/^(?:最近|最近的|全部|过去|整体|所有|历史)$/u.test(subject))fields.push(subject);
  }
  if(fields.length>(history?1:3))return stop(history?'请指定一个字段，或直接问整个项目的历史变化。':'请一次选取不超过三个要比较的字段。');
  const evidence=[],missing=[];
  for(const name of selected){
    const selection={name,names,directory};
    if(history){
      const points=await projectTimeline(db,owner,selection,before,fields[0],excluded,/别名|曾用名|旧名|原来叫什么|以前叫什么|之前叫什么|改名记录/u.test(message));
      for(const point of points.slice(-12)){
        evidence.push({...point,group:name.label});
        const time=point.changed;
        if(time&&(time.id!==point.id||time.line!==point.line))evidence.push({...time,changed:time,kind:'date',
          title:'时间依据',excerpt:time.kind+' '+time.date,group:name.label,recordedAt:point.recordedAt});
      }
      continue;
    }
    const scope=resolveProjectFacts(await personalProjectScope(db,owner,selection,before),name,excluded);
    const seen=new Set();
    for(const field of fields.length?fields:[null]){
      const points=compareProjectEvidence(scope,field);
      if(!points.length)missing.push({name:name.label,field});
      for(const point of points){
        const key=point.id+':'+point.line;
        if(seen.has(key))continue;
        seen.add(key);
        evidence.push({...point,group:name.label});
      }
    }
  }
  if(!evidence.length)return stop('这些项目里没有找到符合条件的可核对原文。');
  const chronological=evidence.some(point=>point.changed);
  const labels=selected.map(item=>'「'+item.label+'」').join('、');
  return {known:true,personal:true,propertyMatch:true,memories:[],evidence,report:kind,missing,
    header:'项目'+(history?'沿革':'对比')+' · '+labels+(history?chronological?'（按变更日期，未知时间另列，最多 12 条）':'（按入库顺序，最多显示最近 12 条原文）':'（按项目列出当前原文）'),
    ...(history?{project:selected[0]}:{})};
}

function projectReportReply(result){
  const rows=result.evidence.map(point=>{
    const detail=point.kind==='date'?'时间依据':point.kind==='alias'?'别名':point.kind==='rename'?'改名':point.kind==='move'?'归属纠正':
      point.author==='user'?'原话':'v'+point.sourceVersion+(point.page?' 第 '+point.page+' 页':'');
    const day=point.changed?'变更 '+point.changed.date:(result.report==='history'?'入库 ':'')+versionClock(point.recordedAt).slice(0,10);
    return '「'+point.group+'」'+(point.conflict?'（待核对）':'')+' · '+day+' · '+detail+' · 第 '+point.line+
      ' 行：「'+point.excerpt+'」 [来源 '+point.id+']';
  });
  return [result.header,...rows,...result.missing.map(({name,field})=>'「'+name+'」'+(field??'')+'暂无匹配原文。')].join('\n');
}
