const MAX_BODY=20000, MAX_BYTES=128*1024, SCOPE='x-twin-request';
const HEADERS={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'; form-action 'self'"};
const norm = s => s.trim().normalize('NFKC').toLowerCase();
const lines = s => s.split(/\r\n|\n|\r/u);
const fail = (message,status=400) => { throw Object.assign(new Error(message),{status}); };
const json = (value,status=200) => new Response(JSON.stringify(value),{status,headers:{...HEADERS,'Content-Type':'application/json; charset=utf-8'}});
const hash = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),v=>v.toString(16).padStart(2,'0')).join('');
const HYP = /计划|预计|可能|考虑|建议|不应|不再|不依赖|不写入|不投递|未依赖|未写入|未投递|没有|并非|必须|是否|如果|假设|待定|曾经|原先|原来|从.+改为|[?？]/u;
const END = '[。！？；.!?]?$';
const PATTERNS=[
  [new RegExp('^(?<s>[^，,：:。！？；;]{1,70}?)(?:的)?\\s*(?:最大重试次数|重试上限)\\s*(?:为|是|设为|设置为|调整为|改为|[:：])\\s*(?<o>[0-9]{1,5})\\s*次?'+END,'u'),'最大重试次数'],
  [new RegExp('^(?<s>[^，,：:。！？；;]{1,70}?)(?:的)?\\s*(?:缓存有效期|缓存 TTL)\\s*(?:为|是|设为|设置为|调整为|改为|[:：])\\s*(?<o>[0-9]{1,6}\\s*(?:毫秒|秒|分钟|小时|天))'+END,'u'),'缓存有效期'],
  [new RegExp('^(?<s>[^，,：:。！？；;的]{1,60}?)\\s*(?<r>依赖于|依赖|写入到|写入|投递到|投递至)\\s*(?<o>[^，,：:。！？；;的]{1,70}?)'+END,'u'),null],
];
const CANON={'依赖于':'依赖','依赖':'依赖','写入到':'写入','写入':'写入','投递到':'投递至','投递至':'投递至'};
export function propose(body){
  let fence=false;const found=[];
  for(const [i,evidence] of lines(body).entries()){
    const raw=evidence.trim();
    if(raw.startsWith('```')||raw.startsWith('~~~')){fence=!fence;continue;}
    if(fence||/^[>#`\[]/u.test(raw)||HYP.test(raw)||/→|->/u.test(raw))continue;
    const text=raw.replace(/^[-*] /u,'').trim();
    for(const [exp,relationName] of PATTERNS){
      const m=exp.exec(text)?.groups;if(!m)continue;
      const relation=relationName||CANON[m.r], subject=m.s.trim();
      let object=m.o.trim();
      if(!subject||!object||/[、。！？；;]/u.test(subject+object))break;
      if(relation==='最大重试次数')object=String(Number(object));
      found.push({line_no:i+1,subject,relation,object,evidence});break;
    }
    if(found.length===80)break;
  }
  return found;
}
function field(v,max,validateTrim=true){
  if(typeof v!=='string'||v.length>max||!(validateTrim?v.trim():v).length)fail('资料编号、标题或正文无效，正文最多 20,000 字。');
  return validateTrim?v.trim():v;
}
async function getInput(request){
  if(request.headers.get(SCOPE)!=='1')fail('无效的提交来源。',403);
  const origin=request.headers.get('Origin');
  if(request.headers.get('Sec-Fetch-Site')==='cross-site'||(origin && origin!==new URL(request.url).origin))fail('拒绝跨站提交。',403);
  if(!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type')||''))fail('需要 JSON。',415);
  const reader=request.body?.getReader();
  if(!reader)fail('没有收到数据。');
  const d=new TextDecoder('utf-8',{fatal:true});let total=0, text='';
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>MAX_BYTES){await reader.cancel();fail('资料太长。',413);}text+=d.decode(value,{stream:true});}
    const data=JSON.parse(text+d.decode());
    if(!data||typeof data!=='object'||Array.isArray(data))fail('无效的提交。');
    return data;
  }catch(e){if(e.status)throw e;fail('数据格式无效。');}
}
function explicit(body){
  const results=[];
  for(const [i,line] of lines(body).entries()){
    const a=line.trim().replace(/^[-*] /u,'').split(/\s*(?:→|->)\s*/u);
    if(a.length===1)continue;
    if(a.length!==3||a.some(x=>!x||x.length>100))fail('第 '+(i+1)+' 行：关系格式应为「主体 → 关系 → 对象」。');
    results.push({line_no:i+1,subject:a[0],relation:a[1],object:a[2]});
  }
  return results;
}
async function save(db,owner,p,internal=false,allowWhitespace=false){
  const key=norm(field(p.source,100)),title=field(p.title,120),body=field(p.body,MAX_BODY,false);
  if(!internal&&(key.startsWith('~')||key.startsWith(ARCHIVE_COPY_KEY)||key.startsWith(RECOVERY_PREFIX)||key.startsWith(SUPPLEMENT_KEY)))fail('此编号为系统保留。');
  if(!key||(!allowWhitespace&&!body.trim()))fail('请填写原文与资料编号。');
  let facts=[];
  if(key.startsWith('archive-')&&p.raw_only!==true)fail('聊天档案只能保存原文。');
  if(p.raw_only!==true){
    const selected=p.accepted_lines??[];
    if(!Array.isArray(selected)||selected.length>80||selected.some(i=>!Number.isSafeInteger(i)||i<1))fail('所选证据行无效。');
    const wanted=new Set(selected);
    if(wanted.size&&p.review_digest!==await hash(body))fail('笔记已变更，请重新提取再勾选。');
    const suggested=propose(body).filter(row=>wanted.has(row.line_no));
    if(suggested.length!==wanted.size)fail('所选证据已失效，请重新核对。');
    facts=[...explicit(body),...suggested.map(({evidence,...row})=>row)].sort((a,b)=>a.line_no-b.line_no);
    if(!facts.length)fail('请勾选候选关系，或用「仅存原文」。');
    if(facts.length>80)fail('单个版本最多 80 条关系。');
  }
  const encoded=JSON.stringify(facts), digest=await hash(JSON.stringify([title,body,facts]));
  const date=new Date().toISOString();
  const sql=`INSERT INTO note_versions (owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,?,?,?,COALESCE(latest.rev,0)+1 FROM (SELECT 1)
    LEFT JOIN (SELECT rev,content_hash FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1) latest
    WHERE (latest.content_hash IS NULL OR latest.content_hash<>?)
      AND (?=0 OR NOT EXISTS (SELECT 1 FROM note_versions h WHERE h.owner=? AND h.source_key=? AND h.content_hash=?))
    RETURNING id,rev`;
  const inserted=await db.prepare(sql).bind(owner,key,title,body,encoded,digest,date,owner,key,digest,key.startsWith('archive-')?1:0,owner,key,digest).first();
  if(inserted)return {id:inserted.id,revision:inserted.rev,facts:facts.length,unchanged:false};
  const same=await db.prepare('SELECT id, rev FROM note_versions WHERE owner=? AND source_key=? AND content_hash=? ORDER BY rev DESC LIMIT 1').bind(owner,key,digest).first();
  if(!same)fail('资料刚被修改，请重新打开后再保存。',409);
  return {id:same.id,revision:same.rev,facts:facts.length,unchanged:true};
}
const ARCHIVE_PREFLIGHT='/api/archive/preflight';
const isIndexedPartKey=key=>typeof key==='string'&&/^archive-[0-9a-f]{40}-[1-9][0-9]{0,8}(?![\s\S])/u.test(key);
async function preflightArchive(db,owner,input){
  const items=input.parts,seen=new Set();
  if(Object.keys(input).length!==1||!Array.isArray(items)||!items.length||items.length>12)fail('档案查重参数无效。');
  for(const item of items){
    if(!item||Object.keys(item).length!==2||typeof item.key!=='string'||typeof item.digest!=='string'||
      !isIndexedPartKey(item.key)||
      item.digest.length!==64||!/^[0-9a-f]{64}$/u.test(item.digest)||seen.has(item.key))fail('档案查重参数无效。');
    seen.add(item.key);
  }
  // Match the exact immutable raw-archive digest and take the current revision in
  // the same statement. Intentionally select no titles, text, IDs or row counts.
  const tuples=items.map((_,i)=>'('+i+',?,?)').join(',');
  const read=await db.prepare(`WITH requested(n,k,d) AS (VALUES ${tuples})
    SELECT CASE
      WHEN (SELECT content_hash FROM note_versions v WHERE v.owner=? AND v.source_key=r.k ORDER BY v.rev DESC LIMIT 1)=r.d THEN 'current'
      WHEN EXISTS (SELECT 1 FROM note_versions h WHERE h.owner=? AND h.source_key=r.k AND h.content_hash=r.d) THEN 'historical'
      ELSE 'missing' END AS state FROM requested r ORDER BY r.n`)
    .bind(...items.flatMap(({key,digest})=>[key,digest]),owner,owner).all();
  if(read.results.length!==items.length)fail('未能核对这批档案，请重试。',503);
  return {parts:items.map(({key,digest},i)=>({key,digest,state:read.results[i].state}))};
}
async function graph(db,owner,history,personalMode=false){
  const sources=await db.prepare(`SELECT v.id,v.source_key,v.title,${personalMode?originalRevisionOf('v'):'v.rev'} AS rev,v.created_at,
    (v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)
    ${personalMode?'AND '+activeOriginalNote('v'):''}) AS active
    FROM note_versions v WHERE v.owner=? AND (substr(v.source_key,1,1)<>'~' OR substr(v.source_key,1,10)='~dialogue-') ORDER BY v.id DESC LIMIT 200`).bind(owner).all();
  const f=await db.prepare(`WITH selected AS
    (SELECT v.id,v.title,v.rev,v.facts,
     CASE WHEN substr(v.source_key,1,8)='~memory-' AND json_valid(v.body) THEN json_extract(v.body,'$.state') END AS memory_state,
     v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key) AS active
     FROM note_versions v WHERE v.owner=? AND (substr(v.source_key,1,1)<>'~' OR substr(v.source_key,1,8)='~memory-') AND ( ? OR v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key) )
     ORDER BY v.id DESC LIMIT 200)
    SELECT COALESCE(json_extract(x.value,'$.source'),s.id) AS version_id,s.title,s.rev,s.active,s.memory_state,
      json_extract(x.value,'$.line_no') AS line_no,json_extract(x.value,'$.span.start') AS span_start,
      json_extract(x.value,'$.span.end') AS span_end,json_extract(x.value,'$.subject') AS subject,
      json_extract(x.value,'$.relation') AS relation,json_extract(x.value,'$.object') AS object
    FROM selected s,json_each(s.facts) x ORDER BY s.id DESC, line_no LIMIT 241`).bind(owner,history?1:0).all();
  const extra=await extractedGraphRows(db,owner,history,241);
  return {sources:sources.results,...mergeExtractedFacts(f.results,extra,240)};
}
async function handler(request,env){
  const url=new URL(request.url),path=url.pathname;
  const owner=request.headers.get('oai-authenticated-user-id');
  // The Sites perimeter gates this fixed payload. It intentionally has no DB
  // dependency and cannot select, grant authority over, or mutate an owner.
  if(path==='/internal/dispatch-readiness-v1'){
    if(request.method!=='GET'||url.search)return json({error:'Not found'},404);
    return json({probe:'twin-dispatch-v1',sample:{eligible:2,rejected:1},
      identity:owner?'visitor-present':'no-visitor',readOnly:true});
  }
  if(path==='/internal/curation-dry-run-v1'){
    if(request.method!=='GET'||url.search)return json({error:'Not found'},404);
    return json(await cloudCurationFixture());
  }
  if(!owner)return json({error:'请先使用有权限的 ChatGPT 账号登录。'},401);
  if(env.TWIN_PERSONAL_MODE===true&&path==='/api/version-diff'&&request.method==='GET')return versionDiffAPI(env,owner,url);
  if(env.TWIN_PERSONAL_MODE===true&&env.TWIN_ORIGINAL_FILES){
    if(path==='/api/documents/missing'&&request.method==='GET'&&env.TWIN_FILE_LINKS){
      const offset=Number(url.searchParams.get('offset')??0);
      if(!Number.isSafeInteger(offset)||offset<0)fail('请选择有效位置。');
      return json(env.TWIN_FILE_LINKS.status(url.searchParams.get('linked')==='1',20,offset));
    }
    if(path==='/api/documents/checks'&&request.method==='GET'&&env.TWIN_FILE_CHECKS)
      return json(env.TWIN_ORIGINAL_FILES.checkStatus(owner));
    if(path==='/api/documents/office'&&request.method==='POST'&&!url.search&&env.TWIN_OFFICE)
      return originalOfficePreview(request,env);
    if(path==='/api/documents/ocr'&&request.method==='POST'&&!url.search&&env.TWIN_LOCAL_OCR)
      return originalFileOCR(request,env);
    if(path===FILE_UPLOAD&&request.method==='POST')return originalFileUpload(request,env,owner);
    const file=path.match(/^\/api\/original-file\/([1-9][0-9]{0,13})\/(download|versions|activate|figure)$/u);
    if(file)return originalFileRoute(request,env,owner,url,Number(file[1]),file[2]);
  }
  if(path==='/api/backup/full'&&request.method==='GET'&&env.TWIN_PERSONAL_MODE===true&&env.TWIN_FULL_BACKUP){
    const backup=await env.TWIN_FULL_BACKUP();
    return new Response(backup.body,{headers:{...HEADERS,'Content-Type':'application/octet-stream','Content-Length':String(backup.size),
      'Content-Disposition':'attachment; filename="personal-cognitive-twin-'+new Date().toISOString().slice(0,10)+'.twin-backup"'}});
  }
  if(path==='/mcp')return repMcpAPI(request,env,owner);
  if(path==='/api/rep-integrations')return repIntegrationsAPI(request,env,owner);
  if(path==='/api/agent/external'&&request.method==='POST'&&env.TWIN_PERSONAL_MODE===true&&env.TWIN_PUBLIC_TOOLS===true)
    return chatExternalAPI(request,env,owner);
  if(request.method==='GET'&&['/rep-integrations','/rep-integrations.mjs','/rep-integrations.css'].includes(path)){
    const type=path.endsWith('.mjs')?'text/javascript':path.endsWith('.css')?'text/css':'text/html';
    return new Response(ASSETS[path.slice(1)+(type==='text/html'?'.html':'')],{headers:{...HEADERS,'Content-Type':type+'; charset=utf-8'}});
  }
  if(request.method==='GET'&&Object.hasOwn(materialAssets,path)){
    const [file,type]=materialAssets[path];
    return new Response(ASSETS[file],{headers:{...HEADERS,'Content-Type':type+'; charset=utf-8'}});
  }
  if(request.method==='POST'&&/^\/api\/material-admin\/(?:state|settings|preview|versions|revision|restore)$/u.test(path))
    return json(await materialAdminApi(env,owner,path.split('/').at(-1),await getInput(request)));
  if(path==='/api/scoped-viewer'&&request.method==='POST'){
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await scopedAccessAPI(env.DB,owner,await getInput(request)));
  }
  if(path==='/api/scoped-knowledge'&&request.method==='POST'){
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await scopedKnowledgeAPI(env.DB,owner,await getInput(request),env.TWIN_OFFLINE===true?env.TWIN_LOCAL_SCOPED_HYBRID:null));
  }
  const scopedAsset={'/scoped-viewer':['scoped-viewer.html','text/html'],'/scoped-viewer.mjs':['scoped-viewer.mjs','text/javascript'],'/scoped-knowledge':['scoped-knowledge.html','text/html'],'/scoped-knowledge.css':['scoped-knowledge.css','text/css'],'/scoped-knowledge.mjs':['scoped-knowledge.mjs','text/javascript']}[path];
  if(request.method==='GET'&&scopedAsset)return new Response(ASSETS[scopedAsset[0]],{headers:{...HEADERS,'Content-Type':scopedAsset[1]+'; charset=utf-8'}});
  if(request.method==='GET'&&Object.hasOwn(privateObjectAssets,path)){
    const [file,type]=privateObjectAssets[path];
    return new Response(ASSETS[file],{headers:{...HEADERS,'Content-Type':type+'; charset=utf-8'}});
  }
  if(path.startsWith('/api/private-objects/'))
    return privateObjectAPI(request,env,owner,path.slice('/api/private-objects/'.length));
  if(path==='/api/personal-space')return personalSpaceAPI(request,env,owner);
  if(path==='/api/personal-projects'&&request.method==='GET'&&env.TWIN_PERSONAL_MODE===true){
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await personalProjectsApi(env.DB,owner,url.searchParams.get('project'),url.searchParams.get('history')==='1'));
  }
  if(path==='/api/model-catalog')return modelCatalogApi(request,env,owner);
  if(path==='/api/model-control')return modelControlApi(request,env,owner);
  if(request.method==='GET'&&['/personal-space.mjs','/personal-space-format.mjs','/model-control.mjs','/model-catalog.mjs','/personal-projects.mjs'].includes(path))
    return new Response(ASSETS[path.slice(1)],{headers:{...HEADERS,'Content-Type':'text/javascript; charset=utf-8'}});
  if(request.method==='GET'&&Object.hasOwn(wikiAssets,path)){
    const [file,type]=wikiAssets[path];
    const asset=path==='/wiki'&&env.TWIN_PERSONAL_MODE===true?ASSETS[file].replace('<body>','<body data-personal="true">'):ASSETS[file];
    return new Response(asset,{headers:{...HEADERS,'Content-Type':type+'; charset=utf-8'}});
  }
  if(request.method==='POST'&&path===GRAPH_EXTRACT_API){
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await extractGraph(env.DB,owner,await getInput(request)));
  }
  if(request.method==='POST'&&path===WIKI_API){
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await wikiAction(env.DB,owner,await getInput(request)));
  }
  if(request.method==='GET'){
    if(path==='/ocr/twin-scan-local.mjs')return new Response(ASSETS['twin-scan-local.mjs'],{headers:{...HEADERS,
      'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="twin-scan-local.mjs"'}});
    if(path==='/backup/standalone.tar.gz'&&ASSETS['standalone-package']){
      const bytes=Uint8Array.from(atob(ASSETS['standalone-package']),c=>c.charCodeAt(0));
      return new Response(bytes,{headers:{...HEADERS,'Content-Type':'application/gzip','Content-Disposition':'attachment; filename="personal-cognitive-twin-local.tar.gz"'}});
    }
    if(path==='/backup/twin-backup-reader.html')return new Response(ASSETS['twin-backup-reader.html'],{headers:{...HEADERS,
      'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="twin-backup-reader.html"',
      'Content-Security-Policy':"default-src 'none'; connect-src 'none'; form-action 'none'"}});
    if(path==='/backup/recovery-worker.js')return new Response(ASSETS['backup-recovery-worker.js'],{headers:{...HEADERS,
      'Content-Type':'text/javascript; charset=utf-8','Content-Security-Policy':"default-src 'none'; connect-src 'none'; script-src 'none'; worker-src 'none'",
      'Cross-Origin-Resource-Policy':'same-origin'}});
    if(path==='/backup/check-worker.js')return new Response(ASSETS['backup-check-worker.js'],{headers:{...HEADERS,
      'Content-Type':'text/javascript; charset=utf-8','Content-Security-Policy':"default-src 'none'; connect-src 'none'; script-src 'none'; worker-src 'none'",
      'Cross-Origin-Resource-Policy':'same-origin'}});
    if(path==='/backup/restore-twin.mjs')return new Response(ASSETS['restore-twin.mjs'],{headers:{...HEADERS,
      'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="restore-twin.mjs"'}});
    const localRoute={
      '/pdf/text.mjs':['pdf-text.mjs','text/javascript',null],
      '/pdf/extract.mjs':['pdf-extract.mjs','text/javascript',null],
      '/pdf/core.mjs':['pdf-core.mjs','text/javascript',null],
      '/pdf/worker.mjs':['pdf-worker.mjs','text/javascript',"default-src 'none'; connect-src 'none'; script-src 'none'; worker-src 'none';"],
      '/local/dialogue.mjs':['local-dialogue.mjs','text/javascript',null],
      '/local/context.mjs':['context.mjs','text/javascript',null],
      '/local/local-check.mjs':['local-check.mjs','text/javascript',null],
      '/local/session.mjs':['local-session.mjs','text/javascript',null],
      '/local/weights.mjs':['local-weights.mjs','text/javascript',null],
      '/local/artifacts':['local-artifacts.html','text/html',"default-src 'none'; script-src 'sha256-"+ASSETS['local-loader-digest']+"'; connect-src https://cdn.jsdelivr.net https://huggingface.co https://us.aws.cdn.hf.co; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"],
      '/local/engine.js':['local-engine.js','text/javascript',"default-src 'none'; script-src blob: 'wasm-unsafe-eval'; worker-src blob:; connect-src blob:;"]
    }[path];
    if(localRoute&&Object.hasOwn(ASSETS,localRoute[0])){
      const [asset,type,csp]=localRoute;
      return new Response(ASSETS[asset],{headers:{...HEADERS,'Content-Type':type+'; charset=utf-8',
        'Cross-Origin-Resource-Policy':'same-origin',...(csp?{'Content-Security-Policy':csp}:{})}});
    }
    const name={'/':'index.html','/ui.js':'ui.js','/archive.js':'archive.js','/archive-format.mjs':'archive-format.mjs','/archive-copy-format.mjs':'archive-copy-format.mjs','/materials.mjs':'materials.mjs','/style.css':'style.css'}[path];
    if(name&&Object.hasOwn(ASSETS,name)){
      const type={'index.html':'text/html','ui.js':'text/javascript','archive.js':'text/javascript','archive-format.mjs':'text/javascript','archive-copy-format.mjs':'text/javascript','materials.mjs':'text/javascript','style.css':'text/css'}[name];
      const asset=name==='index.html'&&env.TWIN_PERSONAL_MODE===true?ASSETS[name].replace('<body>','<body data-personal="true">'):ASSETS[name];
      return new Response(asset,{headers:{...HEADERS,'Content-Type':type+'; charset=utf-8',
        ...(name==='index.html'?{'Content-Security-Policy':HEADERS['Content-Security-Policy']+"; frame-src 'self'; worker-src 'self'"}:{})}});
    }
    const db=env.DB;if(!db)fail('数据库尚未就绪。',503);
    if(path==='/api/graph')return json(await graph(db,owner,url.searchParams.get('history')==='1',env.TWIN_PERSONAL_MODE===true));
    const source=path.match(/^\/api\/source\/([0-9]{1,14})$/u);
    if(source){
      const row=await db.prepare(`SELECT v.id,v.source_key,v.title,v.body,v.rev,v.created_at,
        CASE WHEN substr(v.source_key,1,10)='~dialogue-' THEN (SELECT o.body FROM note_versions o WHERE o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1) END AS original_body
        FROM note_versions v WHERE v.owner=? AND v.id=?`).bind(owner,+source[1]).first();
      if(!row||[SPACE_SETTINGS_KEY,MODEL_CONTROL_KEY,MODEL_CATALOG_KEY,REP_INTEGRATIONS_KEY].includes(row.source_key)||row.source_key.startsWith('~material-config-')||row.source_key.startsWith(SCOPED_PREFIX))return json({error:'找不到这条资料。'},404);
      const {original_body,...sourceRecord}=row;
      if(env.TWIN_FILE_LINKS){
        const origin=row.source_key.startsWith(CHAT)&&row.rev===2?
          await db.prepare('SELECT id FROM note_versions WHERE owner=? AND source_key=? AND rev=1').bind(owner,row.source_key).first():row;
        const links=origin?env.TWIN_FILE_LINKS.related(origin.id):[];
        if(links.length&&origin.id!==row.id)sourceRecord.fileLinkOrigin=origin.id;
        if(links.length)sourceRecord.fileLinks=links;
      }
      if(row.source_key.startsWith(CHAT)){
        const [visible]=await maskUnavailableDialogueCitations(db,owner,[row]);
        const dialogue=decodeDialogue(visible.body,row.rev,original_body);
        const generated=env.TWIN_PERSONAL_MODE===true&&dialogue&&row.rev===2?(await readPersonalOutputs(db,owner,[row.id])).get(row.id):null;
        const tools=env.TWIN_PERSONAL_MODE===true&&dialogue&&row.rev===2?(await readChatToolTurns(db,owner,[row.id])).get(row.id):null;
        return json({...sourceRecord,body:generated?original_body+DIALOGUE_REPLY_HEADER+generated.reply:visible.body,
          dialogue:dialogue?{...dialogue,...generated,...tools}:null});
      }
      if(row.source_key.startsWith(SUPPLEMENT_KEY))
        return json({...sourceRecord,manualSupplement:true,supplementOrigin:await supplementOrigin(db,owner,row.source_key)});
      if(!row.source_key.startsWith('archive-')){
        const originalFile=env.TWIN_ORIGINAL_FILES?.info(owner,row.id,await projectDirectory(db,owner));
        if(originalFile?.cells)await resolvedSheetProof(db,owner,originalFile,row.id);
        return json(originalFile?{...sourceRecord,originalFile}:sourceRecord);
      }
      if(row.source_key.startsWith(ARCHIVE_COPY_KEY))return json({...sourceRecord,archiveFormat:'raw-only',archiveCopy:readArchiveCopy(row.body)});
      const records=archiveRecords(row.body);
      return json({...sourceRecord,archiveFormat:records?'indexed':'raw-only',archiveAttachments:!!records?.some(m=>m.attachmentCoverage==='omitted')});
    }
    if(path==='/api/search'){
      const q=(url.searchParams.get('q')||'').trim();
      if(q.length<1||q.length>100)fail('请输入 1 至 100 字。');
      const result=await db.prepare(`SELECT v.id,v.source_key,v.title,v.body,${env.TWIN_PERSONAL_MODE===true?originalRevisionOf('v'):'v.rev'} AS rev,v.created_at,
        CASE WHEN substr(v.source_key,1,10)=? AND v.rev=2 THEN (SELECT o.body FROM note_versions o
          WHERE o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1) END AS original_body
        FROM note_versions v WHERE v.owner=? AND (substr(v.source_key,1,1)<>'~' OR substr(v.source_key,1,10)=?)
        ${env.TWIN_PERSONAL_MODE===true?'AND '+activeOriginalNote('v'):''}
        AND (instr(lower(v.title),lower(?))>0 OR instr(lower(v.body),lower(?))>0 OR instr(lower(v.source_key),lower(?))>0)
        ORDER BY v.id DESC LIMIT 90`).bind(CHAT,owner,CHAT,q,q,q).all();
      const visible=await maskUnavailableDialogueCitations(db,owner,result.results);
      const needle=q.toLowerCase(),matches=visible.filter(r=>[r.title,r.body,r.source_key].some(t=>t.toLowerCase().includes(needle))).slice(0,60);
      return json({matches:matches.map(({original_body,body,...r})=>({...r,preview:body.slice(0,160)}))});
    }
    if(path==='/api/export'){
      const count=await db.prepare(`SELECT COUNT(*) AS n,COALESCE(SUM(length(CAST(body AS BLOB))),0) AS bytes FROM note_versions WHERE owner=? AND source_key NOT GLOB '~scope-access-*' AND substr(source_key,1,7)<>? AND source_key<>? AND CASE WHEN source_key GLOB '~transfer-*' THEN json_extract(body,'$.state')='scored' ELSE 1 END`).bind(owner,TRACE,ARCHIVE_LEASE).first();
      if(count.n>10000||count.bytes>18_000_000)fail('档案超出当前整库导出上限，请联系我分批导出。',413);
      const result=await db.prepare(`SELECT id,source_key,title,body,facts,rev,created_at FROM note_versions WHERE owner=? AND source_key NOT GLOB '~scope-access-*' AND substr(source_key,1,7)<>? AND source_key<>? AND CASE WHEN source_key GLOB '~transfer-*' THEN json_extract(body,'$.state')='scored' ELSE 1 END ORDER BY id`).bind(owner,TRACE,ARCHIVE_LEASE).all();
      const bases=new Map(result.results.filter(r=>r.rev===1&&r.source_key.startsWith(CHAT)).map(r=>[r.source_key,r.body]));
      const sources=result.results.filter(r=>!r.source_key.startsWith('~')||r.source_key.startsWith(CHAT));
      const exportedSources={exists:new Set(sources.map(r=>r.id)),current:new Set(new Map(sources.map(r=>[r.source_key,r.id])).values()),
        dialogueOriginals:new Set(sources.filter(r=>r.source_key.startsWith(CHAT)&&r.rev===1).map(r=>r.id))};
      const visible=await maskUnavailableDialogueCitations(db,owner,result.results.map(r=>r.rev===2&&r.source_key.startsWith(CHAT)?
        {...r,original_body:bases.get(r.source_key)}:r),exportedSources);
      const records=visible.map(({original_body,...r})=>({...r,facts:JSON.parse(r.facts)})),captured_at=new Date().toISOString();
      const sha256=await hash(JSON.stringify([2,captured_at,records]));
      return new Response(JSON.stringify({version:2,captured_at,sha256,records}),{headers:{...HEADERS,'Content-Type':'application/json; charset=utf-8','Content-Disposition':'attachment; filename="personal-cognitive-twin.json"'}});
    }
  }
  if(path==='/api/workflow/unattended'){
    if(request.method!=='GET'||url.search)return json({error:'Not found'},404);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await unattendedReadiness(env.DB,owner));
  }
  if(request.method==='POST'&&path==='/api/workflow/readiness'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await workflowReadiness(env,owner,p));
  }
  if(request.method==='POST'&&['/api/control/run','/api/control/checks','/api/control/feedback','/api/control/link','/api/control/cloud-dry-run'].includes(path)){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await controls(env.DB,owner,path,p));
  }
  if(request.method==='POST'&&['/api/governor/state','/api/governor/policy'].includes(path)){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return controlledResponse(env.DB,owner,path,await governorAPI(env,owner,path,p));
  }
  if(request.method==='POST'&&path==='/api/agent/scope-choice'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await dialogueScopeChoice(env.DB,owner,p));
  }
  if(request.method==='POST'&&path==='/api/agent/source-inspect'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await dialogueSourceInspect(env.DB,owner,p));
  }
  if(request.method==='POST'&&path==='/api/agent/local-permit'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await localDialoguePermit(env.DB,owner,p,env.TWIN_PERSONAL_MODE===true));
  }
  if(request.method==='POST'&&path==='/api/twin/trials'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await trialAPI(env.DB,owner,p));
  }
  if(request.method==='POST'&&path==='/api/agent/local-review-window'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await localReviewWindowAPI(env,owner,p));
  }
  if(request.method==='POST'&&['/api/agent/review','/api/governor/consultation'].includes(path)){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await dialogueReview(env.DB,owner,p,path==='/api/governor/consultation'));
  }
  if(request.method==='POST'&&['/api/agent/receipt','/api/agent/recover'].includes(path)){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    if(path==='/api/agent/receipt')return json(await dialogueReceipt(env.DB,owner,p));
    return controlledResponse(env.DB,owner,'/api/agent/chat',await recoverDialogue(env,owner,p));
  }
  if(request.method==='POST'&&['/api/agent/state','/api/agent/chat'].includes(path)){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return controlledResponse(env.DB,owner,path,await agentChat(env,owner,path,p));
  }
  if(request.method==='POST'&&path===DECISION_COMPARE){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await dialogueDecisionCompare(env.DB,owner,p));
  }
  if(request.method==='POST'&&path===ARCHIVE_MAP_PATH){
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await archiveTopicProjection(env.DB,owner,await getInput(request)));
  }
  if(request.method==='POST'&&path==='/api/graph/explore'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await exploreGraph(env.DB,owner,p));
  }
  if(request.method==='POST'&&['/api/learning/inbox','/api/learning/backfill','/api/learning/dismiss','/api/learning/archives','/api/learning/local-check'].includes(path)){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await learningInbox(env.DB,owner,path.split('/').at(-1),p,env.TWIN_OFFLINE===true?env.TWIN_LOCAL_PROCESS:null));
  }
  if(request.method==='POST'&&path==='/api/study/transfer'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await transferAPI(env.DB,owner,p));
  }
  if(request.method==='POST'&&['/api/recall/cards','/api/recall/card','/api/recall/reveal','/api/recall/score','/api/recall/remove'].includes(path)){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await recallAPI(env.DB,owner,path,p));
  }
  if(request.method==='POST'&&['/api/twin/ask','/api/twin/timeline','/api/twin/compare','/api/twin/history','/api/twin/propose','/api/twin/confirm','/api/twin/score','/api/twin/stats','/api/twin/reviews','/api/twin/study','/api/twin/changes','/api/twin/patterns'].includes(path)){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    const result=await harness(env.DB,owner,path,p,env.TWIN_PERSONAL_MODE===true);
    if(path==='/api/twin/propose'&&p.importHandoff!==undefined)return json(result);
    return controlledResponse(env.DB,owner,path,result);
  }
  if(request.method==='POST'&&path===ARCHIVE_PREFLIGHT){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await preflightArchive(env.DB,owner,p));
  }
  if(request.method==='POST'&&path==='/api/archive/supplements'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    if(!Number.isSafeInteger(p.source)||p.source<1||p.source>=1e14)fail('请选择一份原档案。');
    if(Object.keys(p).length===1)return json(await supplementInfo(env.DB,owner,p.source));
    const result=await createSupplement(env.DB,owner,p);
    return json(result,result.unchanged?200:201);
  }
  if(request.method==='POST'&&path==='/api/backup/compare-source'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    return json(await compareBackupSource(env.DB,owner,p));
  }
  if(request.method==='POST'&&path==='/api/backup/recover-source'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    const result=await recoverBackupSource(env.DB,owner,p);
    return json(result,result.unchanged?200:201);
  }
  if(request.method==='POST'&&path==='/api/documents/import'){
    const p=await getInput(request);
    if(!env.DB)fail('数据库尚未就绪。',503);
    if(p.confirm!==true||typeof p.source!=='string'||!/^document-[0-9a-f]{40}-(?:p[0-9]{3}-)?[0-9]{3}$/u.test(p.source))fail('请先在本机核对并选择要保存的资料。');
    if(env.TWIN_ORIGINAL_FILES)await ensureUnmanagedNote(env.DB,owner,p.source);
    const result=await save(env.DB,owner,{source:p.source,title:p.title,body:p.body,raw_only:true},false,true);
    if(!result.unchanged){
      env.TWIN_WAKE_PERSONAL_VECTOR?.();
      env.TWIN_WAKE_PERSONAL_MEMORY?.();
      await refreshPersonalProjectSource(env,owner,result.id).catch(()=>tally(env.DB,owner,'system.error'));
    }
    return json(result,result.unchanged?200:201);
  }
  if(request.method==='POST'&&path==='/api/archive/copy'){
    const p=await getInput(request);
    if(p.confirm!==true)fail('请先确认仅保存已勾选的节选。');
    if(!env.DB)fail('数据库尚未就绪。',503);
    let data;try{data=normalizeArchiveCopy(p.copy);}
    catch(e){fail(e.message);}
    if(archiveSensitiveHints({messages:data.entries}).codes.length)fail('节选含疑似凭证，未保存。请在本机取消选择相关消息。');
    const body=packArchiveCopy(data),source=ARCHIVE_COPY_KEY+(await hash(body)).slice(0,40);
    const result=await save(env.DB,owner,{source,title:ARCHIVE_COPY_TITLE,body,raw_only:true},true);
    return json({...result,kept:data.entries.length,omitted:data.totalMessages-data.entries.length},result.unchanged?200:201);
  }
  if(request.method==='POST'&&['/api/suggest','/api/import','/api/delete'].includes(path)){
    const p=await getInput(request);
    if(path==='/api/suggest'){
      const body=field(p.body,MAX_BODY,false);return json({proposals:propose(body),review_digest:await hash(body)});
    }
    if(!env.DB)fail('数据库尚未就绪。',503);
    if(path==='/api/delete'){
      const id=p.id;if(!Number.isSafeInteger(id)||id<1||p.confirm!==true)fail('请确认删除。');
      const fileBranch=env.TWIN_PERSONAL_MODE===true?` OR id IN (
        SELECT part.source FROM original_file_segments clicked
        JOIN original_file_revisions picked ON picked.owner=clicked.owner AND picked.id=clicked.revision
        JOIN original_file_revisions sibling ON sibling.owner=picked.owner AND sibling.name_key=picked.name_key
        JOIN original_file_segments part ON part.owner=sibling.owner AND part.revision=sibling.id
        WHERE clicked.owner=? AND clicked.source=?)`:'';
      const change=await env.DB.prepare(`WITH target AS MATERIALIZED (
        SELECT id, source_key FROM note_versions WHERE owner=? AND (source_key=(
          SELECT source_key FROM note_versions WHERE owner=? AND id=? AND (substr(source_key,1,1)<>'~' OR substr(source_key,1,10)='~dialogue-'))
        ${fileBranch}))
        DELETE FROM note_versions WHERE owner=? AND (
          id IN (SELECT id FROM target) OR CASE WHEN substr(source_key,1,1)='~' AND json_valid(body)
           THEN (json_extract(body,'$.source') IN (SELECT id FROM target) OR json_extract(body,'$.turn') IN (SELECT id FROM target) OR ((substr(source_key,1,15)='~trace-consult-' OR substr(source_key,1,7)='~trial-') AND json_extract(body,'$.priorSource') IN (SELECT id FROM target))) ELSE 0 END
        )`).bind(owner,owner,id,...(fileBranch?[owner,id]:[]),owner).run();
      if(env.TWIN_PERSONAL_MODE===true&&change.meta?.changes)await env.DB.prepare(
        `DELETE FROM personal_model_outputs AS o WHERE o.owner=? AND NOT (${personalOutputPinsSQL})`).bind(owner).run();
      return controlledResponse(env.DB,owner,path,{deleted:change.meta?.changes||0});
    }
    if(env.TWIN_ORIGINAL_FILES)await ensureUnmanagedNote(env.DB,owner,p.source);
    const result=await save(env.DB,owner,p);
    if(!result.unchanged){
      env.TWIN_WAKE_PERSONAL_VECTOR?.();
      if(env.TWIN_PERSONAL_MODE===true||isIndexedPartKey(p.source))env.TWIN_WAKE_PERSONAL_MEMORY?.();
      await refreshPersonalProjectSource(env,owner,result.id).catch(()=>tally(env.DB,owner,'system.error'));
    }
    return controlledResponse(env.DB,owner,p.source?.startsWith?.('archive-')?'/internal/bulk':path,result,result.unchanged?200:201);
  }
  return json({error:'找不到这项内容。'},404);
}
export default {async fetch(request,env){
  try{return await handler(request,env);}
  catch(e){
    const owner=request.headers.get('oai-authenticated-user-id');
    if(owner&&!e.status&&![ARCHIVE_PREFLIGHT,DECISION_COMPARE,ARCHIVE_MAP_PATH].includes(new URL(request.url).pathname))await tally(env.DB,owner,'system.error');
    else if(owner&&new URL(request.url).pathname==='/api/twin/confirm'&&[400,409].includes(e.status))await tally(env.DB,owner,'curator.blocked');
    return e.status?json({error:e.message},e.status):json({error:'暂时无法处理，请稍后再试。'},500);
  }
}};
