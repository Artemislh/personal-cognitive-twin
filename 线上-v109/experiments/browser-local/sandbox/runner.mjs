import {Wllama} from './vendor/cpu-runtime.mjs';
import {SYNTHETIC_PROMPT} from '../probe.mjs';
async function verifyWorker(){
  const url=URL.createObjectURL(new Blob(["self.postMessage('ready');"],{type:'text/javascript'}));
  let worker;
  try{
    worker=new Worker(url,{type:'module'});
    await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('隔离计算子进程没有启动')),4000);
      worker.onmessage=ev=>{clearTimeout(timeout);ev.data==='ready'?resolve():reject(Error('子进程响应无效'));};
      worker.onerror=()=>{clearTimeout(timeout);reject(Error('浏览器不允许隔离计算子进程'));};
    });
  }finally{worker?.terminate();URL.revokeObjectURL(url);}
}
let started=false;
window.addEventListener('message',async ev=>{
  if(started||ev.source!==parent||!['infer-fixture','wasm-only'].includes(ev.data?.operation)||ev.ports.length!==1)return;
  started=true;
  const port=ev.ports[0],{wasm,weights,operation}=ev.data;
  let fs,engine;
  const quiet=()=>{};
  try{
    if(!(wasm instanceof Blob)||wasm.size!==10838652||(operation==='infer-fixture'&&(!(weights instanceof Blob)||weights.size!==491400032)))throw Error('bad artifacts');
    const blocked=await new Promise(resolve=>{
      const url='https://cdn.jsdelivr.net/npm/@wllama/wllama@4.0.0/package.json';
      const stop=()=>{document.removeEventListener('securitypolicyviolation',handled);resolve(false);};
      const timer=setTimeout(stop,2000);
      function handled(e){
        if(e.effectiveDirective!=='connect-src'||!e.blockedURI.startsWith('https://cdn.jsdelivr.net'))return;
        clearTimeout(timer);document.removeEventListener('securitypolicyviolation',handled);resolve(true);
      }
      document.addEventListener('securitypolicyviolation',handled);
      fetch(url,{credentials:'omit'}).then(()=>{clearTimeout(timer);stop();},()=>{});
    });
    if(!blocked){port.postMessage({ok:false,code:'浏览器未验证拦截外部连接'});return;}
    port.postMessage({stage:'blocked'});
    await verifyWorker();
    port.postMessage({stage:'worker'});
    fs=URL.createObjectURL(new Blob([wasm],{type:'application/wasm'}));
    const compiled=await fetch(fs,{credentials:'omit'});
    if(!compiled.ok||!(await WebAssembly.compileStreaming(compiled) instanceof WebAssembly.Module))throw Error('隔离页面无法编译已校验的 WASM');
    if(operation==='wasm-only'){port.postMessage({ok:true,blocked,compiled:true});return;}
    port.postMessage({stage:'wasm'});
    engine=new Wllama({default:fs},{logger:{log:quiet,debug:quiet,info:quiet,warn:quiet,error:quiet}});
    await engine.loadModel([weights],{n_threads:1,n_ctx:512});
    port.postMessage({stage:'generating'});
    const result=await engine.createChatCompletion({messages:[{role:'user',content:SYNTHETIC_PROMPT}],max_tokens:24,temperature:0});
    const value=result?.choices?.[0]?.message?.content;
    if(typeof value!=='string'||!value.trim())throw Error('no model output');
    port.postMessage({ok:true,value:value.slice(0,100),blocked});
  }catch(error){
    const code=String(error?.message||'未知错误').replace(/https?:\/\/[^\s]+/gu,'[网址]').slice(0,120);
    port.postMessage({ok:false,code});
  }finally{
    if(engine)await engine.exit().catch(()=>{});
    if(fs)URL.revokeObjectURL(fs);port.close();
  }
});

if(parent!==window)parent.postMessage('offline-runner-ready','*');
