import {createServer} from 'node:http';
import {createServer as createTCPServer,connect as connectTCP} from 'node:net';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {lstatSync,mkdirSync,openSync,closeSync,readFileSync,writeFileSync,unlinkSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import app,{foldProjectChanges,originalNeeds,refreshOriginalNotes,personalSensitive,originalFileProjects,runPersonalMemoryBatch,runPersonalVectorBatch,runPersonalProjectsBatch,runStandaloneArchiveBatch,runStandaloneChangeCheck,runStandaloneDialogueReview} from './worker.mjs';
import {createOllamaRuntime,probeLocalOllama} from './ollama-probe.mjs';
import {restoreLocal} from './restore.mjs';
import {createLocalHybrid,localHybridOptions} from './hybrid-local.mjs';
import {localScopedHybrid} from './scoped-hybrid-local.mjs';
import {createFileLinks} from './file-links.mjs';
import {createFileChecks,createOfficeReader} from './file-checks.mjs';
import {scanLocalPages} from './auto-ocr.mjs';
import {createOriginalFileStore} from './original-files.mjs';
import {createFullBackup,isFullBackup,restoreFullBackup} from './full-backup.mjs';

const owner='local-owner';
const MAX=128*1024, FILE_MAX=16*1024*1024, LOCK_LIMIT=4096, DOCKER_PORT=8765;
const LOCAL_ENGINE=new Set(['/local/session.mjs','/local/weights.mjs','/local/engine.js','/local/dialogue.mjs','/local/context.mjs','/local/local-check.mjs']);
const SECRET=()=>randomBytes(32).toString('base64url');
const same=(a,b)=>typeof a==='string'&&/^[A-Za-z0-9_-]{43}$/u.test(a)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
function protectedPath(path,isDir){
  const info=lstatSync(path);
  if((isDir?!info.isDirectory():!info.isFile())||(info.mode&0o077)!==0||
    (typeof process.getuid==='function'&&info.uid!==process.getuid())||(!isDir&&info.nlink!==1))
    throw Error('必须使用当前用户独占、非链接的目录和文件。');
  return info;
}
function readRestoreBackup(backup){
  let info;
  try{info=protectedPath(backup,false);}
  catch(e){
    if(e?.code==='ENOENT')throw Error('找不到备份文件。请核对 --restore 后面的 JSON 文件路径；路径有空格时用引号包住。');
    throw Error('无法安全读取备份。请选择自己拥有的普通文件（不是链接），并限制为仅自己可读写。');
  }
  if(info.size>100*1024*1024)throw Error('备份过大。');
  let bytes;
  try{bytes=readFileSync(backup);}catch{throw Error('无法读取备份文件。请核对文件是否可读。');}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{throw Error('备份不是完整的 UTF-8 JSON。请重新导出知识库备份；没有创建恢复数据库。');}
}
async function openDatabase(directory,backup){
  try{mkdirSync(directory,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
  protectedPath(directory,true);
  const path=join(directory,'twin.sqlite');
  const schema=readFileSync(new URL('./schema.sql',import.meta.url),'utf8');
  // Defense in depth: never attach an unexpected SQLite sidecar.
  for(const s of ['-journal','-wal','-shm'])if(existsSync(path+s))protectedPath(path+s,false);
  if(backup){
    try{protectedPath(backup,false);}
    catch(e){
      if(e?.code==='ENOENT')throw Error('找不到备份文件，请核对 --restore 后面的路径。');
      throw Error('无法安全读取备份文件。请选择自己拥有的普通文件，并限制为仅自己可读写。');
    }
    if(isFullBackup(backup))await restoreFullBackup(backup,path,schema,owner);
    else restoreLocal(readRestoreBackup(backup),path);
  }else{
    try{const fd=openSync(path,'wx',0o600);closeSync(fd);}
    catch(e){if(e.code!=='EEXIST')throw e;}
  }
  protectedPath(path,false);
  const sqlite=new DatabaseSync(path);
  sqlite.exec('PRAGMA busy_timeout=2500; PRAGMA secure_delete=ON');
  sqlite.exec(schema);
  return sqlite;
}
function sqlAdapter(sqlite){
  return {prepare(text){return {bind(...args){
    return {first:async()=>sqlite.prepare(text).get(...args),
      all:async()=>({results:sqlite.prepare(text).all(...args)}),
      run:async()=>({meta:{changes:Number(sqlite.prepare(text).run(...args).changes)}})};
  }};}};
}
async function readBounded(req,limit){
  const chunks=[];let n=0;
  for await(const c of req){n+=c.length;if(n>limit)throw Error('body too large');chunks.push(c);}
  return Buffer.concat(chunks,n);
}
function processChangeClock(){
  const wall=Date.now(),tick=performance.now();
  // The receipt can show local times without extending a grant when the wall clock changes.
  return {now:()=>wall+Math.floor(performance.now()-tick),set:setTimeout,clear:clearTimeout};
}
export async function startLocal({dataDir,backup,changeClock=processChangeClock(),docker=false,hybridOptions=null}){
  if(docker===true&&process.getuid?.()===0)throw Error('Docker 独立版需要使用非 root 用户，请核对 TWIN_UID。');
  const directory=resolve(dataDir);
  const sqlite=await openDatabase(directory,backup?resolve(backup):null);
  // The process runner shares a serialized SQLite access lane with owner HTTP
  // requests. No header or JSON action can enter the runner. A restart creates
  // a new in-memory epoch and never starts previously authorized work.
  let closed=false,processStopped=false,timer=null,changeTimer=null,change=null,work=Promise.resolve(),dialogueWork=null,ocrWork=null;
  function serialize(job){
    const next=work.then(()=>{if(closed)throw Error('本机服务正在关闭。');return job();});
    work=next.catch(()=>{});
    return next;
  }
  const epoch=SECRET(),CHANGE_EXEC_MS=20000,CHANGE_RECEIPT_MS=600000;
  const FIRST_CHECK_MS=1500,SECOND_CHECK_DELAY_MS=300000,WINDOW_MS=420000;
  const now=changeClock.now;
  function clearChange(){
    if(changeTimer!==null)changeClock.clear(changeTimer);
    changeTimer=null;change=null;
  }
  function currentChange(revision){
    if(change&&(change.epoch!==epoch||change.revision!==revision||
      now()>=(change.state==='queued'?change.deadline:change.forgetAt)))clearChange();
    return change;
  }
  const publicChange=task=>task?{state:task.state,id:task.id,
    ...(task.window?{limit:2,checks:task.checks.slice(),
      ...(task.state==='queued'?{nextAt:task.nextAt,expiresAt:task.deadline}:{})}:
      task.state==='complete'?{differences:task.differences}:{})}:{state:'idle'};
  function finishChange(task,state){
    task.state=state;task.forgetAt=now()+CHANGE_RECEIPT_MS;
  }
  function scheduleChange(task,delay){
    task.nextAt=now()+delay;
    changeTimer=changeClock.set(()=>{
      changeTimer=null;
      serialize(async()=>{
        if(change!==task||currentChange(task.revision)!==task)return;
        let count;
        try{count=await runStandaloneChangeCheck(served,owner,task.revision,task.deadline,now);}
        catch{if(change===task&&currentChange(task.revision)===task)finishChange(task,'failed');return;}
        if(change!==task)return;
        if(count===null||currentChange(task.revision)!==task){clearChange();return;}
        if(task.window){
          task.checks.push({at:now(),differences:count});
          if(task.checks.length<2){
            if(now()+SECOND_CHECK_DELAY_MS>=task.deadline){finishChange(task,'expired');return;}
            scheduleChange(task,SECOND_CHECK_DELAY_MS);return;
          }
        }else task.differences=count;
        finishChange(task,'complete');
      }).catch(()=>{});
    },delay);
    changeTimer?.unref?.();
  }
  const changeCheck=Object.freeze({
    view(revision){return publicChange(currentChange(revision));},
    revoke(revision,id){
      if(currentChange(revision)?.id!==id)return false;
      clearChange();return true;
    },
    grant(revision,window=false){
      if(currentChange(revision)?.state==='queued')return null;
      clearChange();
      const task={epoch,revision,id:crypto.randomUUID(),deadline:now()+(window?WINDOW_MS:CHANGE_EXEC_MS),state:'queued',window,checks:[]};
      change=task;
      scheduleChange(task,FIRST_CHECK_MS);
      return publicChange(task);
    }
  });
  // Scope is at most two owner-selected existing checkpoints, held only
  // by this process. Each can be revoked without substituting another turn.
  let review=null,reviewTimer=null;
  const REVIEW_DELAY=4500,REVIEW_TTL=25000,REVIEW_RECEIPT_TTL=60000;
  const hasQueued=task=>task?.entries.some(x=>x.state==='queued');
  function clearReview(){
    if(reviewTimer!==null)changeClock.clear(reviewTimer);
    reviewTimer=null;review=null;
  }
  function activeReview(revision){
    if(review&&(review.epoch!==epoch||review.revision!==revision||
      now()>=(hasQueued(review)?review.deadline:review.forgetAt)))clearReview();
    return review;
  }
  const reviewEntry=(task,turn,run)=>task?.entries.find(x=>x.turn===turn&&x.run===run);
  const reviewView=(task,entry)=>entry?{state:entry.state,...(entry.state==='queued'?{expiresAt:task.deadline}:{})}:{state:'idle'};
  function groupView(task,jobs){
    return {state:'queued',expiresAt:task.deadline,jobs:jobs.map(({turn,run})=>({turn,run}))};
  }
  function grantReviews(jobs,revision){
    const current=activeReview(revision);
    if(hasQueued(current)){
      const same=jobs.length===current.entries.length&&jobs.every(({turn,run})=>reviewEntry(current,turn,run)?.state==='queued');
      return same?current:null;
    }
    clearReview();
    const task={revision,epoch,entries:jobs.map(x=>({...x,state:'queued'})),deadline:now()+REVIEW_TTL,
      cutoff:Math.floor((Date.now()+REVIEW_TTL)/1000)};
    review=task;
    reviewTimer=changeClock.set(()=>{
      reviewTimer=null;
      serialize(async()=>{
        for(const entry of task.entries){
          const active=()=>!closed&&review===task&&activeReview(task.revision)===task&&entry.state==='queued';
          if(!active())continue;
          let ok=false;
          try{ok=await runStandaloneDialogueReview(served,owner,{...entry,cutoff:task.cutoff,revision:task.revision},active);}
          catch{/* No private diagnostics, replacement turn, or automatic retry. */}
          if(active()){
            task.forgetAt=now()+REVIEW_RECEIPT_TTL;
            entry.state=ok?'complete':'stopped';
          }
        }
      }).catch(()=>{});
    },REVIEW_DELAY);
    reviewTimer?.unref?.();
    return task;
  }
  const reviewCheck=Object.freeze({
    invalidate(revision){activeReview(revision);},
    view(turn,run,revision){const task=activeReview(revision);return reviewView(task,reviewEntry(task,turn,run));},
    revoke(turn,run,revision){
      const task=activeReview(revision),entry=reviewEntry(task,turn,run);
      if(!entry||entry.state!=='queued')return false;
      entry.state='revoked';
      if(!hasQueued(task))clearReview();
      return true;
    },
    grant(turn,run,revision){
      const task=grantReviews([{turn,run}],revision);
      return task?reviewView(task,reviewEntry(task,turn,run)):null;
    },
    grantGroup(jobs,revision){
      const task=grantReviews(jobs,revision);
      return task?groupView(task,jobs):null;
    }
  });
  const localProcess=Object.freeze({epoch,changeCheck,reviewCheck,stopped:()=>processStopped,wake(){
    if(closed)return;
    processStopped=false;
    if(timer)return;
    timer=setTimeout(()=>{
      timer=null;
      serialize(async()=>{
        try{if(await runStandaloneArchiveBatch(served,owner))localProcess.wake();}
        catch{processStopped=true;}
      }).catch(()=>{});
    },1000);
    timer.unref();
  }});
  const hybrid=hybridOptions?createLocalHybrid(hybridOptions,directory):null;
  let memoryTimer=null,memoryFailures=0;
  function wakePersonalMemory(delay=100){
    if(closed||memoryTimer!==null)return;
    memoryTimer=setTimeout(()=>{
      memoryTimer=null;
      serialize(async()=>{
        fileLinks.sync();
        const moreMemory=await runPersonalMemoryBatch(served,owner);
        const moreProjects=await runPersonalProjectsBatch(served,owner);
        memoryFailures=0;
        if(moreMemory||moreProjects)wakePersonalMemory();
      }).catch(()=>{
        if(++memoryFailures<=3)wakePersonalMemory(2000*memoryFailures);
      });
    },delay);
    memoryTimer.unref();
  }
  let vectorTimer=null,vectorWork=null,vectorFailures=0,vectorWakePending=false;
  function wakePersonalVector(delay=160){
    if(closed||vectorTimer!==null)return;
    if(vectorWork!==null){vectorWakePending=true;return;}
    vectorTimer=setTimeout(async()=>{
      vectorTimer=null;
      vectorWork=runPersonalVectorBatch(served,owner);
      let next=null;
      try{
        if(await vectorWork)next=160;
        vectorFailures=0;
      }catch{
        if(++vectorFailures<=3)next=2000*vectorFailures;
      }finally{vectorWork=null;}
      if(vectorWakePending){vectorWakePending=false;vectorFailures=0;next=160;}
      if(next!==null)wakePersonalVector(next);
    },delay);
    vectorTimer.unref();
  }
  const fileLinks=createFileLinks(sqlite,owner,{fold:foldProjectChanges,describe:originalNeeds,projects:originalFileProjects,sensitive:personalSensitive});
  const originals=createOriginalFileStore(sqlite,originalFileProjects);
  const checks=createFileChecks({store:originals,owner,serialize,sensitive:personalSensitive,
    busy:()=>!!ocrWork,refresh:result=>refreshOriginalNotes(served,owner,result)});
  const served={DB:sqlAdapter(sqlite),TWIN_OFFLINE:true,TWIN_LOCAL_PROCESS:localProcess,...(hybrid?{TWIN_LOCAL_HYBRID:hybrid,TWIN_LOCAL_SCOPED_HYBRID:localScopedHybrid(sqlite,directory,hybridOptions)}:{}),
    TWIN_PERSONAL_MODE:true,TWIN_WAKE_PERSONAL_MEMORY:wakePersonalMemory,TWIN_WAKE_PERSONAL_VECTOR:wakePersonalVector,
    TWIN_OFFICE:createOfficeReader(),TWIN_LOCAL_OCR:scanLocalPages,TWIN_ORIGINAL_FILES:originals,TWIN_FILE_LINKS:fileLinks,TWIN_FILE_CHECKS:checks,TWIN_FULL_BACKUP:()=>createFullBackup(sqlite,directory,owner),
    TWIN_PUBLIC_TOOLS:true,TWIN_BRAVE_SEARCH_KEY:process.env.TWIN_BRAVE_SEARCH_KEY,
    TWIN_OLLAMA_RUNTIME:createOllamaRuntime(),
    ...(process.env.TWIN_ENABLE_OPENAI==='1'?{TWIN_PERSONAL_OPENAI:true,OPENAI_API_KEY:process.env.OPENAI_API_KEY,OPENAI_MODEL:process.env.OPENAI_MODEL}:{}),
    ...(process.env.TWIN_ENABLE_OLLAMA==='1'?{TWIN_OLLAMA_PROBE:probeLocalOllama,TWIN_MODEL_CATALOG:process.env.TWIN_MODEL_CATALOG}:{})};
  const label='twin-'+randomBytes(10).toString('hex')+'.localhost';
  const unlock=SECRET(),session=SECRET(),deadline=Date.now()+600000;
  const htmlPath=join(directory,'打开分身-'+randomBytes(4).toString('hex')+'.html');
  let authority,unlocked=false,removed=false;
  function cleanLink(){if(!removed){try{unlinkSync(htmlPath);}catch{}removed=true;}}
  function response(res,code,body,extra={}){
    res.writeHead(code,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store',
      'Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; form-action 'none'",...extra});
    res.end(body);
  }
  const server=createServer(async(req,res)=>{
    try{
      if(req.headers.host!==authority||req.socket.remoteAddress!=='127.0.0.1'||
        typeof req.url!=='string'||!req.url.startsWith('/')||req.url.startsWith('//')||req.url.includes('\\'))
        return response(res,421,'仅接受本机入口。');
      const origin='http://'+authority,url=new URL(req.url,origin),method=req.method;
      if(url.origin!==origin)return response(res,421,'仅接受本机入口。');
      if(url.pathname==='/unlock'){
        if(method!=='POST'||url.search||req.headers.origin!=='null'||
           unlocked||Date.now()>deadline||req.headers['content-type']!=='application/x-www-form-urlencoded')
          return response(res,403,'本机入口已失效。请重启程序。');
        const token=new URLSearchParams((await readBounded(req,LOCK_LIMIT)).toString('utf8')).get('code');
        if(unlocked||Date.now()>deadline||!same(token,unlock))return response(res,403,'不能验证本机入口。');
        unlocked=true;cleanLink();
        // Follow a same-site link after the file navigation; Strict cookies
        // are not assumed to be sent on a cross-site redirect chain.
        return response(res,200,'<!doctype html><meta charset="utf-8"><title>本机分身已解锁</title><p><a href="/">进入本机数字分身</a></p>',{
          'Content-Type':'text/html; charset=utf-8',
          'Set-Cookie':'twin_local_session='+session+'; Path=/; HttpOnly; SameSite=Strict'});
      }
      if(!['GET','POST'].includes(method)||
         (req.headers.origin!==undefined&&req.headers.origin!==origin)||
         (method==='POST'&&(req.headers.origin!==origin||req.headers['sec-fetch-site']==='cross-site'))||
         (req.headers['sec-fetch-site']==='cross-site'&&!(method==='GET'&&url.pathname==='/'&&!url.search)))
        return response(res,403,'拒绝跨站请求。');
      const cookie=String(req.headers.cookie??'').split(';').map(x=>x.trim()).filter(x=>x.startsWith('twin_local_session='));
      if(!unlocked||cookie.length!==1||!same(cookie[0].slice('twin_local_session='.length),session))return response(res,401,'请用本机入口打开分身。');
      if(!['GET','POST'].includes(method)||
        (url.pathname.startsWith('/local/')&&(method!=='GET'||!LOCAL_ENGINE.has(url.pathname)))||
        url.pathname.startsWith('/internal/')||url.pathname==='/backup/standalone.tar.gz')
        return response(res,404,'离线版不提供该入口。');
      const headers=new Headers({'oai-authenticated-user-id':owner});
      for(const h of ['content-type','x-twin-request','origin','sec-fetch-site'])if(typeof req.headers[h]==='string')headers.set(h,req.headers[h]);
      const ocr=method==='POST'&&['/api/documents/ocr','/api/documents/office'].includes(url.pathname);
      const body=method==='POST'?await readBounded(req,ocr||url.pathname==='/api/documents/original'?FILE_MAX:MAX):undefined;
      const execute=()=>app.fetch(new Request(url,{method,headers,body}),served);
      let r;
      if(ocr){
        if(closed||ocrWork)return response(res,409,'本机正在识别另一份资料。');
        ocrWork=execute();
        try{r=await ocrWork;}finally{ocrWork=null;}
      }else if(method==='POST'&&['/api/agent/chat','/api/agent/external'].includes(url.pathname)){
        if(closed||dialogueWork)return response(res,409,'上一轮对话仍在处理，请稍后重试。');
        dialogueWork=execute();
        try{r=await dialogueWork;}finally{dialogueWork=null;}
      }else r=await serialize(execute);
      const out=Object.fromEntries(r.headers);
      if(out['content-type']?.startsWith('text/html'))out['content-security-policy']=
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
      out['referrer-policy']='no-referrer';
      res.writeHead(r.status,out);
      if(url.pathname==='/api/backup/full'&&r.ok&&r.body)await pipeline(Readable.fromWeb(r.body),res);
      else res.end(Buffer.from(await r.arrayBuffer()));
    }catch{if(!res.headersSent)response(res,400,'本机请求未完成。');else res.end();}
  });
  server.requestTimeout=12000;
  let relay=null;
  const sockets=new Set();
  const listen=(server,port,host)=>new Promise((good,bad)=>{
    const failed=e=>{server.off('listening',ready);bad(e);};
    const ready=()=>{server.off('error',failed);good();};
    server.once('listening',ready);server.once('error',failed);server.listen(port,host);
  });
  const stopSockets=()=>{for(const socket of sockets)socket.destroy();sockets.clear();};
  try{
    await listen(server,0,'127.0.0.1');
    const appPort=server.address().port;
    authority=label+':'+(docker===true?DOCKER_PORT:appPort);
    if(docker===true){
      // Compose publishes only on the Docker host loopback. The raw TCP relay
      // leaves the loopback HTTP app and its Host/Origin/session checks intact.
      relay=createTCPServer(client=>{
        if(closed||sockets.size>=128){client.destroy();return;}
        const upstream=connectTCP(appPort,'127.0.0.1');
        for(const socket of [client,upstream]){
          sockets.add(socket);
          socket.setTimeout(60000,()=>socket.destroy());
          socket.on('error',()=>socket.destroy());
          socket.once('close',()=>{
            sockets.delete(socket);
            (socket===client?upstream:client).destroy();
          });
        }
        client.pipe(upstream);upstream.pipe(client);
      });
      await listen(relay,DOCKER_PORT,'0.0.0.0');
    }
    writeFileSync(htmlPath,`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; form-action http://${authority}/unlock; base-uri 'none'">
<title>打开本机数字分身</title><p>此入口限本机、只可使用一次。</p>
<form action="http://${authority}/unlock" method="post"><input type="hidden" name="code" value="${unlock}"><button>打开本机分身</button></form>`,{flag:'wx',mode:0o600});
  }catch(e){stopSockets();relay?.close();server.close();sqlite.close();throw e;}
  const ttl=setTimeout(cleanLink,600000);ttl.unref();
  wakePersonalMemory();
  wakePersonalVector();
  checks.wake();
  async function close(){
    if(closed)return;closed=true;clearTimeout(ttl);clearTimeout(timer);clearTimeout(memoryTimer);clearTimeout(vectorTimer);clearChange();clearReview();cleanLink();
    stopSockets();
    await Promise.allSettled([checks.close(),new Promise(ok=>server.close(ok)),relay?new Promise(ok=>relay.close(ok)):null,work,dialogueWork,ocrWork,vectorWork]);
    hybrid?.close();sqlite.close();
  }
  return {htmlPath,close};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    if(+process.versions.node.split('.')[0]<24)throw Error('需要 Node.js 24 或以上。');
    const args=process.argv.slice(2),dataDir=args.shift();
    const docker=args.length===1&&args[0]==='--docker';
    const restore=args.length===2&&args[0]==='--restore';
    if(!dataDir||(args.length&&!docker&&!restore))
      throw Error('用法：node start.mjs 本机资料目录 [--restore 备份文件]；容器内请用随包的 Compose 配置。');
    const local=await startLocal({dataDir,backup:restore?args[1]:undefined,docker,hybridOptions:localHybridOptions()});
    console.log(docker?'数字分身容器已启动。请从宿主机的数据目录打开一次性入口：'+local.htmlPath+'。':
      '数字分身仅在本机运行。打开文件：'+local.htmlPath+'。结束时按 Ctrl+C。');
    for(const event of ['SIGINT','SIGTERM'])process.once(event,()=>local.close().catch(()=>{process.exitCode=1;}));
  }catch(e){console.error('本机启动失败：'+(e?.code?'请核对文件权限、路径和入口是否可用。':e.message));process.exitCode=1;}
}
