const CHAT_SKILLS={
  'check-evidence':{label:'证据核对',description:'查找本机原文，给出可核对的出处。'},
  'project-brief':{label:'项目简报',description:'从当前项目的资料整理进度、决定、风险和下一步。'}
};
const CHAT_PRIVATE_LOOKUP=/内网|公司内部|我司|我们(?:公司|项目|团队|客户)|我(?:上传|导入|发给你|保存过)|我(?:的|之前|上次)(?:资料|文件|聊天|项目|客户|凭证|口令|密码|过敏|病历|手机号)|工号|身份证|私有(?:仓库|项目|资料)|内部(?:系统|资料|项目|接口)|\b\S+@\S+\.\S+|(?:\+?86[ -]?)?1[3-9]\d{9}|(?:10\.|127\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)\d+|(?:^|\s)(?:file:\/\/|~\/|\/Users\/|[A-Z]:\\)/iu;
const CHAT_OFFLINE_WORDING=/(?:不(?:要|用|必|想)(?:再)?(?:联网|上网|查外部)|(?:别|禁止)(?:联网|上网)|(?:只|仅)(?:查|用|看)(?:我的|本机|已有|本地|站内))/u;
const CHAT_FRESH_LOOKUP=/最新|刚发布|今天|今日|实时|现行|官网|官方.{0,6}(?:版本|发布|说明)|核实|核对公开/u;
const CHAT_PUBLIC_TIMEOUT=30_000;
const publicLabel=(env,kind)=>kind==='repo'?'DeepWiki MCP':repSearchProvider(env);

function parseChatToolIntent(value){
  const text=value.trim();
  if(CHAT_OFFLINE_WORDING.test(text))return null;
  const skill=/^\/skill(?:\s+([a-z0-9-]{1,64}))?(?:\s+([^\r\n]+))?$/iu.exec(text);
  if(skill)return {skill:skill[1]?.toLowerCase()??'list',topic:skill[2]?.trim()??''};
  const brief=/^(?:给我|帮我)?(?:整理|梳理|生成|做一个|出一份)\s*(.+?)(?:的)?(?:项目简报|项目进展|项目概况)[。！!?？]?$/u.exec(text);
  if(brief)return {skill:'project-brief',topic:brief[1].trim()};
  const evidence=/^(?:帮我|请)?(?:用证据核对|核对原文|用原文核对|证据核对)\s*[:：]?\s*(.+)$/u.exec(text);
  if(evidence)return {skill:'check-evidence',topic:evidence[1].trim()};
  const repo=/^(?:\/mcp\s+|(?:请|帮我)?用\s*MCP\s*(?:查看|查一下|查|读)(?:公开(?:仓库|项目))?\s*|(?:查看|查|读)\s*公开仓库\s*)(?:https:\/\/github\.com\/)?([a-z0-9_.-]+\/[a-z0-9_.-]+)(?:\s*[的：:]?\s*(?:(?:最新|线上)?(?:文档|目录|概览|文档目录|仓库文档)))?[。!?？]?$/iu.exec(text);
  if(repo&&PUBLIC_REPO.test(repo[1]))return {kind:'repo',topic:repo[1],verify:/最新|线上/u.test(text)};
  const search=/^(?:\/web\s+|\/联网\s+|(?:(?:请|帮我|请帮我|麻烦|顺便|再)\s*)?(?:联网|上网|网上|在网上)\s*(?:搜索|查一下|找一下|查找|核对|核实|查|搜|找)\s*[:：]?\s*)(.+)$/u.exec(text);
  if(search)return {kind:'web',topic:search[1].trim(),verify:CHAT_FRESH_LOOKUP.test(text)};
  return null;
}

function prepareChatTopic(intent,message){
  if(!intent)return message;
  if(intent.skill==='project-brief'&&intent.topic){
    const label=intent.topic.replace(/[?？。！!]+$/u,'').trim();
    if(label.length<=43)return label+(/项目$/u.test(label)?'':'项目')+'进度怎么样？';
    return intent.topic;
  }
  if(intent.skill==='check-evidence'&&intent.topic)return intent.topic.replace(/[?？。]+$/u,'')+'？';
  return intent.topic;
}

function isSafeChatQuery(query,kind){
  return kind==='repo'?PUBLIC_REPO.test(query):
    repLabel(query,180)&&query.length>=2&&!CHAT_PRIVATE_LOOKUP.test(query)&&!CHAT_OFFLINE_WORDING.test(query)&&!personalSensitive(query);
}

async function getChatSkill(env,owner,intent){
  if(!intent?.skill)return null;
  const name=intent.skill;
  const registry=await readRepIntegrations(env.DB,owner,env);
  if(name==='list')return {name,label:'聊天可用的 Skill',status:'list',items:[
    ...Object.entries(CHAT_SKILLS).map(([name,skill])=>({name,label:skill.label,description:skill.description})),
    ...registry.settings.skills.filter(s=>s.active&&!Object.hasOwn(CHAT_SKILLS,s.name))
      .map(s=>({name:s.name,label:s.name,description:s.description}))
  ]};
  if(Object.hasOwn(CHAT_SKILLS,name)){
    const selected=CHAT_SKILLS[name];
    return {name,...selected,status:intent.topic?'applied':'needs-topic'};
  }
  const local=registry.settings.skills.find(s=>s.name===name&&s.active);
  if(!local)return {name,label:name,status:'missing'};
  return {name,label:name,description:local.description,steps:local.steps,revision:registry.revision,
    status:intent.topic?'checklist':'needs-topic'};
}

function replyForSkill(skill){
  if(!skill)return null;
  if(skill.status==='list')return '选择一个 Skill，或在聊天里直接说你想做什么。';
  if(skill.status==='missing')return '没有找到这个已启用的 Skill。发送 /skill 可以查看现有 Skill。';
  if(skill.status==='needs-topic')return skill.name==='project-brief'?'想整理哪个项目？可以说「整理北辰项目进展」。':
    '告诉我这次要处理的主题，我会先查本机资料。';
  return null;
}

async function prepareChatLookup(env,owner,message,intent,result,automatic,indexPending,skipExecution){
  if(env.TWIN_PUBLIC_TOOLS!==true||CHAT_OFFLINE_WORDING.test(message)||intent?.skill)return null;
  const request=typeof intent?.kind==='string';
  const kind=request?intent.kind:'web';
  const provider=publicLabel(env,kind);
  const project=automatic?.project;
  const localEvidence=!!(result.evidence.length||result.memories.length);
  if(!request&&(localEvidence||automatic?.receipt||result.scopeReply||project||indexPending||
    !/(?:[?？]|资料|文档|论文|官网|最新|是什么|如何|有哪些|怎么查)/u.test(message)||
    /^(?:帮我|请)?(?:写|起草|翻译|编|生成|润色|改写|列个)/u.test(message)))return null;
  const config=await readRepIntegrations(env.DB,owner,env);
  if(!provider||!config.settings.web)return request?{kind,provider,status:'disabled'}:null;
  const query=request?intent.topic:message.trim();
  if(!isSafeChatQuery(query,kind)||project&&kind==='web'){
    return request?{kind,provider,status:'blocked'}:null;
  }
  // A named public source and an explicit freshness requirement can resolve a local evidence gap.
  const currentPublic=!request&&/(?:官网|官方|公开)/u.test(query)&&/(?:最新|现行|实时|今天|当前)/u.test(query)&&
    !/我|咱|我们|这里|前面|附件|这份资料|内部/u.test(query);
  const direct=(request||currentPublic)&&!skipExecution&&(!result.scopeReply||localEvidence)&&
    (!localEvidence||intent?.verify)&&(!indexPending||intent?.verify);
  return {kind,provider,query,status:'offer',direct};
}

function chatTurnToolData(row){
  if(!row)return {};
  const skill=row.skill?JSON.parse(row.skill):null;
  const lookup=row.lookup?JSON.parse(row.lookup):null;
  if(lookup)delete lookup.nonce;
  if(lookup?.status==='running'&&Date.now()-Date.parse(row.changed_at)>CHAT_PUBLIC_TIMEOUT)
    lookup.status='failed';
  return {...(skill?{chatSkill:skill}:{}),...(lookup?{externalLookup:lookup}:{})};
}

async function readChatToolTurns(db,owner,turns){
  if(!turns.length)return new Map();
  const {results}=await db.prepare(`SELECT turn,skill,lookup,changed_at FROM personal_chat_tools
    WHERE owner=? AND turn IN (SELECT value FROM json_each(?))`).bind(owner,JSON.stringify(turns)).all();
  return new Map(results.map(row=>[row.turn,chatTurnToolData(row)]));
}

async function recordChatTools(env,owner,turn,skill,lookup,policyRevision){
  const view=lookup?{...lookup}:null;
  if(view)delete view.direct;
  const receipt=skill?{...skill}:null;
  if(receipt)delete receipt.revision;
  await env.DB.prepare(`INSERT INTO personal_chat_tools(owner,turn,skill,lookup,changed_at)
    SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=? AND rev=2 AND source_key GLOB '~dialogue-*')
    ON CONFLICT(owner,turn) DO NOTHING`).bind(owner,turn,receipt?JSON.stringify(receipt):null,
      view?JSON.stringify(view):null,new Date().toISOString(),owner,turn).run();
  if(lookup?.direct){
    try{await runChatLookup(env,owner,turn,view,policyRevision);}catch{}
  }
  return (await readChatToolTurns(env.DB,owner,[turn])).get(turn)??{};
}

async function runChatLookup(env,owner,turn,request,expectedPolicy=null){
  const db=env.DB;
  const policy=await governance(db,owner),config=await readRepIntegrations(db,owner,env);
  const provider=publicLabel(env,request.kind);
  if(!policy.enabled||expectedPolicy!==null&&policy.revision!==expectedPolicy||
    !config.settings.web||env.TWIN_PUBLIC_TOOLS!==true||!provider||request.provider!==provider)
    fail('联网权限或服务已变化。请核对设置后重试。',409);
  if(!isSafeChatQuery(request.query,request.kind))fail('请只输入可以发送给外部服务的公开关键词。',400);
  const row=await db.prepare('SELECT lookup,changed_at FROM personal_chat_tools WHERE owner=? AND turn=?').bind(owner,turn).first();
  const prior=row?.lookup&&JSON.parse(row.lookup);
  if(!prior||prior.kind!==request.kind||prior.provider!==request.provider)fail('这个对话没有可执行的联网查询。',404);
  if(prior.status==='done'||prior.status==='empty')return prior;
  const abandoned=prior.status==='running'&&Date.now()-Date.parse(row.changed_at)>CHAT_PUBLIC_TIMEOUT;
  if(!['offer','failed','changed'].includes(prior.status)&&!abandoned)fail('该查询正在处理或已停止。',409);
  const running={kind:request.kind,provider,query:request.query,status:'running',nonce:crypto.randomUUID()};
  const encoded=JSON.stringify(running);
  const claim=await db.prepare(`UPDATE personal_chat_tools SET lookup=?,changed_at=?
    WHERE owner=? AND turn=? AND lookup=? AND ${currentSettingRevisionSQL}=? AND ${currentSettingRevisionSQL}=? RETURNING turn`)
    .bind(encoded,new Date().toISOString(),owner,turn,row.lookup,owner,REP_INTEGRATIONS_KEY,config.revision,
      owner,GOVERNANCE_KEY,policy.revision).first();
  if(!claim)fail('查询状态已变化，请刷新。',409);
  async function stillAllowed(){
    const stored=await db.prepare('SELECT lookup FROM personal_chat_tools WHERE owner=? AND turn=?').bind(owner,turn).first();
    const latestPolicy=await governance(db,owner),settings=await readRepIntegrations(db,owner,env);
    return stored?.lookup===encoded&&latestPolicy.enabled&&latestPolicy.revision===policy.revision&&
      settings.settings.web&&settings.revision===config.revision;
  }
  let results=[],status='failed';
  try{
    if(await stillAllowed()){
      results=request.kind==='repo'?await queryPublicRepo(request.query,stillAllowed):(await repWebQuery(env,request.query)).results;
      status=results.length?'done':'empty';
    }
  }catch{}
  if(!await stillAllowed()){results=[];status='changed';}
  const checkedAt=new Date().toISOString(),response={kind:request.kind,provider,query:request.query,status,results,checkedAt};
  const update=await db.prepare(`UPDATE personal_chat_tools SET lookup=?,changed_at=? WHERE owner=? AND turn=? AND lookup=?
    AND (?=0 OR (${currentSettingRevisionSQL}=? AND ${currentSettingRevisionSQL}=?)) RETURNING turn`)
    .bind(JSON.stringify(response),checkedAt,owner,turn,encoded,results.length?1:0,
      owner,REP_INTEGRATIONS_KEY,config.revision,owner,GOVERNANCE_KEY,policy.revision).first();
  if(!update)fail('查询期间权限或对话已变化。',409);
  return response;
}

async function chatExternalAPI(request,env,owner){
  const p=await getInput(request);
  if(Object.keys(p).sort().join(',')!=='confirm,kind,provider,query,turn'||p.confirm!==true||
     !Number.isSafeInteger(p.turn)||p.turn<1||!['web','repo'].includes(p.kind)||typeof p.query!=='string'||
     typeof p.provider!=='string')fail('请选择聊天里已给出的联网查询。');
  return json({externalLookup:await runChatLookup(env,owner,p.turn,p)});
}
