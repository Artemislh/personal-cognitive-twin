import {SYNTHETIC_PROMPT} from './probe.mjs';
import {readPinnedWeights,browserSha256} from './local-weights.mjs';
const run=document.getElementById('run'), runFile=document.getElementById('run-file'), fileInput=document.getElementById('local-weights');
const status=document.getElementById('status'), output=document.getElementById('output');
let busy=false;
function controls(){run.disabled=busy;fileInput.disabled=busy;runFile.disabled=busy||!fileInput.files?.length;}
fileInput.addEventListener('change',controls);
async function start(mode){
  if(busy||(mode==='file'&&!fileInput.files?.length))return;
  const file=mode==='file'?fileInput.files[0]:null;
  busy=true;controls();output.hidden=true;output.textContent='';status.textContent='正在准备 CPU 组件…';
  let engine,stage='运行组件';
  try{
    if(typeof WebAssembly!=='object')throw Error('unsupported');
    const {Wllama}=await import('./cpu-runtime.mjs');
    const quiet=()=>{};
    engine=new Wllama({default:new URL('./cpu-runtime.wasm',import.meta.url).href},
      {logger:{log:quiet,debug:quiet,info:quiet,warn:quiet,error:quiet}});
    stage='模型文件';
    if(mode==='file')status.textContent='正在校验本机模型文件，不下载权重…';
    const bytes=await readPinnedWeights({mode,file,digest:browserSha256,fetchArtifact:(...args)=>fetch(...args)});
    await engine.loadModel([bytes],{n_threads:1,n_ctx:512});
    stage='本机推理';status.textContent='已加载，正在本机 CPU 生成…';
    const response=await engine.createChatCompletion({messages:[{role:'user',content:SYNTHETIC_PROMPT}],
      max_tokens:24,temperature:0});
    const value=response?.choices?.[0]?.message?.content;
    if(typeof value!=='string'||!value.trim())throw Error('empty');
    status.textContent=value.trim().replace(/[。！!]/gu,'')==='本地成功'?'浏览器 CPU 自检通过。':'CPU 已生成文字，但没有按测试要求作答。';
    output.textContent=value.slice(0,100);output.hidden=false;
  }catch(error){
    const summary=String(error?.message||'').replace(/https?:\/\/[^\s]+/gu,'[网址]').slice(0,160);
    status.textContent='CPU 自检停在'+stage+'；未调用云端模型。';
    if(summary){output.textContent=summary;output.hidden=false;}
  }
  finally{if(engine)await engine.exit().catch(()=>{});busy=false;controls();}
}
run.addEventListener('click',()=>start('download'));
runFile.addEventListener('click',()=>start('file'));
