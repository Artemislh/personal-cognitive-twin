const scopedOwnerError=()=>fail('找不到该私有空间或知识库。',404);
const scopedConfigRev=p=>Number.isSafeInteger(p)&&p>=1;
function scopedField(value,max,empty=false){
  if(!scopedText(value,max,empty))fail('输入为空或超出长度限制。');
  return value.trim();
}
function requireScopedId(id){if(!scopedId(id))scopedOwnerError();}
async function scopedRow(db,owner,type,id){
  requireScopedId(id);
  const key=scopedKey(type,id);
  const row=await db.prepare('SELECT body,rev,created_at FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,key).first();
  const item=row&&scopedRecord(key,row.body);
  if(!item||item.type!==type)scopedOwnerError();
  return {...item.value,revision:row.rev,createdAt:row.created_at};
}
async function requireScopedKnowledgeBase(db,owner,spaceId,baseId){
  requireScopedId(spaceId);requireScopedId(baseId);
  const base=await scopedRow(db,owner,'base',baseId);
  if(base.spaceId!==spaceId)scopedOwnerError();
  await scopedRow(db,owner,'space',spaceId);
  return base;
}
async function scopedList(db,owner,type,spaceId=null,baseId=null,query=null,limit=40){
  const args=[owner,scopedKey(type,'')+'*'];
  let filter='';
  if(spaceId!==null){filter+=" AND json_extract(v.body,'$.spaceId')=?";args.push(spaceId);}
  if(baseId!==null){filter+=" AND json_extract(v.body,'$.baseId')=?";args.push(baseId);}
  if(query!==null){
    if(type==='faq'){filter+=" AND (instr(lower(json_extract(v.body,'$.question')),lower(?))>0 OR instr(lower(json_extract(v.body,'$.answer')),lower(?))>0)";args.push(query,query);}
    if(type==='msg'){filter+=" AND instr(lower(json_extract(v.body,'$.text')),lower(?))>0";args.push(query);}
  }
  const data=await db.prepare(`SELECT v.source_key,v.body,v.rev,v.created_at FROM note_versions v
    WHERE v.owner=? AND v.source_key GLOB ? AND json_valid(v.body) ${filter}
    AND v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ORDER BY v.id DESC LIMIT ?`).bind(...args,limit).all();
  return data.results.flatMap(row=>{
    const item=scopedRecord(row.source_key,row.body);
    return item?.type===type?[{...item.value,revision:row.rev,createdAt:row.created_at}]:[];
  });
}
async function scopedInsert(db,owner,type,value,prev=0,guard=null,source=null){
  const key=scopedKey(type,value.id),body=JSON.stringify(value);
  if(!scopedRecord(key,body))fail('知识空间记录格式无效。');
  const digest=await hash(JSON.stringify([SCOPED_RECORD_TITLE,body,[]]));
  const row=await db.prepare(`INSERT INTO note_versions (owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,'[]',?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    ${guard?' AND (SELECT rev FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1)=?':''}
    ${source?' AND EXISTS (SELECT 1 FROM note_versions WHERE owner=? AND source_key=?)':''}
    RETURNING rev,created_at`).bind(owner,key,SCOPED_RECORD_TITLE,body,digest,new Date().toISOString(),prev+1,owner,key,prev,
      ...(guard?[owner,scopedKey('space',guard.id),guard.revision]:[]),...(source?[owner,scopedKey('msg',source)]:[])).first();
  if(!row)fail('空间设置刚被修改，请重新加载后再试。',409);
  return {...value,revision:row.rev,createdAt:row.created_at};
}
async function scopedLocalIndex(db,owner,space,base,adapter){
  const settings=async()=>{
    const row=await db.prepare("SELECT rev,body FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1")
      .bind(owner,'~material-config-'+base.id).first();
    return {revision:row?.rev??0,profile:row?materialProfile(JSON.parse(row.body)):materialDefaults};
  };
  const gate=async()=>await scopedRow(db,owner,'space',space.id);
  const canRead=async()=>(await gate()).recall;
  const source=msg=>({source:msg.id,version:msg.revision,original:msg.text,title:base.name,page:null});
  const job=adapter(owner,base.id,{
    canRead,
    async snapshot(){
      const before=await gate();if(!before.recall)return null;
      const config=await settings(), entries=await scopedList(db,owner,'msg',space.id,base.id,null,101);
      if(entries.length>100)fail('此本机实验入口一次只支持不超过 100 条消息。',413);
      if((await gate()).revision!==before.revision)return null;
      return {...config,grantRevision:before.revision,sources:entries.map(source)};
    },
    async verify(pins){
      if(!await canRead())return null;
      const found=new Map();
      for(const id of new Set(pins.map(p=>p.source))){
        let msg;
        try{msg=await scopedRow(db,owner,'msg',id);}catch{continue;}
        if(msg.spaceId===space.id&&msg.baseId===base.id)found.set(id,source(msg));
      }
      return await canRead()?found:null;
    }
  });
  return {job,settings,canRead};
}
async function scopedKnowledgeAPI(db,owner,p,localIndex=null){
  const action=p.action;
  if(action==='list')return {role:'owner',spaces:await scopedList(db,owner,'space')};
  if(action==='create-space'){
    if(p.confirm!==true)fail('请确认创建私有空间。');
    if((await scopedList(db,owner,'space',null,null,null,40)).length>=40)fail('最多可创建 40 个私有空间。',409);
    return {space:await scopedInsert(db,owner,'space',{id:crypto.randomUUID(),name:scopedField(p.name,60),description:scopedField(p.description??'',360,true),capture:false,recall:false})};
  }
  const space=await scopedRow(db,owner,'space',p.spaceId);
  if(action==='bases')return {space,bases:await scopedList(db,owner,'base',space.id)};
  if(action==='policy'){
    if(p.confirm!==true||!scopedConfigRev(p.revision)||typeof p.capture!=='boolean'||typeof p.recall!=='boolean')fail('请核对空间记忆开关并确认保存。');
    if(p.revision!==space.revision)fail('空间已在另一页面更新，请重新加载。',409);
    return {space:await scopedInsert(db,owner,'space',{id:space.id,name:space.name,description:space.description,capture:p.capture,recall:p.recall},space.revision)};
  }
  if(action==='create-base'){
    if(p.confirm!==true)fail('请确认创建知识库。');
    if((await scopedList(db,owner,'base',space.id)).length>=40)fail('每个空间最多 40 个知识库。',409);
    return {base:await scopedInsert(db,owner,'base',{id:crypto.randomUUID(),spaceId:space.id,name:scopedField(p.name,60),description:scopedField(p.description??'',360,true)})};
  }
  const base=await requireScopedKnowledgeBase(db,owner,space.id,p.baseId);
  if(action==='index-status'||action==='index-rebuild'||action==='index-model'){
    if(!localIndex)return {phase:'unavailable'};
    const {job,settings,canRead}=await scopedLocalIndex(db,owner,space,base,localIndex);
    if(!await canRead())return {phase:'paused'};
    const {revision}=await settings();
    if(action==='index-status')return job.status(revision);
    if(action==='index-model'){
      if(p.confirm!==true||typeof p.model!=='string'||!await job.choose(p.model))fail('未选择受支持的本机向量模型。',409);
      return job.status(revision);
    }
    const desiredModel=job.status(revision).desiredModel;
    if((p.model!==undefined&&p.model!==desiredModel)||
      (desiredModel!=='bge-small-zh-v1.5'&&p.model!==desiredModel))fail('向量模型已变更，请重新确认。',409);
    if(p.confirm!==true||p.revision!==revision)fail('请核对并确认用当前配置重建此库索引。',409);
    return job.rebuild(revision);
  }
  if(['curation-preview','curation-save','curation-list'].includes(action))return scopedExtraction(db,owner,space,base,p);
  if(action==='capture-message'){
    if(!space.capture)fail('此空间未启用消息入库。',403);
    if(p.confirm!==true)fail('请确认将这条消息保存到所选知识库。');
    return {message:await scopedInsert(db,owner,'msg',{id:crypto.randomUUID(),spaceId:space.id,baseId:base.id,text:scopedText(p.text,4000)?p.text:scopedField(p.text,4000)},0,space)};
  }
  if(action==='create-faq'){
    if(p.confirm!==true)fail('请确认保存问答。');
    const source=p.source??null;
    if(source){
      if(!space.recall)fail('此空间未启用原文检索，暂不能引用原文。',403);
      const message=await scopedRow(db,owner,'msg',source);
      if(message.spaceId!==space.id||message.baseId!==base.id)scopedOwnerError();
    }
    return {faq:await scopedInsert(db,owner,'faq',{id:crypto.randomUUID(),spaceId:space.id,baseId:base.id,
      question:scopedField(p.question,160),answer:scopedField(p.answer,1600),source},0,source?space:null,source)};
  }
  if(action==='ask'){
    const question=scopedField(p.question,160);
    const compare=text=>text.normalize('NFKC').trim().toLowerCase().replace(/[？?。！!]+$/u,'').trim();
    const normalized=compare(question);
    if(!normalized)fail('请填写知识库问题。');
    // Exact curated question matching; no probabilistic answers or ambient context.
    const faqs=await scopedList(db,owner,'faq',space.id,base.id,null,-1);
    const exact=faqs.filter(item=>compare(item.question)===normalized);
    if(exact.length>1)return {kind:'ambiguous',options:exact.map(({id,question})=>({id,question}))};
    const latest=await scopedRow(db,owner,'space',space.id);
    if(exact.length){
      const [faq]=exact;
      return {kind:'faq',faq:{...faq,source:latest.recall?faq.source:null}};
    }
    let indexFallback=false;
    if(localIndex&&latest.recall&&p.keyword==null){
      const {job,settings,canRead}=await scopedLocalIndex(db,owner,space,base,localIndex);
      const result=await job.search(question);
      const state=job.status((await settings()).revision);
      if(result.evidence.length&&await canRead())return {kind:'hybrid',evidence:result.evidence,index:state,
        ...(result.state==='lexical-only'?{indexFallback:true}:{})};
      indexFallback=result.state==='not-ready'||result.state==='lexical-only';
    }
    const keyword=p.keyword==null?normalized:scopedField(p.keyword,100);
    if(!latest.recall||keyword.length>100)return {kind:'no-answer'};
    const evidence=await scopedList(db,owner,'msg',space.id,base.id,keyword,8);
    if(!(await scopedRow(db,owner,'space',space.id)).recall||!evidence.length)return {kind:'no-answer',...(indexFallback?{indexFallback}: {})};
    return {kind:'evidence',evidence,...(indexFallback?{indexFallback}: {})};
  }
  if(action==='browse'||action==='search'){
    const query=action==='search'?scopedField(p.query,100):null;
    const faqs=await scopedList(db,owner,'faq',space.id,base.id,query);
    const messages=space.recall?await scopedList(db,owner,'msg',space.id,base.id,query):[];
    // Recheck after asynchronous reads so revoking recall in another window does not leak an in-flight query.
    const current=await scopedRow(db,owner,'space',space.id);
    return {faqs:faqs.map(f=>current.recall?f:{...f,source:null}),messages:current.recall?messages:[],
      recall:current.recall,limit:40};
  }
  if(action==='source'){
    if(!space.recall)fail('此空间原文检索已关闭。',403);
    const message=await scopedRow(db,owner,'msg',p.id);
    if(message.spaceId!==space.id||message.baseId!==base.id)scopedOwnerError();
    if(!(await scopedRow(db,owner,'space',space.id)).recall)fail('此空间原文检索已关闭。',403);
    return {message};
  }
  if(action==='remove-faq'||action==='remove-message'){
    if(p.confirm!==true)fail('请确认永久移除该项。');
    const type=action==='remove-faq'?'faq':'msg';
    const item=await scopedRow(db,owner,type,p.id);
    if(item.spaceId!==space.id||item.baseId!==base.id)scopedOwnerError();
    const key=scopedKey(type,item.id);
    const result=await db.prepare(`DELETE FROM note_versions WHERE owner=? AND source_key=?
      AND NOT EXISTS (SELECT 1 FROM note_versions WHERE owner=? AND source_key GLOB '~scope-faq-*' AND json_valid(body)
        AND json_extract(body,'$.source')=?) RETURNING source_key`).bind(owner,key,owner,type==='msg'?item.id:'__not_a_source__').first();
    if(!result)fail('原文仍有 FAQ 引用。请先移除引用的 FAQ。',409);
    return {removed:true};
  }
  fail('找不到这项知识空间操作。',404);
}
