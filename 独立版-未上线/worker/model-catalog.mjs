function deploymentModelCatalog(env){
  let config;try{config=JSON.parse(env.TWIN_MODEL_CATALOG??'[]');}catch{return [];}
  if(!Array.isArray(config)||config.length>48)return [];
  const ids=new Set(),out=[];
  for(const item of config){
    if(!item||Object.keys(item).some(k=>!['id','provider','type','model','secretBinding'].includes(k)))continue;
    const {id,provider,type,model,secretBinding}=item;
    if(typeof id!=='string'||!/^[a-z][a-z0-9-]{0,39}$/u.test(id)||ids.has(id)||!MODEL_CATALOG_TYPES.includes(type)||
       typeof model!=='string'||!/^[a-z0-9][a-z0-9._:/-]{0,127}$/iu.test(model)||
       !['hosted','ollama'].includes(provider))continue;
    if(provider==='hosted'&&(typeof secretBinding!=='string'||!/^TWIN_PROVIDER_[A-Z0-9_]{1,48}_KEY$/u.test(secretBinding)))continue;
    if(provider==='ollama'&&(secretBinding!==undefined||!['dialogue','embedding'].includes(type)))continue;
    ids.add(id);
    out.push({id,provider,type,model,status:provider==='hosted'?
      (env.TWIN_OFFLINE!==true&&typeof env[secretBinding]==='string'&&env[secretBinding].trim()?'configured-not-verified':'binding-missing'):
      (env.TWIN_OFFLINE===true&&typeof env.TWIN_OLLAMA_PROBE==='function'?'local-unverified':'local-unavailable')});
  }
  return out;
}
async function readModelSelections(db,owner){
  const row=await db.prepare('SELECT rev,body,title,facts FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
    .bind(owner,MODEL_CATALOG_KEY).first();
  return {revision:row?.rev??0,selected:row?.title===MODEL_CATALOG_TITLE&&row.facts==='[]'?(parseModelSelections(row.body)??{}):{}};
}
function personalCloudConfig(env){
  return env.TWIN_PERSONAL_OPENAI===true?cloudDialogueConfig({...env,TWIN_OFFLINE:false}):{status:'offline-disabled'};
}
async function personalModelEntries(env,refresh=false){
  const models=await env.TWIN_OLLAMA_RUNTIME?.list(refresh)??[];
  const configured=deploymentModelCatalog(env).filter(e=>e.provider==='ollama');
  const entries=[];
  for(const item of models){
    const id=(await hash(item.model)).slice(0,22);
    for(const type of ['dialogue','embedding']){
      const declared=configured.find(e=>e.type===type&&e.model===item.model);
      entries.push({id:declared?.id??type+'-'+id,type,model:item.model,provider:'ollama',
        digest:item.digest,status:'local-unverified'});
    }
  }
  const cloud=personalCloudConfig(env);
  if(cloud.model)entries.push({id:'personal-openai',type:'dialogue',model:cloud.model,provider:'hosted',status:cloud.status});
  return entries;
}
async function selectedPersonalModels(env,owner){
  const state=await readModelSelections(env.DB,owner);
  if(!state.selected.dialogue&&!state.selected.embedding)return state;
  const entries=await personalModelEntries(env);
  return {...state,
    dialogue:entries.find(x=>x.type==='dialogue'&&x.id===state.selected.dialogue),
    embedding:entries.find(x=>x.type==='embedding'&&x.id===state.selected.embedding)};
}
async function modelCatalogApi(request,env,owner){
  if(new URL(request.url).search)return json({error:'未知目录请求。'},404);
  const db=env.DB,personal=env.TWIN_PERSONAL_MODE===true;
  const {revision,selected}=await readModelSelections(db,owner);
  const entries=personal?await personalModelEntries(env,request.method==='GET'):deploymentModelCatalog(env);
  const response=(rev,chosen)=>json({revision:rev,selected:chosen,entries,...(personal?{personal:true}:{})});
  if(request.method==='GET')return response(revision,selected);
  if(request.method!=='POST')return json({error:'未知目录请求。'},404);
  const p=await getInput(request);
  if(p.confirm!==true)fail('需要明确确认。');
  if(p.action==='probe'){
    if(Object.keys(p).length!==3)fail('探测仅接受目录编号。');
    const entry=entries.find(x=>x.id===p.id);
    if(!entry)fail('模型不存在。',404);
    if(personal&&entry.provider==='hosted'){
      if(!(await governance(db,owner)).enabled||!(await readModelControl(db,owner)).allowCloud)fail('请先允许云端模型测试。',403);
      const success=await modelReply(env,entry.model,'仅回复 OK，用于连接测试。',[]).then(()=>true).catch(()=>false);
      return json({status:success?'synthetic-probe-passed':'synthetic-probe-failed'});
    }
    if(entry.status!=='local-unverified')return json({status:'probe-not-available'});
    if(!(await governance(db,owner)).enabled)fail('管事人已暂停调用。',403);
    const success=await (personal?env.TWIN_OLLAMA_RUNTIME.probe(entry.type,entry.model,entry.digest):
      env.TWIN_OLLAMA_PROBE(entry.type,entry.model)).catch(()=>false);
    return json({status:success?'synthetic-probe-passed':'synthetic-probe-failed'});
  }
  if(p.action!=='select'||Object.keys(p).length!==4||!validModelSelections(p.selected)||
     !Object.entries(p.selected).every(([type,id])=>entries.some(x=>x.id===id&&x.type===type)))fail('无效的模型分类或编号。');
  if(revision!==p.expectedRevision)fail('目录已更新，请刷新。',409);
  if(personal){
    const changed=entries.filter(e=>e.provider==='ollama'&&p.selected[e.type]===e.id&&selected[e.type]!==e.id);
    if(changed.length&&!(await governance(db,owner)).enabled)fail('请先恢复分身调用再测试本机模型。',403);
    for(const entry of changed){
      const available=await env.TWIN_OLLAMA_RUNTIME.probe(entry.type,entry.model,entry.digest).catch(()=>false);
      if(!available)fail('模型未通过'+(entry.type==='embedding'?'向量':'对话')+'测试。请确认用途和本机服务状态。',422);
    }
  }
  const body=JSON.stringify({version:1,selected:p.selected});
  const digest=await hash(JSON.stringify([MODEL_CATALOG_TITLE,body,[]]));
  const saved=await db.prepare("INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev) SELECT ?,?,?,?,'[]',?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=? ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING rev")
    .bind(owner,MODEL_CATALOG_KEY,MODEL_CATALOG_TITLE,body,digest,new Date().toISOString(),revision+1,owner,MODEL_CATALOG_KEY,revision).first();
  if(!saved)fail('目录已更新，请刷新。',409);
  if(personal)env.TWIN_WAKE_PERSONAL_VECTOR?.();
  return response(saved.rev,p.selected);
}
