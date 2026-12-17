import {Wllama} from './vendor/cpu-runtime.mjs';
import {SYNTHETIC_PROMPT} from '../probe.mjs';
let used=false;
function expectCspBlock(url,label){
  return new Promise((resolve,reject)=>{
    const host=new URL(url).host;
    const timer=setTimeout(()=>finish(false),3000);
    function finish(ok){
      clearTimeout(timer);self.removeEventListener('securitypolicyviolation',violation);
      ok?resolve():reject(Error('未验证拦截 '+label));
    }
    function violation(e){
      if(e.effectiveDirective==='connect-src'&&e.blockedURI.includes(host))finish(true);
    }
    self.addEventListener('securitypolicyviolation',violation);
    fetch(url,{credentials:'omit'}).then(()=>finish(false),()=>{});
  });
}
self.onmessage=async ({data})=>{
  if(used||!['infer-fixture','wasm-only'].includes(data?.operation))return;
  used=true;let temp,engine;
  try{
    const {wasm,weights,operation}=data;
    if(!(wasm instanceof Blob)||wasm.size!==10838652||
      (operation==='infer-fixture'&&(!(weights instanceof Blob)||weights.size!==491400032)))throw Error('模型文件不正确');
    await expectCspBlock('https://cdn.jsdelivr.net/npm/@wllama/wllama@4.0.0/package.json','外部网络');
    await expectCspBlock(new URL('/api/worker-deny-probe',self.location.href).href,'站点接口');
    self.postMessage({stage:'blocked'});
    const tt=URL.createObjectURL(new Blob(["self.postMessage('ready');"],{type:'text/javascript'}));
    try{
      const child=new Worker(tt,{type:'module'});
      try{
        await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>reject(Error('模块子进程超时')),4000);
          child.onmessage=e=>{clearTimeout(timer);e.data==='ready'?resolve():reject(Error('模块响应无效'));};
          child.onerror=()=>{clearTimeout(timer);reject(Error('模块子进程无法启动'));};
        });
      }finally{child.terminate();}
    }finally{URL.revokeObjectURL(tt);}
    self.postMessage({stage:'worker'});
    temp=URL.createObjectURL(new Blob([wasm],{type:'application/wasm'}));
    await WebAssembly.compileStreaming(fetch(temp,{credentials:'omit'}));
    if(operation==='wasm-only'){self.postMessage({ok:true,blocked:true,compiled:true});return;}
    self.postMessage({stage:'wasm'});
    const quiet=()=>{};
    engine=new Wllama({default:temp},{logger:{log:quiet,debug:quiet,info:quiet,warn:quiet,error:quiet}});
    await engine.loadModel([weights],{n_threads:1,n_ctx:512});
    self.postMessage({stage:'generating'});
    const result=await engine.createChatCompletion({messages:[{role:'user',content:SYNTHETIC_PROMPT}],max_tokens:24,temperature:0});
    const value=result?.choices?.[0]?.message?.content;
    if(typeof value!=='string'||!value.trim())throw Error('模型未返回文字');
    self.postMessage({ok:true,blocked:true,value:value.slice(0,100)});
  }catch(error){
    self.postMessage({ok:false,code:String(error?.message||'未知错误').replace(/https?:\/\/[^\s]+/gu,'[网址]').slice(0,120)});
  }finally{
    if(engine)await engine.exit().catch(()=>{});
    if(temp)URL.revokeObjectURL(temp);
  }
};
