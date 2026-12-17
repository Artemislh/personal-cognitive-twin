import {browserSha256,readPinnedWeights} from '../local-weights.mjs';
const button=document.getElementById('verify'),wasmButton=document.getElementById('verify-wasm'),fileButton=document.getElementById('verify-file'),
  fileInput=document.getElementById('weights-file'),status=document.getElementById('status'),output=document.getElementById('output');
function isolatedCall(path,data,ready){
  return new Promise((resolve,reject)=>{
    const frame=document.createElement('iframe'),channel=new MessageChannel();
    frame.hidden=true;frame.title='隔离验证';frame.setAttribute('sandbox','allow-scripts');frame.src=path;
    let timer=setTimeout(()=>finish(()=>reject(Error('隔离页面未启动'))),8000);
    function finish(done){clearTimeout(timer);window.removeEventListener('message',boot);channel.port1.close();frame.remove();done();}
    function boot(event){
      if(event.source!==frame.contentWindow||event.origin!=='null'||event.data!==ready)return;
      window.removeEventListener('message',boot);clearTimeout(timer);
      timer=setTimeout(()=>finish(()=>reject(Error('隔离页面处理超时'))),165000);
      frame.contentWindow.postMessage(data,'*',[channel.port2]);
    }
    channel.port1.onmessage=e=>{
      if(e.data?.stage){
        const stages={'downloaded':'已收到文件，正在校验 SHA-256。','blocked':'外部连接测试已被浏览器拦截。',
          'worker':'本机计算子进程已启动，正在检查 WASM。','wasm':'WASM 已通过隔离编译，正在加载模型。','generating':'模型已加载，正在生成测试句。'};
        if(Object.hasOwn(stages,e.data.stage))status.textContent=stages[e.data.stage];
        return;
      }
      finish(()=>resolve(e.data));
    };
    window.addEventListener('message',boot);
    document.body.append(frame);
  });
}
function dedicatedCall(data){
  return new Promise((resolve,reject)=>{
    const instance=new Worker('./worker-runner.js',{type:'module'});
    const timer=setTimeout(()=>finish(()=>reject(Error('独立本机运行超时'))),120000);
    function finish(done){clearTimeout(timer);instance.terminate();done();}
    instance.onerror=()=>finish(()=>reject(Error('独立本机运行器未能启动')));
    instance.onmessage=e=>{
      const m=e.data;
      const labels={blocked:'浏览器已阻止外网和站点 API。',worker:'模块子进程已启动，正在编译 WASM。',
        wasm:'校验后的 WASM 正在加载模型。',generating:'模型已加载，正在生成测试句。'};
      if(Object.hasOwn(labels,m?.stage)){status.textContent=labels[m.stage];return;}
      finish(()=>resolve(m));
    };
    instance.postMessage(data);
  });
}
let busy=false;
function controls(){button.disabled=busy;wasmButton.disabled=busy;fileInput.disabled=busy;fileButton.disabled=busy||!fileInput.files?.length;}
fileInput.addEventListener('change',controls);
async function run(mode){
  if(busy)return;
  const file=mode==='file'?fileInput.files?.[0]:null;
  if(mode==='file'&&!file)return;
  busy=true;controls();output.textContent='';
  status.textContent=mode==='download'?'下载并校验公开模型文件中，未发送任何聊天。':'仅获取公开 WASM；不下载模型权重。';
  try{
    const local=mode==='file'?readPinnedWeights({mode:'file',file,digest:browserSha256}):null;
    const [files,picked]=await Promise.all([isolatedCall('./loader.html',mode==='download'?'open-artifacts':'open-wasm','artifact-loader-ready'),local]);
    if(!files?.ok)throw Error('模型下载阶段：'+(files?.code??'未完成'));
    status.textContent='文件验证通过，正在禁止联网的页面中运行。';
    const payload={operation:mode==='wasm'?'wasm-only':'infer-fixture',wasm:files.wasm,weights:picked??files.weights};
    const result=document.getElementById('dedicated').checked?await dedicatedCall(payload):
      await isolatedCall('./runner.html',payload,'offline-runner-ready');
    if(!result?.ok)throw Error('隔离推理阶段：'+(result?.code??'未完成'));
    if(!result.blocked)throw Error('隔离验证失败');
    status.textContent=result.compiled?'外部联网被拦截，模块子进程和 WASM 编译通过。':'外部联网已被浏览器策略拦截；隔离 CPU 推理已生成文字。';
    output.textContent=result.value??'';
  }catch(e){status.textContent='隔离自检未通过。';output.textContent=e.message;}
  finally{busy=false;controls();}
}
button.addEventListener('click',()=>run('download'));
wasmButton.addEventListener('click',()=>run('wasm'));
fileButton.addEventListener('click',()=>run('file'));
