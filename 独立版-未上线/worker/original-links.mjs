// Read attachment hints only from the indexed branch. Never follow asset URLs.
function namedAttachments(text){
  const names=[];
  for(const pattern of [/[《「“"\x60]([^》」”"\x60\r\n]{1,115}\.[a-z0-9]{1,10})[》」”"\x60]/giu,
    /(?:^|附件(?:名|是|为)?|文件名|上传了?|[：:\s，、])\s*([^/\\:\s，。；、？！《》「」“”"\x60]{1,105}\.(?:pdf|docx|png|jpe?g|txt|md|csv|json|log|html?|xlsx?|pptx?|zip))(?=$|[\s，。；、？！])/giu]){
    for(const hit of text.matchAll(pattern)){
      const name=attachmentHint({name:hit[1]})?.name;
      if(name&&!names.includes(name))names.push(name);
    }
  }
  return names;
}

export function originalNeeds(row){
  if(projectUnsafe(row.title))return [];
  const out=[];
  if(/^document-[a-f0-9]{40}-(?:p\d{3}-)?\d{3}$/u.test(row.source_key)){
    if(projectUnsafe(row.body))return [];
    const name=row.title.replace(/^\[[^\]]+\]\s*/u,'').replace(/ \d+\/\d+$/u,'');
    const page=Number(/-p(\d{3})-\d{3}$/u.exec(row.source_key)?.[1])||null;
    const projects=originalFileProjects(name,[row]);
    return [{kind:'document',line:1,slot:1,name,page,project:projects.length===1?projects[0].label:null}];
  }
  const records=row.source_key.startsWith(CHAT)?[{text:splitTurn(row).user,author:'user',branch:'selected',line:2}]:
    isIndexedPartKey(row.source_key)?archiveRecords(row.body):null;
  if(!records)return out;
  const title=row.source_key.startsWith('archive-')?projectCue(row.title.replace(/^\[[^\]]+\]\s*/u,'')):null;
  for(const m of records){
    if(m.branch!=='selected'||m.split||projectUnsafe(m.text))continue;
    const user=m.author==='user'&&!PERSONAL_EXCLUSION.test(m.text)&&!/^["“>]/u.test(m.text);
    const names=user?namedAttachments(m.text):[];
    if(!m.attachmentCount&&(!user||!/(?:附件|附上|上传了|见文件)/u.test(m.text)||/[?？]|缺件|关联到|原件检查/u.test(m.text)))continue;
    const count=m.attachmentCount||names.length;
    const projects=user?uniqueProjects(lines(m.text).map(projectCue)):[];
    const project=projects.length===1?projects[0].label:!projects.length&&user?title?.label:null;
    for(let index=0;index<Math.min(count,999);index++){
      const hint=m.attachments?.[index];
      const name=hint?.name??(names.length===count&&!m.attachments?.some(x=>x?.name)?names[index]:null);
      out.push({kind:'attachment',line:m.line,slot:index+1,name,size:hint?.size,digest:hint?.sha256,project});
    }
  }
  return out;
}

function fileLinkIntent(raw){
  if(!raw||raw.length>140||/[\r\n]/u.test(raw)||PERSONAL_EXCLUSION.test(raw)||projectUnsafe(raw))return null;
  const text=raw.trim().normalize('NFKC').replace(/[。!]+$/u,'');
  const assign=/^(?:请|帮我)?把(?:刚(?:刚|才)?上传的(?:文件|原件|附件)|来源\s*#?\s*(\d+))\s*(?:关联到|补到|对应到|绑定到)(?:缺件|附件)\s*#?\s*(\d+)$/u.exec(text);
  if(assign)return {id:Number(assign[2]),source:assign[1]?Number(assign[1]):0};
  const remove=/^(?:取消|解除)(?:缺件|附件)\s*#?\s*(\d+)\s*(?:的)?关联$/u.exec(text);
  if(remove)return {id:Number(remove[1]),source:null};
  if(!/(附件|原件|原文件|缺件)/u.test(text)||!/(哪些|缺|补齐|未关联|已关联|清单|找回|还差|漏了|多少)/u.test(text))return null;
  if(/对比|比较|区别|修改|版本|帮我写|怎么|为什么|如果/u.test(text))return null;
  const project=/^(?:帮我|查一下|看看|查看)?([^，。？?！]{2,40}?)项目/u.exec(text)?.[1];
  const label=project&&!/哪些|什么|所有|各个|几个/u.test(project)?projectName(project)?.label:null;
  const linked=!/缺|没|未|还差/u.test(text)&&/已|补齐了|找回了|有哪些附件|附件有哪些|有哪些原件|原件有哪些/u.test(text);
  return {linked,project:label,
    offset:Math.min(1000000,Math.max(0,(Number(/第\s*(\d+)\s*页/u.exec(text)?.[1])||1)-1)*12)};
}

function fileLinkReply(env,intent,turn,revision,direct){
  const links=env.TWIN_FILE_LINKS;
  const stop=text=>({known:false,memories:[],evidence:[],scopeReply:'附件核对 · '+text});
  const evidence=[];
  function pin(key,id,line,excerpt){
    evidence.push({id,line,title:'附件核对',excerpt:'缺件 #'+key+' · '+excerpt});
  }
  let header;
  if(intent.id!==undefined){
    if(!direct||!Number.isSafeInteger(intent.id)||!Number.isSafeInteger(intent.source??0)||intent.id<1)return stop('请单独说明要关联的文件与缺件编号。');
    const result=links.assign(intent.id,intent.source,turn,revision);
    if(!result)return stop('未找到可关联的聊天附件，或文件校验不符。请核对缺件和来源编号。');
    header=result.target?'已按你的说明关联原件。':'已解除关联，原话和文件都保留。';
    pin(intent.id,result.source,result.line,'原消息');
    if(result.target)pin(intent.id,result.target,1,'指定原件');
    env.TWIN_WAKE_PERSONAL_MEMORY?.();
  }else{
    const list=links.status(intent.linked,12,intent.offset,intent.project);
    if(list.paused)return stop('资料调用已暂停。');
    header=(intent.project?'「'+intent.project+'」项目 · ':'')+'已关联 '+list.linked+' 项，待补 '+list.missing+' 项。';
    if(!list.items.length)return stop(header);
    if(!intent.linked){
      const first=list.items.find(item=>item.kind==='attachment');
      header+='直接丢入原文件即可。';
      if(first)header+='手动指定时可说「把刚上传的文件关联到缺件 #'+first.id+'」。';
    }
    if((intent.linked?list.linked:list.missing)>intent.offset+12)header+='还有更多，可问第 '+(intent.offset/12+2)+' 页。';
    for(const item of list.items){
      const title=item.title.replace(/[\r\n]/gu,' ').slice(0,80);
      pin(item.id,item.source,item.line,(item.project?item.project+' · ':'')+title+' · '+(item.expected||'未记录附件名'));
      if(item.target)pin(item.id,item.target,1,item.file+' · v'+item.version+(item.page?' · 第 '+item.page+' 页':'')+
        (item.method==='name'?' · 仅文件名匹配':item.method==='manual'?' · 你指定的文件':''));
    }
  }
  return {known:true,personal:true,propertyMatch:true,memories:[],evidence,report:'links',header:'附件核对 · '+header};
}
