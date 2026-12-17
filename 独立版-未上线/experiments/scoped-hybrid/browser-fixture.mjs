import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {request} from 'node:http';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {localHybridOptions} from '../../standalone/hybrid-local.mjs';
const run=mkdtempSync(resolve('scope-browser-fixture-'));mkdirSync(join(run,'package'));
execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',join(run,'package')]);
const {startLocal}=await import(pathToFileURL(join(run,'package','start.mjs')).href);
const open=()=>startLocal({dataDir:join(run,'data'),hybridOptions:localHybridOptions()});
let app=await open();
const html=readFileSync(app.htmlPath,'utf8');
const at=new URL(/action="([^"]+)"/u.exec(html)[1]),code=/name="code" value="([^"]+)"/u.exec(html)[1];
let cookie;
async function req(path,body,form=false){
  return new Promise((done,no)=>{
    const r=request({hostname:'127.0.0.1',port:at.port,path,method:'POST',
      headers:{Host:at.host,...(cookie?{Cookie:cookie}:{}),Origin:form?'null':at.origin,
        'Content-Type':form?'application/x-www-form-urlencoded':'application/json','X-Twin-Request':'1','Sec-Fetch-Site':'same-origin'}},res=>{
      let raw='';res.setEncoding('utf8');res.on('data',d=>raw+=d);
      res.on('end',()=>done({status:res.statusCode,headers:res.headers,raw}));
    });
    r.on('error',no);r.end(form?new URLSearchParams(body).toString():JSON.stringify(body));
  });
}
async function call(action,p={}){
  const r=await req('/api/scoped-knowledge',{action,...p});if(r.status!==200)throw Error('fixture '+action+' '+r.status);return JSON.parse(r.raw);
}
try{
  const gate=await req('/unlock',{code},true);
  cookie=gate.headers['set-cookie'][0].split(';')[0];
  for(const [name,delay] of [['验收空间 A','一秒'],['验收空间 B','九秒']]){
    const {space}=await call('create-space',{name,confirm:true});
    await call('policy',{spaceId:space.id,revision:space.revision,recall:true,capture:true,confirm:true});
    const {base}=await call('create-base',{spaceId:space.id,name:'同名资料',confirm:true});
    const keys={spaceId:space.id,baseId:base.id};
    await call('capture-message',{...keys,text:'指数退避：连续投递失败时，应该逐步拉长重试间隔，先等'+delay+'。\n\n'+'这是验收用长原文。'.repeat(28),confirm:true});
    const r=await call('index-rebuild',{...keys,revision:0,confirm:true});if(r.phase!=='ready')throw Error('fixture index');
  }
  await app.close();app=await open();
  console.log(pathToFileURL(app.htmlPath).href);
  await new Promise(resolve=>{const t=setTimeout(resolve,260000);for(const s of ['SIGINT','SIGTERM'])process.once(s,()=>{clearTimeout(t);resolve();});});
}finally{await app?.close();rmSync(run,{force:true,recursive:true});}
