// This probe never accepts a message or reads the cognitive twin's data.
const MODEL=Object.freeze({
  model_id:'Qwen2.5-1.5B-Instruct-q4f16_1-MLC',
  model:'https://huggingface.co/mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC/resolve/9bd564b064631febf14deadcac492efb761d60c3/',
  model_lib:'https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/146ed9cd4b4062e967b017fd2291f7106b50599f/web-llm-models/v0_2_87/base/Qwen2-1.5B-Instruct-q4f16_1_cs1k-webgpu.wasm',
  required_features:['shader-f16'],
  overrides:{context_window_size:1024}
});
// Application-level guard for the worker's fetch API; not a substitute for worker CSP.
export function createArtifactFetch(transport){
  let sealed=false;
  return {
    seal(){sealed=true;},
    async fetch(input,init={}){
      if(sealed)throw Error('Model worker is offline for inference');
      const request=new Request(input,init);
      const url=new URL(request.url);
      const relative=url.href.startsWith(MODEL.model)?url.href.slice(MODEL.model.length):null;
      const artifact=relative!==null&&/^[a-z0-9][a-z0-9_.-]{0,119}$/iu.test(relative);
      const binary=url.href===MODEL.model_lib;
      if(request.method!=='GET'||url.username||url.password||(!artifact&&!binary))throw Error('Not a pinned model artifact');
      return transport(request.url,{method:'GET',credentials:'omit',referrerPolicy:'no-referrer',signal:request.signal});
    }
  };
}
export const SYNTHETIC_PROMPT='请只回答四个汉字：本地成功。不要解释。';
export function classifyAdapter(adapter){
  return !adapter?'no-adapter':adapter.features?.has('shader-f16')?'compatible':'no-f16';
}
export async function runLocalProbe({gpu,loadRuntime,onProgress=()=>{},sealNetwork=()=>{}}){
  if(!gpu)return {status:'no-webgpu'};
  let adapter;
  try{adapter=await gpu.requestAdapter();}catch{return {status:'adapter-error'};}
  const support=classifyAdapter(adapter);
  if(support!=='compatible')return {status:support};
  let engine;
  try{
    const {CreateMLCEngine}=await loadRuntime();
    engine=await CreateMLCEngine(MODEL.model_id,{appConfig:{model_list:[MODEL]},logLevel:'ERROR',
      initProgressCallback:r=>onProgress(Math.max(0,Math.min(1,Number(r.progress)||0)))});
    sealNetwork();
    const result=await engine.chat.completions.create({messages:[{role:'user',content:SYNTHETIC_PROMPT}],
      stream:false,temperature:0,max_tokens:24});
    const value=result?.choices?.[0]?.message?.content;
    if(typeof value!=='string'||!value.trim())return {status:'empty'};
    return {status:value.trim().replace(/[。！!]/gu,'')==='本地成功'?'passed':'generated-unexpected',text:value.slice(0,100)};
  }catch{return {status:'engine-error'};}
  finally{if(engine)await engine.unload().catch(()=>{});}
}
