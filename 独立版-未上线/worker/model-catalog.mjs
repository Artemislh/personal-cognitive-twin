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
async function modelCatalogApi(request,env,owner){
  if(new URL(request.url).search)return json({error:'未知目录请求。'},404);
  const db=env.DB, entries=deploymentModelCatalog(env);
  const row=await db.prepare('SELECT rev,body,title,facts FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
    .bind(owner,MODEL_CATALOG_KEY).first();
  const revision=row?.rev??0,selected=row?.title===MODEL_CATALOG_TITLE&&row.facts==='[]'?(parseModelSelections(row.body)??{}):{};
  if(request.method==='GET')return json({revision,selected,entries});
  if(request.method!=='POST')return json({error:'未知目录请求。'},404);
  const p=await getInput(request);
  if(p.confirm!==true)fail('需要明确确认。');
  if(p.action==='probe'){
    if(Object.keys(p).length!==3)fail('探测仅接受目录编号。');
    const entry=entries.find(x=>x.id===p.id);
    if(!entry)fail('模型不存在。',404);
    if(entry.status!=='local-unverified')return json({status:'probe-not-available'});
    if(!(await governance(db,owner)).enabled)fail('管事人已暂停调用。',403);
    const success=await env.TWIN_OLLAMA_PROBE(entry.type,entry.model).catch(()=>false);
    return json({status:success?'synthetic-probe-passed':'synthetic-probe-failed'});
  }
  if(p.action!=='select'||Object.keys(p).length!==4||!validModelSelections(p.selected)||
     !Object.entries(p.selected).every(([type,id])=>entries.some(x=>x.id===id&&x.type===type)))fail('无效的模型分类或编号。');
  if(revision!==p.expectedRevision)fail('目录已更新，请刷新。',409);
  const body=JSON.stringify({version:1,selected:p.selected});
  const digest=await hash(JSON.stringify([MODEL_CATALOG_TITLE,body,[]]));
  const saved=await db.prepare("INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev) SELECT ?,?,?,?,'[]',?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=? ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING rev")
    .bind(owner,MODEL_CATALOG_KEY,MODEL_CATALOG_TITLE,body,digest,new Date().toISOString(),revision+1,owner,MODEL_CATALOG_KEY,revision).first();
  if(!saved)fail('目录已更新，请刷新。',409);
  return json({revision:saved.rev,selected:p.selected,entries});
}
