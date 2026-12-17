import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {request} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {toNotes} from '../web/archive.js';
import {DatabaseSync} from 'node:sqlite';
import hosted from '../dist/server/index.js';

test('Cold CLI explains an invalid or missing backup without printing its contents or creating a DB',()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-standalone-diagnostic-'));
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const marker='ZZTESTONLY';
    const fixtures=[['bad text.json',Buffer.from(marker+'\n'),0o600,/完整的 UTF-8 JSON/u],
      ['bad bytes.json',Buffer.from([0x7b,0xff,0x7d]),0o600,/完整的 UTF-8 JSON/u],
      ['backup missing.json',null,0,/找不到备份文件/u],
      ['readable by other users.json',Buffer.from(marker),0o644,/无法安全读取备份/u]];
    const starter=join(root,'start.mjs');
    for(const [i,[name,payload,mode,expected]] of fixtures.entries()){
      const input=join(root,name),destination=join(root,'恢复 新库 '+i);
      if(payload){writeFileSync(input,payload,{mode});chmodSync(input,mode);}
      const run=spawnSync(process.execPath,[starter,destination,'--restore',input],{encoding:'utf8',timeout:5000});
      assert.equal(run.status,1);
      assert.match(run.stderr,expected);assert.doesNotMatch(run.stderr,new RegExp(marker,'u'));
      assert.equal(existsSync(join(destination,'twin.sqlite')),false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('Downloaded no-Docker app restores exact sources and processes only an explicit bounded archive grant without browser traffic',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-standalone-test-'));
  const source=new DatabaseSync(':memory:');
  let local;
  try{
    const owner='invented',origin='https://example.invalid';
    source.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db={prepare(q){return {bind(...v){return {first:async()=>source.prepare(q).get(...v),
      all:async()=>({results:source.prepare(q).all(...v)}),run:async()=>({meta:source.prepare(q).run(...v)})};}};}};
    const remote=async(path,p,authorized=true)=>hosted.fetch(new Request(origin+path,{
      headers:{...(authorized?{'oai-authenticated-user-id':owner}:{}),...(p?{'x-twin-request':'1','content-type':'application/json'}:{})},
      method:p?'POST':'GET',body:p?JSON.stringify(p):undefined}),{DB:db});
    const note={source:'offline-test',title:'合成示例',body:'订单通知 Worker 的最大重试次数为 3 次。\r\n合成资料保留空格。 '};
    const [before,after]=[note,{...note,body:note.body.replace('3 次','4 次')}];let latest;
    for(const p of [before,after]){
      const s=await (await remote('/api/suggest',p)).json();
      const result=await remote('/api/import',{...p,accepted_lines:[1],review_digest:s.review_digest});
      assert.equal(result.status,201);latest=(await result.json()).id;
    }
    const backup=join(root,'invented.json');
    writeFileSync(backup,await (await remote('/api/export')).text(),{mode:0o600});
    assert.equal((await remote('/backup/standalone.tar.gz',null,false)).status,401);
    const download=await remote('/backup/standalone.tar.gz');
    assert.equal(download.status,200);
    assert.match(download.headers.get('content-disposition'),/personal-cognitive-twin-local/u);
    const zip=join(root,'download.tar.gz'),extracted=join(root,'app');
    writeFileSync(zip,Buffer.from(await download.arrayBuffer()));mkdirSync(extracted);
    execFileSync('tar',['-xzf',zip,'-C',extracted]);
    const {startLocal}=await import(pathToFileURL(join(extracted,'start.mjs')).href);
    const state=join(root,'database');local=await startLocal({dataDir:state,backup});
    const originalMode=lstatSync(join(state,'twin.sqlite')).mode & 0o777;
    assert.equal(originalMode,0o600);assert.equal(lstatSync(local.htmlPath).mode & 0o777,0o600);
    let endpoint,cookie,access;
    function connect(path,{method='GET',body,headers={}}={}){
      return new Promise((yes,no)=>{
        const req=request({hostname:'127.0.0.1',port:endpoint.port,path,method,
          headers:{Host:endpoint.host,...(cookie?{Cookie:cookie}:{}),...headers}},res=>{
          const data=[];res.on('data',v=>data.push(v));res.on('end',()=>{
            const raw=Buffer.concat(data).toString();yes({status:res.statusCode,headers:res.headers,raw});
          });});
        req.on('error',no);req.end(body);
      });
    }
    function readEntry(path){
      const gate=readFileSync(path,'utf8');
      endpoint=new URL(/action="([^"]+)"/u.exec(gate)[1]);access=/name="code" value="([^"]+)"/u.exec(gate)[1];cookie=null;
    }
    const unlock=(code=access,extra={})=>connect('/unlock',{method:'POST',body:new URLSearchParams({code}).toString(),headers:{
      Origin:'null','Content-Type':'application/x-www-form-urlencoded',...extra}});
    async function authenticate(){
      const gate=await unlock();assert.equal(gate.status,200);cookie=gate.headers['set-cookie'][0].split(';')[0];
      assert.match(gate.headers['set-cookie'][0],/HttpOnly; SameSite=Strict/u);
    }
    readEntry(local.htmlPath);
    assert.equal((await connect('/api/graph',{headers:{'oai-authenticated-user-id':'spoofed'}})).status,401);
    assert.equal((await connect('/',{headers:{Host:'untrusted.invalid'}})).status,421);
    assert.equal((await unlock(access,{Origin:'https://untrusted.invalid'})).status,403);
    await authenticate();
    assert.equal(existsSync(local.htmlPath),false);
    assert.equal((await unlock()).status,403);
    const index=await connect('/');
    assert.match(index.raw,/个人认知数字分身/u);
    assert.match(index.raw,/<body data-personal="true">/u);
    assert.match(index.raw,/本机运行文件（WASM）/u);
    assert.match(index.raw,/id="local-offline-files" hidden/u);
    assert.match(index.headers['content-security-policy'],/connect-src 'self';/u);
    assert.doesNotMatch(index.headers['content-security-policy'],/https?:|frame-src/u);
    const engine=await connect('/local/engine.js');
    assert.equal(engine.status,200);
    assert.equal(engine.headers['cross-origin-resource-policy'],'same-origin');
    assert.match(engine.headers['content-security-policy'],/connect-src blob:;/u);
    assert.doesNotMatch(engine.headers['content-security-policy'],/https?:|'self'/u);
    assert.equal((await connect('/local/engine.js',{headers:{Origin:'https://untrusted.invalid'}})).status,403);
    for(const js of ['session.mjs','weights.mjs','dialogue.mjs','context.mjs','local-check.mjs'])
      assert.equal((await connect('/local/'+js)).status,200);
    assert.equal((await connect('/local/artifacts')).status,404);
    assert.equal((await connect('/api/export',{headers:{Origin:'https://untrusted.invalid'}})).status,403);
    const actual=JSON.parse((await connect('/api/source/'+latest,{headers:{'oai-authenticated-user-id':'untrusted'}})).raw);
    assert.equal(actual.body,after.body);assert.equal(actual.rev,2);
    const graph=JSON.parse((await connect('/api/graph?history=1')).raw);
    assert.deepEqual(graph.facts.map(x=>x.object),['4','3']);
    const write=(p,or=endpoint.origin)=>connect('/api/agent/chat',{method:'POST',headers:{
      Origin:or,'Content-Type':'application/json','X-Twin-Request':'1','Sec-Fetch-Site':'same-origin'},body:JSON.stringify(p)});
    const chat={id:crypto.randomUUID(),message:'本机新增一条虚构记录。',useModel:true,useContext:true};
    assert.equal((await write(chat,'https://untrusted.invalid')).status,403);
    const permit=(id,headers={})=>connect('/api/agent/local-permit',{method:'POST',headers:{
      Origin:endpoint.origin,'Content-Type':'application/json','X-Twin-Request':'1',...headers},body:JSON.stringify({id,confirmLocal:true})});
    assert.equal(JSON.parse((await permit(chat.id)).raw).allowed,false);
    assert.equal(JSON.parse((await write(chat)).raw).mode,'evidence');
    assert.equal(JSON.parse((await permit(chat.id)).raw).allowed,true);
    assert.equal((await permit(chat.id,{Origin:'https://untrusted.invalid'})).status,403);
    const personalStatement='我对芒果过敏。';
    const remembered=JSON.parse((await write({id:crypto.randomUUID(),message:personalStatement})).raw);
    assert.equal(remembered.personalMemory,true);
    await assert.rejects(startLocal({dataDir:state,backup}),/不会覆盖/u);
    await local.close();local=null;
    local=await startLocal({dataDir:state});
    readEntry(local.htmlPath);await authenticate();
    const read=await connect('/api/agent/state',{method:'POST',headers:{
      Origin:endpoint.origin,'Content-Type':'application/json','X-Twin-Request':'1'},body:'{}'});
    assert.equal(read.status,200);
    assert.deepEqual([JSON.parse(read.raw).turns.at(-1).user,JSON.parse(read.raw).offline,JSON.parse(read.raw).cloudStatus],[personalStatement,true,'offline-disabled']);
    const reminder=JSON.parse((await write({id:crypto.randomUUID(),message:'今天想吃芒果。'})).raw);
    assert.match(reminder.reply,/过敏信息/u);
    const citation=JSON.parse((await connect('/api/source/'+reminder.sources[0].id)).raw);
    assert.equal(citation.dialogue.user,personalStatement);
    const post=(path,p,origin=endpoint.origin,headers={})=>connect(path,{method:'POST',body:JSON.stringify(p),headers:{
      Origin:origin,'Content-Type':'application/json','X-Twin-Request':'1',...headers}});
    const archive=(p,or,headers)=>post('/api/learning/archives',p,or,headers);
    const json=r=>JSON.parse(r.raw);
    const fixture=async index=>(await toNotes({provider:'ChatGPT',id:'imagined-archive-'+index,title:'虚构档案 '+index,archived:true,
      created:'',branchKnown:true,messages:[{role:'user',branch:false,time:'',attachmentCount:0,
        text:'我已决定：实验仪器：选用虚构设备 '+index+'。'}]}))[0];
    const ids=[],notes=[];
    for(let n=0;n<10;n++){
      const note=await fixture(n);notes.push(note);
      const imported=await post('/api/import',note);assert.equal(imported.status,201);ids.push(json(imported).id);
    }
    const newJob=json(await archive({action:'start',ids:ids.slice(0,9),confirm:true})).job;
    const p={job:newJob.id,cursor:0,batches:2,confirm:true};
    assert.equal(json(await archive({action:'view'})).localProcessAvailable,true);
    const inspect=(sql,...args)=>{
      const observer=new DatabaseSync(join(state,'twin.sqlite'),{readOnly:true});
      try{return observer.prepare(sql).get(...args);}finally{observer.close();}
    };
    const cursor=()=>inspect("SELECT json_extract(body,'$.cursor') n FROM note_versions WHERE source_key='~archive-curation'").n;
    await delay(1100);
    assert.equal(cursor(),0);
    assert.equal((await archive({...p,action:'grant-local'},'https://untrusted.invalid')).status,403);
    assert.equal((await archive({...p,action:'grant-local',confirm:false})).status,400);
    assert.equal((await archive({...p,action:'grant-local',batches:3})).status,409);
    let grant=await archive({...p,action:'grant-local'});
    assert.equal(grant.status,200);
    const revoked=json(grant).lease;assert.equal(revoked.mode,'local-process');
    assert.doesNotMatch(grant.raw,/epoch/u);
    assert.equal((await archive({...p,action:'grant'})).status,409);
    assert.equal((await archive({...p,action:'step'})).status,409);
    assert.equal((await archive({...p,action:'continue-page',lease:revoked.id})).status,409);
    assert.equal((await archive({...p,action:'continue-local',lease:revoked.id,epoch:'forged'},endpoint.origin,{'x-twin-local-process':'1'})).status,404);
    assert.equal((await archive({action:'revoke',lease:revoked.id,confirm:true})).status,200);
    await delay(1150);assert.equal(cursor(),0);
    const issued=json(await archive({...p,action:'grant-local'})).lease;
    assert.notEqual(issued.id,revoked.id);
    assert.equal((await post('/api/governor/policy',{expected:0,enabled:false,confirm:true})).status,200);
    await delay(1150);assert.equal(cursor(),0);
    assert.equal((await post('/api/governor/policy',{expected:1,enabled:true,confirm:true})).status,200);
    assert.equal(json(await archive({action:'view'})).lease,null);

    const timed=json(await archive({...p,action:'grant-local'})).lease;
    assert.ok(Date.parse(timed.expiresAt)>Date.now()+115000&&Date.parse(timed.expiresAt)<=Date.now()+120000);
    // Move only this test DB's deadline into the past to exercise expiry without sleeping two minutes.
    const expiryDB=new DatabaseSync(join(state,'twin.sqlite'));
    try{expiryDB.prepare("UPDATE note_versions SET body=json_set(body,'$.expires',1) WHERE source_key='~archive-run-lease'").run();}
    finally{expiryDB.close();}
    await delay(1150);assert.equal(cursor(),0);
    assert.equal(json(await archive({action:'view'})).lease,null);

    const beforeRestart=json(await archive({...p,action:'grant-local'})).lease;
    assert.equal(beforeRestart.mode,'local-process');
    await local.close();local=null;
    local=await startLocal({dataDir:state});
    readEntry(local.htmlPath);await authenticate();
    await delay(1150);
    assert.equal(cursor(),0);
    assert.equal(json(await archive({action:'view'})).lease,null);

    const docNew=await toNotes({provider:'ChatGPT',id:'imagined-archive-3',title:'虚构档案 3',archived:true,created:'',
      branchKnown:true,messages:[{role:'user',branch:false,time:'',attachmentCount:0,text:'我已决定：实验仪器：选用更新的虚构设备。'}]});
    const replaced=await post('/api/import',docNew[0]);assert.equal(replaced.status,201);
    const fresh=json(await archive({...p,action:'grant-local'})).lease;
    assert.notEqual(fresh.id,beforeRestart.id);
    // No browser requests from this point until the DB has advanced two independent batches.
    for(let n=0;n<35&&cursor()<8;n++)await delay(100);
    assert.equal(cursor(),8);
    await delay(1100);assert.equal(cursor(),8);
    const info=json(await archive({action:'view'}));
    assert.equal(info.job.skipped,1);assert.equal(info.job.withCandidates,7);assert.equal(info.lease,null);
    const pending=json(await post('/api/learning/inbox',{}));
    assert.deepEqual(new Set(pending.items.map(row=>row.source)),new Set(ids.slice(0,8).filter((_,i)=>i!==3)));
    assert.ok(pending.items.every(x=>x.origin==='archive'));
    assert.deepEqual(json(await post('/api/governor/state',{})).profile,[]);
    assert.ok(json(await connect('/api/export')).records.every(r=>r.source_key!=='~archive-run-lease'));

    const hostedNote=await remote('/api/import',notes[0]);assert.equal(hostedNote.status,201);
    const hostedJob=(await (await remote('/api/learning/archives',{action:'start',ids:[(await hostedNote.json()).id],confirm:true})).json()).job;
    const deny={...p,job:hostedJob.id,action:'grant-local'};
    assert.equal((await remote('/api/learning/archives',deny)).status,404);
    assert.equal((await remote('/api/learning/archives',{...deny,action:'continue-local'})).status,404);
    assert.equal((await (await remote('/api/learning/archives',{action:'view'})).json()).localProcessAvailable,undefined);
  }finally{if(local)await local.close();source.close();rmSync(root,{recursive:true,force:true});}
});

test('Packaged Node process does one explicit pending decision check without client requests; receipt cannot survive revoke, pause or restart',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-standalone-change-'));
  const state=join(root,'state'),path='/api/learning/local-check';
  let child,endpoint,cookie,requests=0;
  async function stop(){
    if(!child)return;
    const shutting=child;child=null;
    if(shutting.exitCode===null&&shutting.signalCode===null){
      const exited=once(shutting,'exit');shutting.kill();await exited;
    }
  }
  function call(path,p,{method='POST',origin=endpoint.origin,auth=true,extra={}}={}){
    requests++;
    const body=typeof p==='string'?p:JSON.stringify(p);
    return new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port:endpoint.port,method,path,headers:{
        Host:endpoint.host,Origin:origin,...(auth?{Cookie:cookie}:{}),
        'Content-Type':'application/json','X-Twin-Request':'1',...extra}},res=>{
        const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>{
          const raw=Buffer.concat(chunks).toString();
          let json;try{json=JSON.parse(raw);}catch{}
          resolve({status:res.statusCode,raw,json,headers:res.headers});
        });
      });
      req.on('error',reject);req.end(body);
    });
  }
  async function launch(){
    child=spawn(process.execPath,[join(root,'start.mjs'),state],{stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    const entry=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Packaged startup timed out: '+stderr)),5000);
      timer.unref();
      child.stderr.on('data',b=>{stderr+=b;});
      child.once('error',e=>{clearTimeout(timer);reject(e);});
      child.once('exit',()=>{clearTimeout(timer);reject(Error('Packaged process ended: '+stderr));});
      child.stdout.on('data',b=>{
        stdout+=b;const match=/打开文件：(.+?)。结束时/u.exec(stdout);
        if(match){clearTimeout(timer);resolve(match[1]);}
      });
    });
    const gate=readFileSync(entry,'utf8');
    endpoint=new URL(/action="([^"]+)"/u.exec(gate)[1]);
    const code=/name="code" value="([^"]+)"/u.exec(gate)[1];
    const r=await call('/unlock',new URLSearchParams({code}).toString(),{origin:'null',auth:false,extra:{'Content-Type':'application/x-www-form-urlencoded'}});
    assert.equal(r.status,200);cookie=r.headers['set-cookie'][0].split(';')[0];
  }
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    await launch();
    const fresh=await call('/api/agent/state',{});
    assert.deepEqual([fresh.json.offline,fresh.json.cloudStatus,fresh.json.turns],[true,'offline-disabled',[]]);
    const cold=await call('/api/agent/chat',{id:crypto.randomUUID(),message:'虚构初始化时没有模型。',useModel:true,useContext:true});
    assert.equal(cold.json.mode,'evidence');
    assert.match(cold.json.reply,/已记录/u);
    const job=p=>call(path,p),view=async()=>(await job({action:'view'})).json;
    const grant=async(revision)=>(await job({action:'grant',expected:revision,confirm:true})).json;
    assert.equal((await call(path,{action:'view'},{auth:false})).status,401);
    assert.equal((await call(path,{action:'grant',expected:0,confirm:true},{origin:'https://other.invalid'})).status,403);
    assert.equal((await job({action:'run',expected:0,confirm:true})).status,400);
    assert.equal((await job({action:'grant',expected:0,confirm:true,epoch:'bogus'})).status,400);
    assert.equal((await job({action:'grant',expected:0,confirm:false})).status,400);
    assert.equal((await job({action:'grant',expected:99,confirm:true})).status,409);
    const hostedProbe=await hosted.fetch(new Request('https://example.invalid'+path,{
      method:'POST',headers:{'oai-authenticated-user-id':'invented','content-type':'application/json','x-twin-request':'1'},
      body:JSON.stringify({action:'grant',expected:0,confirm:true})
    }),{DB:{prepare(){throw Error('Hosted denial must precede any lookup');}}});
    assert.equal(hostedProbe.status,404);

    const send=async message=>(await call('/api/agent/chat',{id:crypto.randomUUID(),message})).json.id;
    const before=await send('我已决定：练琴安排：星期二。');
    assert.ok((await call('/api/twin/confirm',{source:before,line:2,topic:'练琴安排',expected:0,confirm:true})).json.saved);
    const later=await send('我正在考虑：练琴安排：星期四。');
    await send('我已决定：练琴地点：一号教室。');
    const pause=(expected,enabled)=>call('/api/governor/policy',{expected,enabled,confirm:true});
    const snapshot=()=>{
      const db=new DatabaseSync(join(state,'twin.sqlite'),{readOnly:true});
      try{return db.prepare('SELECT * FROM note_versions ORDER BY id').all();}finally{db.close();}
    };
    const seeded=snapshot();
    await delay(1650);
    assert.deepEqual(await view(),{state:'idle',revision:0});
    const queued=await grant(0);assert.equal(queued.state,'queued');assert.doesNotMatch(JSON.stringify(queued),/epoch|星期|练琴/u);
    assert.equal((await job({action:'grant',expected:0,confirm:true})).status,409);
    assert.equal((await job({action:'revoke',id:queued.id,confirm:true})).status,200);
    await delay(1650);assert.deepEqual(await view(),{state:'idle',revision:0});
    assert.deepEqual(snapshot(),seeded);
    await grant(0);
    assert.equal((await pause(0,false)).status,200);
    assert.equal((await pause(1,true)).status,200);
    await delay(1650);
    assert.deepEqual(await view(),{state:'idle',revision:2});
    await grant(2);await stop();await launch();
    await delay(1650);
    assert.deepEqual(await view(),{state:'idle',revision:2});
    const issued=await grant(2),noNewRequests=requests,stored=snapshot();
    await delay(1750);assert.equal(requests,noNewRequests);
    assert.deepEqual(snapshot(),stored);
    // Hide the synthetic result using a separate test-only DB transaction
    // before the first HTTP receipt read, ruling out an on-demand calculation.
    const mutator=new DatabaseSync(join(state,'twin.sqlite'));
    try{mutator.prepare('DELETE FROM note_versions WHERE source_key=?').run('~learn-'+later);}
    finally{mutator.close();}
    const receipt=await view();
    assert.deepEqual(receipt,{state:'complete',id:issued.id,differences:1,revision:2});
    assert.ok((await call('/api/learning/inbox',{})).json.items.every(x=>!x.changes));
    assert.equal((await job({action:'revoke',id:issued.id,confirm:true})).status,200);
    assert.deepEqual(await view(),{state:'idle',revision:2});
    const unrelated=await grant(2);await delay(1650);
    assert.deepEqual(await view(),{state:'complete',id:unrelated.id,differences:0,revision:2});
    assert.equal((await pause(2,false)).status,200);
    assert.deepEqual(await view(),{state:'paused'});
    assert.equal((await pause(3,true)).status,200);
    assert.deepEqual(await view(),{state:'idle',revision:4});
    assert.deepEqual((await call('/api/twin/history',{})).json.entries.map(x=>x.value),['星期二']);
  }finally{await stop();rmSync(root,{recursive:true,force:true});}
});

test('Extracted standalone runs two read-only checks only inside the explicit process window',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-standalone-window-')),dir=join(root,'data');
  const path='/api/learning/local-check', pending=new Map();
  let ms=Date.UTC(2026,0,1,0,0,0),serial=0,endpoint,cookie,local,requests=0;
  const clock={now:()=>ms,set(fn,d){const key=++serial;pending.set(key,{fn,at:ms+d});return key;},clear:key=>pending.delete(key)};
  const next=()=>[...pending.values()].map(e=>e.at);
  async function advance(d){
    ms+=d;
    for(const [key,e] of pending)if(e.at<=ms){pending.delete(key);e.fn();}
    await new Promise(resolve=>setImmediate(resolve));
  }
  function call(route,p,unlock=false){
    requests++;
    const body=JSON.stringify(p);
    return new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port:endpoint.port,path:route,method:'POST',headers:{
        Host:endpoint.host,Origin:unlock?'null':endpoint.origin,...(unlock?{}:{Cookie:cookie}),
        'Content-Type':unlock?'application/x-www-form-urlencoded':'application/json','X-Twin-Request':'1'}},res=>{
        const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>{
          const raw=Buffer.concat(chunks).toString();let json;
          try{json=JSON.parse(raw);}catch{}
          resolve({code:res.statusCode,json,headers:res.headers});});
      });
      req.on('error',reject);
      req.end(unlock?new URLSearchParams(p).toString():body);
    });
  }
  const job=p=>call(path,p);
  const view=async()=>(await job({action:'view'})).json;
  const grant=async(expected)=>(await job({action:'grant-window',expected,confirm:true})).json;
  const send=async message=>(await call('/api/agent/chat',{id:crypto.randomUUID(),message})).json.id;
  const policy=(expected,enabled)=>call('/api/governor/policy',{expected,enabled,confirm:true});
  const rawStore=(readOnly,fn)=>{
    const sqlite=new DatabaseSync(join(dir,'twin.sqlite'),{readOnly});
    try{return fn(sqlite);}finally{sqlite.close();}
  };
  const snapshot=()=>rawStore(true,db=>db.prepare('SELECT * FROM note_versions ORDER BY id').all());
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    async function launch(){
      local=await startLocal({dataDir:dir,changeClock:clock});
      const gate=readFileSync(local.htmlPath,'utf8');
      endpoint=new URL(/action="([^"]+)"/u.exec(gate)[1]);
      const code=/name="code" value="([^"]+)"/u.exec(gate)[1];
      const unlock=await call('/unlock',{code},true);assert.equal(unlock.code,200);
      cookie=unlock.headers['set-cookie'][0].split(';')[0];
    }
    await launch();
    assert.deepEqual(next(),[]);
    const old=await send('我已决定：模拟练琴：星期二。');
    assert.equal((await call('/api/twin/confirm',{source:old,line:2,topic:'模拟练琴',expected:0,confirm:true})).json.saved,true);
    const alternative=await send('我在考虑：模拟练琴：星期四。');
    const seeded=snapshot();
    assert.equal((await job({action:'grant-window',expected:0,confirm:false})).code,400);
    assert.equal((await job({action:'grant-window',expected:0,confirm:true,intervalMs:1})).code,400);
    assert.equal((await job({action:'grant-window',expected:1,confirm:true})).code,409);
    const start=ms, first=await grant(0);
    assert.deepEqual(first,{state:'queued',id:first.id,limit:2,checks:[],nextAt:start+1500,expiresAt:start+420000,revision:0});
    assert.equal((await job({action:'grant',expected:0,confirm:true})).code,409);
    const quiet=requests;
    await advance(1499);assert.deepEqual(next(),[start+1500]);
    await advance(1);assert.deepEqual(next(),[start+301500]);assert.deepEqual(snapshot(),seeded);
    rawStore(false,db=>db.prepare('DELETE FROM note_versions WHERE source_key=?').run('~learn-'+alternative));
    const afterFixtureEdit=snapshot();
    await advance(299999);assert.deepEqual(next(),[start+301500]);
    await advance(1);assert.deepEqual(next(),[]);
    assert.equal(requests,quiet);assert.deepEqual(snapshot(),afterFixtureEdit);
    assert.deepEqual(await view(),{state:'complete',id:first.id,limit:2,checks:[
      {at:start+1500,differences:1},{at:start+301500,differences:0}
    ],revision:0});
    await advance(600000);assert.deepEqual(await view(),{state:'idle',revision:0});

    const stopped=await grant(0);
    await advance(1500);assert.equal((await view()).checks.length,1);
    assert.equal((await job({action:'revoke',id:stopped.id,confirm:true})).code,200);
    assert.deepEqual(next(),[]);
    await advance(300000);assert.deepEqual(await view(),{state:'idle',revision:0});
    await grant(0);await advance(1500);
    assert.equal((await policy(0,false)).code,200);assert.deepEqual(next(),[]);
    assert.deepEqual(await view(),{state:'paused'});
    assert.equal((await policy(1,true)).code,200);
    await advance(300000);assert.deepEqual(await view(),{state:'idle',revision:2});

    await grant(2);await advance(1500);await local.close();local=null;
    assert.deepEqual(next(),[]);await launch();await advance(300000);
    assert.deepEqual(await view(),{state:'idle',revision:2});

    const expired=await grant(2), expirySnapshot=snapshot();
    await advance(1500);
    assert.deepEqual(next(),[expired.nextAt+300000]);
    await advance(420000);
    assert.deepEqual(await view(),{state:'idle',revision:2});assert.deepEqual(next(),[]);
    assert.deepEqual(snapshot(),expirySnapshot);
    // A short delivery delay can leave insufficient time for the fixed gap;
    // it must not collapse the spacing into two catch-up runs.
    await grant(2);await advance(120001);
    const partial=await view();
    assert.equal(partial.state,'expired');assert.equal(partial.checks.length,1);assert.deepEqual(next(),[]);
  }finally{if(local)await local.close();rmSync(root,{recursive:true,force:true});}
});

test('Downloaded package curates only one or two explicitly authorized dialogues, independently skipping revoke or changes',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-local-review-')),dataDir=join(root,'data');
  const callbacks=new Map(),endpointClock={at:Date.now(),id:0};
  const clock={now:()=>endpointClock.at,set(f,n){const id=++endpointClock.id;callbacks.set(id,{f,at:endpointClock.at+n});return id;},
    clear:id=>callbacks.delete(id)};
  let local,endpoint,cookie,requests=0;
  const route='/api/agent/local-review-window',agent='/api/agent/review',manager='/api/governor/consultation';
  function ask(path,p={},opts={}){
    requests++;
    return new Promise((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port:endpoint.port,path,method:opts.method??'POST',agent:false,headers:{
        Host:endpoint.host,Origin:opts.unlock?'null':endpoint.origin,
        'Content-Type':opts.unlock?'application/x-www-form-urlencoded':'application/json','X-Twin-Request':'1',
        ...(cookie&&!opts.anonymous?{Cookie:cookie}:{})
      }},res=>{
        const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>{
          const body=Buffer.concat(chunks).toString();
          let json;try{json=JSON.parse(body);}catch{}
          resolve({code:res.statusCode,json,headers:res.headers,body});
        });
      });
      req.on('error',reject);req.end(opts.method==='GET'?undefined:opts.unlock?new URLSearchParams({code:p.code}).toString():JSON.stringify(p));
    });
  }
  const p=async(path,body,expect=200,opts={})=>{
    const r=await ask(path,body,opts);assert.equal(r.code,expect,`${path} ${r.code} ${r.body.slice(0,300)}`);return r.json;
  };
  async function launch(){
    local=await startLocal({dataDir,changeClock:clock});
    const gate=readFileSync(local.htmlPath,'utf8');
    endpoint=new URL(/action="([^"]+)"/u.exec(gate)[1]);cookie='';
    const answer=await ask('/unlock',{code:/name="code" value="([^"]+)"/u.exec(gate)[1]},{unlock:true});
    assert.equal(answer.code,200);cookie=answer.headers['set-cookie'][0].split(';')[0];
  }
  const inDB=fn=>{
    const db=new DatabaseSync(join(dataDir,'twin.sqlite'),{readOnly:true});
    try{return fn(db);}finally{db.close();}
  };
  async function advance(ms,done){
    const count=requests;endpointClock.at+=ms;
    for(const [id,cb] of callbacks)if(cb.at<=endpointClock.at){callbacks.delete(id);cb.f();}
    if(done){
      const until=performance.now()+3000;
      while(!done()&&performance.now()<until)await delay(15);
      assert.equal(done(),true);
    }else await delay(100);
    assert.equal(requests,count,'no browser or owner requests while timer runs');
  }
  const status=(t,op='view',conf=op!=='view',expect=200)=>p(route,{...t.job,action:op,confirm:conf},expect);
  const progress=t=>inDB(db=>JSON.parse(db.prepare("SELECT body FROM note_versions WHERE source_key=? AND owner='local-owner'")
    .get('~trace-dialogue-review-'+t.job.turn)?.body??'null'));
  const startLocal=(await (async()=>{
    mkdirSync(join(root,'package'));execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',join(root,'package')]);
    return import(pathToFileURL(join(root,'package','start.mjs')).href);
  })()).startLocal;
  const start=async topic=>{
    const original={id:crypto.randomUUID(),message:'  '+topic+'  ',useModel:true,useContext:true};
    const turn=await p('/api/agent/chat',original);assert.notEqual(turn.mode,'model');
    assert.match(turn.reply,/没有找到相关资料/u);
    const checkpoint=(await p(agent,{turn:turn.id,action:'prepare',confirm:true})).review;
    assert.equal(checkpoint.state,'checkpoint');
    return {original,reply:turn.reply,job:{turn:turn.id,run:checkpoint.id}};
  };
  try{
    await launch();
    const a=await start('虚构银桥水位'),b=await start('虚构紫桥风向');
    const doc={source:'silver-synthetic',title:'模拟测站记录',body:'模拟背景。\r\n虚构银桥水位在东岸获取。  ',raw_only:true};
    await p('/api/import',{...doc,body:'模拟旧稿。'},201);
    const latest=await p('/api/import',doc,201);assert.equal(latest.revision,2);
    await p('/api/import',{...doc,source:'purple-synthetic',body:'虚构紫桥风向在西岸获取。'},201);
    assert.equal((await p(route,{...a.job,action:'view'},401,{anonymous:true})),undefined);
    await p(route,{...a.job,action:'grant',confirm:true,useModel:true},400);
    await status(a,'grant',false,400);
    const valid=await status(a,'grant');assert.equal(valid.state,'queued');assert.equal(valid.expiresAt,endpointClock.at+25000);
    assert.deepEqual(await status(a,'grant'),valid,'repeat should not extend authorization');
    await status(b,'grant',true,409);
    const other={job:{...a.job,run:crypto.randomUUID()}};
    assert.deepEqual(await status(other),{state:'idle'});
    assert.deepEqual(await status(other,'revoke'),{state:'idle'});
    await advance(4500,()=>progress(a)?.state==='proposed');
    assert.equal(progress(b).state,'checkpoint');
    assert.deepEqual(await status(a),{state:'complete'});
    const waiting=(await p(agent,{...a.job,action:'view'})).review;
    assert.deepEqual([waiting.id,waiting.state,waiting.refs],[a.job.run,'proposed',[]]);
    const curatorView=(await p(manager,{...a.job,action:'view'})).review;
    assert.deepEqual(curatorView.refs,[{source:latest.id,line:2,author:'note',version:2}]);
    assert.equal((await p('/api/source/'+latest.id,{},200,{method:'GET'})).body,doc.body);
    await p(agent,{...a.job,action:'resume',confirm:true},409);
    assert.deepEqual((await p('/api/governor/state',{})).profile,[]);
    assert.deepEqual((await p('/api/graph',{},200,{method:'GET'})).facts,[]);
    await local.close();await launch();
    assert.deepEqual(await status(a),{state:'idle'});
    assert.equal((await p(agent,{...a.job,action:'view'})).review.state,'proposed');
    const chat=(await p('/api/agent/state',{})).turns.find(t=>t.id===a.job.turn);
    assert.deepEqual([chat.user,chat.reply],[a.original.message,a.reply]);
    // Production behavior after the owner explicitly approves.
    assert.equal((await p(manager,{...a.job,action:'decide',confirm:true,decision:'approve'})).review.state,'approved');
    assert.deepEqual((await p(agent,{...a.job,action:'resume',confirm:true})).review.refs,curatorView.refs);
    await status(b,'grant');assert.deepEqual(await status(b,'revoke'),{state:'revoked'});
    await advance(4500);assert.equal(progress(b).state,'checkpoint');
    await status(b,'grant');await advance(26000);assert.equal(progress(b).state,'checkpoint');
    assert.deepEqual(await status(b),{state:'idle'});
    await status(b,'grant');await local.close();await launch();await advance(4500);
    assert.equal(progress(b).state,'checkpoint');assert.deepEqual(await status(b),{state:'idle'});
    const originalRun=b.job.run;
    await status(b,'grant');await p('/api/governor/policy',{enabled:false,expected:0,confirm:true});
    await advance(4500);assert.equal(progress(b).state,'checkpoint');
    assert.deepEqual(await status(b),{state:'paused'});
    await p('/api/governor/policy',{enabled:true,expected:1,confirm:true});
    await status(b,'grant',true,409);
    b.job.run=(await p(agent,{turn:b.job.turn,action:'prepare',confirm:true})).review.id;
    assert.notEqual(b.job.run,originalRun);
    await status(b,'grant');await advance(4500,()=>progress(b)?.state==='proposed');
    assert.equal(progress(b).id,b.job.run);
    const [,t]=inDB(db=>db.prepare("SELECT body,rev FROM note_versions WHERE owner='local-owner' AND source_key=? ORDER BY rev")
      .all('~dialogue-'+b.original.id));
    assert.equal(t.rev,2);assert.ok(t.body.startsWith('[你的原话]\n'+b.original.message));
    assert.equal(inDB(db=>db.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE source_key LIKE '~trace-dialogue-review-%'").get().n),2);
    const group=(x,y,confirm=true,code=200)=>p(route,{action:'grant',confirm,jobs:[x.job,y.job]},code);
    const pair=async(prefix)=>{
      const x=await start(prefix+'栈桥温度'),y=await start(prefix+'浅滩潮线');
      x.ref=await p('/api/import',{source:x.original.id,title:'合成记录甲',body:'\n'+x.original.message.trim()+'：上午采样。',raw_only:true},201);
      y.ref=await p('/api/import',{source:y.original.id,title:'合成记录乙',body:'\n'+y.original.message.trim()+'：下午复核。',raw_only:true},201);
      return [x,y];
    };
    const [g1,g2]=await pair('虚构两轮');
    const outsider=await start('虚构未选潮汐站');
    await group(g1,g1,true,400);await group(g1,g2,false,400);
    await group(g1,{job:{...g2.job,run:crypto.randomUUID()}},true,409);
    assert.deepEqual(await status(g1),{state:'idle'});
    const granted=await group(g1,g2);
    assert.deepEqual(granted,{state:'queued',expiresAt:endpointClock.at+25000,jobs:[g1.job,g2.job]});
    assert.deepEqual(await group(g1,g2),granted);
    await status(outsider,'grant',true,409);
    await advance(4500,()=>[g1,g2].every(g=>progress(g)?.state==='proposed'));
    for(const g of [g1,g2]){
      assert.deepEqual(await status(g),{state:'complete'});
      const r=(await p(manager,{...g.job,action:'view'})).review;
      assert.deepEqual(r.refs,[{source:g.ref.id,line:2,author:'note',version:1}]);
      await p(agent,{...g.job,action:'resume',confirm:true},409);
    }
    assert.equal(progress(outsider).state,'checkpoint');
    const [victim,remaining]=await pair('虚构独立撤销');
    await group(victim,remaining);
    assert.deepEqual(await status(victim,'revoke'),{state:'revoked'});
    assert.deepEqual(await status(victim),{state:'revoked'});
    await group(victim,remaining,true,409);
    await advance(4500,()=>progress(remaining)?.state==='proposed');
    assert.equal(progress(victim).state,'checkpoint');
    const [changed,stable]=await pair('虚构换追查');
    await group(changed,stable);
    const obsolete=changed.job.run;
    await p(agent,{...changed.job,action:'discard',confirm:true});
    changed.job.run=(await p(agent,{turn:changed.job.turn,action:'prepare',confirm:true})).review.id;
    assert.notEqual(changed.job.run,obsolete);
    await advance(4500,()=>progress(stable)?.state==='proposed');
    assert.deepEqual([progress(changed).id,progress(changed).state],[changed.job.run,'checkpoint']);
    assert.deepEqual(await status({job:{turn:changed.job.turn,run:obsolete}}),{state:'stopped'});
    const [restart1,restart2]=await pair('虚构重启');
    await group(restart1,restart2);await local.close();await launch();await advance(4500);
    for(const g of [restart1,restart2]){
      assert.equal(progress(g).state,'checkpoint');assert.deepEqual(await status(g),{state:'idle'});
    }
    await group(restart1,restart2);
    await p('/api/governor/policy',{enabled:false,expected:2,confirm:true});
    await advance(4500);
    for(const g of [restart1,restart2]){
      assert.equal(progress(g).state,'checkpoint');assert.deepEqual(await status(g),{state:'paused'});
    }
    await p('/api/governor/policy',{enabled:true,expected:3,confirm:true});
    assert.deepEqual((await p('/api/governor/state',{})).profile,[]);
    assert.deepEqual((await p('/api/graph',{},200,{method:'GET'})).facts,[]);

  }finally{if(local)await local.close();rmSync(root,{recursive:true,force:true});}
});

test('Private backup restores selected and edited archive branches without restoring a grant or reopening settled evidence',async()=>{
  const {localArchivePreview,uploadSelectedArchive}=await import('../web/archive.js');
  const {archiveRecords}=await import('../web/archive-format.mjs');
  const root=mkdtempSync(join(tmpdir(),'twin-private-portability-')), sql=new DatabaseSync(':memory:');
  let local;
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db={prepare(q){return {bind(...v){return {first:async()=>sql.prepare(q).get(...v),
      all:async()=>({results:sql.prepare(q).all(...v)}),run:async()=>({meta:sql.prepare(q).run(...v)})};}};}};
    const remote=(path,p)=>hosted.fetch(new Request('https://portability.invalid'+path,{
      headers:{'oai-authenticated-user-id':'owner-synthetic',...(p?{'x-twin-request':'1','content-type':'application/json'}:{})},
      method:p?'POST':'GET',body:p?JSON.stringify(p):undefined}),{DB:db,OPENAI_API_KEY:'FAKE_ONLY_NOT_EXPORTED_X0'});
    const site=async(path,p,code=200)=>{const r=await remote(path,p);const j=await r.json();assert.equal(r.status,code,JSON.stringify(j));return j;};
    const current='我确认：模拟复盘日：星期四。　',old='我确认：模拟复盘日：星期三。';
    const pending='我偏好：模拟记录：纸笔。',dismissed='我偏好：模拟书架：橙色。';
    const entry=(id,selected,branch)=>({id,title:'模拟归档 '+id,is_archived:true,current_node:'b',mapping:{
      root:{parent:null},a:{parent:'root',message:{author:{role:'user'},create_time:1700000000,content:{parts:[branch]}}},
      b:{parent:'root',message:{author:{role:'user'},create_time:1700000001,content:{parts:[selected]}}}
    }});
    async function ingest(chats){
      const preview=await localArchivePreview([new File([JSON.stringify(chats)],'conversations-001.json')]);
      const records=[];
      const receipt=await uploadSelectedArchive(preview.chats,{acknowledged:new Map(),send:async note=>{
        const saved=await site('/api/import',note,201);records.push({...saved,body:note.body});return saved;
      }});
      assert.equal(receipt.status,'complete');return records;
    }
    const [archive]=await ingest([entry('audited',[current,pending,dismissed].join('\r\n'),old)]);
    const branches=archiveRecords(archive.body);
    const main=branches.find(x=>x.branch==='selected'), before=branches.find(x=>x.branch!=='selected');
    assert.equal(main.text,[current,pending,dismissed].join('\r\n'));assert.equal(before.text,old);
    const route='/api/learning/archives',inbox='/api/learning/inbox',tw='/api/twin/', graph='/api/graph?history=1';
    const create=ids=>site(route,{action:'start',ids,confirm:true});
    let job=(await create([archive.id])).job;
    await site(route,{action:'step',job:job.id,cursor:0,confirm:true});
    await site(route,{action:'close',job:job.id,confirm:true});
    const approval={source:archive.id,line:main.line,topic:'模拟复盘日',expected:0,confirm:true};
    assert.equal((await site(tw+'confirm',approval)).saved,true);
    await site('/api/learning/dismiss',{source:archive.id,line:main.line+2,hidden:true,confirm:true});
    const [obsolete,queued]=await ingest([entry('changing','我偏好：虚构试验布置：旧版本。','初稿'),entry('later','我偏好：独立待处理：蓝色。','不入画像的旧稿')]);
    job=(await create([obsolete.id,queued.id])).job;
    const grant=(await site(route,{action:'grant',job:job.id,cursor:0,batches:1,confirm:true})).lease;
    const [replacement]=await ingest([entry('changing','我偏好：虚构试验布置：新版本。','初稿')]);
    assert.equal(replacement.revision,2);
    const sourceSummary=await site(inbox,{});
    const hiddenSummary=await site(inbox,{hidden:true});
    assert.deepEqual(sourceSummary.items.map(x=>[x.source,x.line,x.quote]),[[archive.id,main.line+1,pending]]);
    assert.deepEqual(hiddenSummary.items.map(x=>[x.source,x.line,x.quote]),[[archive.id,main.line+2,dismissed]]);
    const originalGraph=await site(graph);
    assert.deepEqual(originalGraph.facts.map(x=>[x.version_id,x.line_no,x.object]),[[archive.id,main.line,'星期四']]);
    const raw=await (await remote('/api/export')).text();
    assert.doesNotMatch(raw,new RegExp(grant.id+'|FAKE_ONLY_NOT_EXPORTED_X0|archive-run-lease','u'));
    const archivePath=join(root,'backup.json'),packagePath=join(root,'package.tgz'),expanded=join(root,'bundle');
    writeFileSync(archivePath,raw,{mode:0o600});
    const download=await remote('/backup/standalone.tar.gz');assert.equal(download.status,200);
    writeFileSync(packagePath,Buffer.from(await download.arrayBuffer()));mkdirSync(expanded);
    execFileSync('tar',['-xzf',packagePath,'-C',expanded]);
    const {startLocal}=await import(pathToFileURL(join(expanded,'start.mjs')).href);
    const state=join(root,'empty');local=await startLocal({dataDir:state,backup:archivePath});
    const gate=readFileSync(local.htmlPath,'utf8'), base=new URL(/action="([^"]+)"/u.exec(gate)[1]);
    const send=(path,body,headers={})=>new Promise((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port:base.port,path,method:body===undefined?'GET':'POST',
        headers:{Host:base.host,...headers}},res=>{
        const chunks=[];res.on('data',chunk=>chunks.push(chunk));
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));
      });
      req.on('error',reject);req.end(body);
    });
    const unlock=await send(base.pathname,new URLSearchParams({code:/name="code" value="([^"]+)"/u.exec(gate)[1]}).toString(),
      {Origin:'null','Content-Type':'application/x-www-form-urlencoded'});
    assert.equal(unlock.status,200);
    const Cookie=unlock.headers['set-cookie'][0].split(';')[0];
    const ask=async(path,p,code=200)=>{
      const r=await send(path,p?JSON.stringify(p):undefined,{Cookie,Origin:base.origin,
        ...(p?{'X-Twin-Request':'1','Content-Type':'application/json'}:{})});
      const j=JSON.parse(r.body);assert.equal(r.status,code,JSON.stringify(j));return j;
    };
    assert.equal((await ask('/api/source/'+archive.id)).body,archive.body);
    assert.deepEqual(await ask(graph),originalGraph);
    assert.deepEqual((await ask(inbox,{})).items,sourceSummary.items);
    assert.deepEqual((await ask(inbox,{hidden:true})).items,hiddenSummary.items);
    const history=await ask(tw+'history',{topic:approval.topic});
    assert.equal(history.entries.length,1);
    assert.equal(history.entries[0].value,'星期四');
    const restored=await ask(route,{action:'view'});assert.equal(restored.lease,null);
    assert.equal(restored.job.cursor,0);assert.equal(restored.job.id,job.id);
    await ask(route,{action:'continue-page',lease:grant.id,job:job.id,cursor:0,confirm:true},409);
    const stepped=await ask(route,{action:'step',job:job.id,cursor:0,confirm:true});
    assert.deepEqual([stepped.job.cursor,stepped.job.skipped,stepped.job.withCandidates],[2,1,1]);
    assert.deepEqual((await ask(inbox,{})).items.map(x=>x.source).sort((a,b)=>a-b),[archive.id,queued.id]);
    assert.deepEqual(await ask(graph),originalGraph);
    assert.deepEqual(await site(inbox,{}),sourceSummary);
    assert.equal((await site(route,{action:'view'})).job.cursor,0);
  }finally{await local?.close();sql.close();rmSync(root,{recursive:true,force:true});}
});
