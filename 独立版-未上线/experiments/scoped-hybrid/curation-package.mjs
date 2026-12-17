import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const root=mkdtempSync(join(tmpdir(),'twin-curation-package-')),artifact=join(root,'app');
mkdirSync(artifact);
let app;
try{
  execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',artifact]);
  const {startLocal}=await import(pathToFileURL(join(artifact,'start.mjs')).href);
  app=await startLocal({dataDir:join(root,'data')});
  const html=readFileSync(app.htmlPath,'utf8'),at=new URL(/action="([^"]+)"/u.exec(html)[1]),unlock=/name="code" value="([^"]+)"/u.exec(html)[1];
  let cookie;
  function post(path,body,form=false){
    return new Promise((resolve,reject)=>{
      const r=request({hostname:'127.0.0.1',port:at.port,path,method:'POST',headers:{Host:at.host,Origin:form?'null':at.origin,
        ...(cookie?{Cookie:cookie}:{}),'Content-Type':form?'application/x-www-form-urlencoded':'application/json','X-Twin-Request':'1'}},res=>{
        res.setEncoding('utf8');let raw='';res.on('data',d=>raw+=d);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,raw}));
      });
      r.on('error',reject);r.setTimeout(10000,()=>r.destroy(new Error('local test timeout')));r.end(form?new URLSearchParams(body).toString():JSON.stringify(body));
    });
  }
  const api='/api/scoped-knowledge';
  assert.equal((await post(api,{action:'list-spaces'})).status,401);
  const opened=await post('/unlock',{code:unlock},true);assert.equal(opened.status,200);cookie=opened.headers['set-cookie'][0].split(';')[0];
  const step=async(action,p={},expected=200)=>{
    const r=await post(api,{action,...p});assert.equal(r.status,expected,r.raw);return JSON.parse(r.raw);
  };
  const {space}=await step('create-space',{name:'合成空间',confirm:true});
  const ctx={spaceId:space.id};
  await step('policy',{...ctx,capture:true,recall:true,revision:space.revision,confirm:true});
  const {base}=await step('create-base',{...ctx,name:'合成库',confirm:true});ctx.baseId=base.id;
  const capture=async text=>(await step('capture-message',{...ctx,text,confirm:true})).message.id;
  const initial=await capture('北辰服务 → 刷新间隔 → 10 分钟'),next=await capture('北辰服务 → 刷新间隔 → 5 分钟');
  const params={...ctx,ids:[initial,next],kind:'graph',title:'合成证据'};
  const graph=await step('curation-preview',params);
  assert.equal(graph.conflicts.length,1);
  await step('curation-save',{...params,digest:graph.digest,selected:[0],confirm:true},409);
  const wikiParams={...params,kind:'wiki'},wiki=await step('curation-preview',wikiParams);
  assert.equal(wiki.conflicts.length,1);
  const save={...wikiParams,digest:wiki.digest,selected:[0,1],confirm:true};
  assert.equal((await step('curation-save',save)).id,(await step('curation-save',save)).id);
  const q=await step('ask',{...ctx,question:'哪个时间？',keyword:'5 分钟'});
  assert.match(q.evidence[0].text,/5 分钟/u);
  await step('remove-message',{...ctx,id:initial,confirm:true});
  await step('curation-save',save,409);
  const saved=await step('curation-list',ctx);
  assert.equal(saved.results.length,1);
  assert.equal(saved.unavailableCount,1);
  assert.equal(saved.results[0].items[0].source,next);
  console.log('Extracted standalone: authenticated Wiki/graph conflict, replay, original lookup, stale preview and citation hiding passed.');
}finally{
  await app?.close();
  rmSync(root,{recursive:true,force:true});
}
