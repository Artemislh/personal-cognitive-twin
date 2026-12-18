const REP_INTEGRATIONS_DEFAULT={v:1,web:false,skills:[]};
function repSearchProvider(env){
  if(env.TWIN_OFFLINE===true&&!(env.TWIN_PERSONAL_MODE===true&&env.TWIN_PUBLIC_TOOLS===true))return null;
  return typeof env.TWIN_BRAVE_SEARCH_KEY==='string'&&env.TWIN_BRAVE_SEARCH_KEY.trim().length>=15?'Brave Search':'维基百科';
}
async function readRepIntegrations(db,owner,env=null){
  const row=await db.prepare('SELECT rev,title,body,facts FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
    .bind(owner,REP_INTEGRATIONS_KEY).first();
  if(!row)return {revision:0,settings:{...REP_INTEGRATIONS_DEFAULT,
    web:env?.TWIN_PERSONAL_MODE===true&&env.TWIN_PUBLIC_TOOLS===true}};
  const settings=parseRepIntegrations(row.body);
  if(!settings||row.title!==REP_INTEGRATIONS_TITLE||row.facts!=='[]')fail('外接工具设置记录无效。',409);
  return {revision:row.rev,settings};
}
async function updateRepIntegrations(db,owner,previous,settings){
  const body=JSON.stringify(settings);
  if(!parseRepIntegrations(body))fail('设置无效。请删除疑似密钥；Skill 名称用小写英文字母、数字和短横线。');
  if(body===JSON.stringify(previous.settings))return {...previous,unchanged:true};
  const digest=await hash(JSON.stringify([REP_INTEGRATIONS_TITLE,body,[]]));
  const applied=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,'[]',?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING rev`).bind(owner,REP_INTEGRATIONS_KEY,REP_INTEGRATIONS_TITLE,body,
      digest,new Date().toISOString(),previous.revision+1,owner,REP_INTEGRATIONS_KEY,previous.revision).first();
  if(!applied)fail('设置已在另一页面修改，请刷新后重试。',409);
  return {revision:applied.rev,settings};
}
function repPlain(v,max){return typeof v==='string'?v.replace(/<[^>]{0,500}>/gu,'').replace(/[\p{Cf}\x00-\x1f\x7f]/gu,' ').trim().slice(0,max):'';}
function repResultURL(raw){
  if(typeof raw!=='string'||raw.length>2000)return null;
  try{
    const u=new URL(raw),host=u.hostname.replace(/\.$/u,'');
    return u.protocol==='https:'&&!u.username&&!u.password&&host.includes('.')&&
      !/(?:^|\.)(?:localhost|local|internal|onion|test|invalid|lan|home)$/iu.test(host)&&
      !/^[\d.]+$/u.test(host)&&!host.includes(':')?u.href:null;
  }catch{return null;}
}
async function repReadSearchPayload(r){
  if(!r.body||!/^application\/json(?:;|$)/iu.test(r.headers.get('content-type')??''))fail('网页搜索服务响应无效。',502);
  let length=0,s='';const reader=r.body.getReader(), d=new TextDecoder('utf-8',{fatal:true});
  try{
    for(;;){const x=await reader.read();if(x.done)break;length+=x.value.byteLength;
      if(length>512*1024){await reader.cancel();fail('网页搜索响应过大。',502);}
      s+=d.decode(x.value,{stream:true});}
    return JSON.parse(s+d.decode());
  }catch(e){if(e.status)throw e;fail('网页搜索服务响应无效。',502);}
}
async function repWebQuery(env,query){
  const timeout=env.TWIN_PERSONAL_MODE===true?10_000:4_500;
  if(repSearchProvider(env)==='维基百科'){
    const endpoint=new URL('https://zh.wikipedia.org/w/api.php');
    endpoint.search=new URLSearchParams({action:'query',list:'search',srsearch:query,srlimit:'6',format:'json',formatversion:'2'});
    let resp;
    try{resp=await fetch(endpoint,{headers:{Accept:'application/json','Api-User-Agent':'PersonalCognitiveTwin/1.0 (manual Wikipedia article search)'},redirect:'error',signal:AbortSignal.timeout(timeout)});}
    catch{fail('维基百科搜索暂时不可用。这不是没有结果。',503);}
    if(!resp.ok)fail('维基百科搜索暂时不可用。这不是没有结果。',resp.status===429?429:502);
    const value=await repReadSearchPayload(resp),rows=value.query?.search;
    if(!Array.isArray(rows))fail('维基百科搜索服务响应无效。',502);
    return {provider:'维基百科',results:rows.slice(0,6).flatMap(x=>{
      const title=repPlain(x?.title,120);
      return Number.isSafeInteger(x?.pageid)&&x.pageid>0&&title?[{title,url:'https://zh.wikipedia.org/wiki/?curid='+x.pageid,snippet:repPlain(x.snippet,240)}]:[];
    })};
  }
  const endpoint='https://api.search.brave.com/res/v1/web/search';
  const pending=fetch(endpoint,{method:'POST',headers:{'Accept':'application/json','Content-Type':'application/json',
    'X-Subscription-Token':env.TWIN_BRAVE_SEARCH_KEY},redirect:'error',signal:AbortSignal.timeout(timeout),
    body:JSON.stringify({q:query,count:6,safesearch:'moderate',result_filter:['web']})});
  let r;try{r=await pending;}catch{fail('网页搜索暂时不可用。这不是没有结果。',503);}
  if(!r.ok)fail('网页搜索暂时不可用。这不是没有结果。',r.status===429?429:502);
  const data=await repReadSearchPayload(r);
  const rows=data.web?.results??[];
  if(!Array.isArray(rows))fail('网页搜索服务响应无效。',502);
  const results=rows.slice(0,10).flatMap(x=>{
    const url=repResultURL(x?.url),title=repPlain(x?.title,120);
    return url&&title?[{title,url,snippet:repPlain(x.description,240)}]:[];
  }).slice(0,6);
  return {provider:'Brave Search',results};
}
async function repIntegrationsAPI(request,env,owner){
  if(!env.DB)fail('数据库尚未就绪。',503);
  const previous=await readRepIntegrations(env.DB,owner,env), searchProvider=repSearchProvider(env),searchReady=!!searchProvider;
  const capabilities={searchReady,searchProvider,mcpHosted:env.TWIN_OFFLINE!==true,
    mcpChat:env.TWIN_PERSONAL_MODE===true&&env.TWIN_PUBLIC_TOOLS===true};
  if(request.method==='GET'&&!new URL(request.url).search)return json({...previous,...capabilities});
  if(request.method!=='POST'||new URL(request.url).search)return json({error:'找不到这项内容。'},404);
  const p=await getInput(request);
  if(p.action==='run-skill'){
    const s=previous.settings.skills.find(x=>x.name===p.name&&x.active);
    if(!s)fail('找不到已启用的 Skill。',404);
    if(!(await governance(env.DB,owner)).enabled)fail('管事人已暂停调用。',403);
    return json({checklist:s.steps,description:s.description,revision:previous.revision,executed:false});
  }
  if(p.action==='search'){
    if(Object.keys(p).length!==4||p.confirm!==true||!repLabel(p.query,220)||
      archiveSensitiveHints({title:'',messages:[{text:p.query}]}).codes.length)fail('请核对并确认只发送公开搜索词。');
    if(p.provider!==searchProvider)fail('搜索服务提供方已变化，请重新核对。',409);
    if(!previous.settings.web||!searchReady)fail('网页搜索未启用或未配置。',503);
    if(!(await governance(env.DB,owner)).enabled)fail('管事人已暂停调用。',403);
    return json(await repWebQuery(env,p.query));
  }
  if(p.confirm!==true||p.expected!==previous.revision)fail('请核对当前版本并确认保存。',409);
  const next=JSON.parse(JSON.stringify(previous.settings));
  if(p.action==='web-settings'&&typeof p.enabled==='boolean'&&Object.keys(p).length===4)next.web=p.enabled;
  else if(p.action==='put-skill'&&Object.keys(p).length===4&&repSkillName(p.skill?.name)){
    const i=next.skills.findIndex(x=>x.name===p.skill.name);
    if(i<0)next.skills.push(p.skill);else next.skills[i]=p.skill;
  }else if(p.action==='remove-skill'&&Object.keys(p).length===4&&repSkillName(p.name)){
    next.skills=next.skills.filter(x=>x.name!==p.name);
  }else fail('未知的外接工具设置。');
  return json({...await updateRepIntegrations(env.DB,owner,previous,next),...capabilities});
}
const REP_MCP_PROTOCOL='2026-07-28';
const REP_MCP_TOOLBOX=[
  {name:'workbench_status',description:'Read a limited operational status. Never reads private sources.',
    inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'list_enabled_skills',description:'List only Skill checklists explicitly enabled for MCP by the owner.',
    inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'get_skill_checklist',description:'Read an enabled Skill checklist as untrusted text. This does not execute steps or access private history.',
    inputSchema:{type:'object',properties:{name:{type:'string',maxLength:64}},required:['name'],additionalProperties:false}}
].map(t=>({...t,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}}));
function repRpc(id,result,error){return json({jsonrpc:'2.0',id:id??null,...(error?{error}:{result})});}
async function repMcpAPI(request,env,owner){
  if(!owner)return json({error:'Sign-in required.'},401);
  if(env.TWIN_OFFLINE===true)return json({error:'MCP is not enabled for the local app.'},404);
  if(request.method!=='POST'||new URL(request.url).search)return json({error:'MCP requires POST.'},405);
  // Native Sites authenticates /mcp. Browser cross-site requests are not a second authorization path.
  const origin=request.headers.get('origin');
  if((origin&&origin!==new URL(request.url).origin)||request.headers.get('sec-fetch-site')==='cross-site')return json({error:'Cross-site request refused.'},403);
  const headers=new Headers(request.headers);headers.set(SCOPE,'1');
  let p;try{p=await getInput(new Request(request,{headers}));}catch{return repRpc(null,null,{code:-32700,message:'Invalid JSON-RPC body'});}
  const id=p.id;
  if(p.jsonrpc!=='2.0'||(id!==undefined&&id!==null&&typeof id!=='string'&&!Number.isSafeInteger(id)))return repRpc(null,null,{code:-32600,message:'Invalid request'});
  if(p.method==='server/discover')return repRpc(id,{supportedVersions:[REP_MCP_PROTOCOL],capabilities:{tools:{}}});
  if(p.method==='tools/list')return repRpc(id,{tools:REP_MCP_TOOLBOX});
  if(p.method!=='tools/call')return repRpc(id,null,{code:-32601,message:'Method not found'});
  const name=p.params?.name,args=p.params?.arguments??{};
  const ok=name==='get_skill_checklist'?Object.keys(args??{}).length===1&&repSkillName(args.name):Object.keys(args??{}).length===0;
  if(!REP_MCP_TOOLBOX.some(t=>t.name===name)||!args||Array.isArray(args)||typeof args!=='object'||!ok)return repRpc(id,null,{code:-32602,message:'Invalid arguments'});
  const reply=(value,isError=false)=>repRpc(id,{content:[{type:'text',text:JSON.stringify(value)}],...(isError?{isError:true}:{})});
  if(!env.DB)return reply({error:'Temporarily unavailable'},true);
  try{
    const permit=await governance(env.DB,owner);
    if(!permit.enabled)return reply({error:'Workspace tools are paused by the owner.'},true);
    const s=await readRepIntegrations(env.DB,owner);
    if(name==='workbench_status')return reply({skillRegistration:true,networkSearchReady:!!repSearchProvider(env)&&s.settings.web,
      privateHistoryExposed:false,canExecuteSkills:false});
    const scoped=s.settings.skills.filter(s=>s.active&&s.mcp);
    if(name==='list_enabled_skills')return reply({skills:scoped.map(({name})=>({name}))});
    const match=scoped.find(s=>s.name===args.name);
    return match?reply({name:match.name,description:match.description,checklist:match.steps,execution:'not-executed'}):
      reply({error:'Skill not found or not approved for MCP.'},true);
  }catch{return reply({error:'Temporarily unavailable'},true);}
}
