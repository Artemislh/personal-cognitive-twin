import {Wllama} from '@wllama/wllama/esm/index.min.js';
import {composeLocalMessages} from './local-prompt.mjs';
// The Worker only receives verified Blob assets and the explicitly chosen turn and references.
// Its response CSP forbids HTTP(S) requests, including back to the Site.
let runtime=null,busy=false;
const noop=()=>{};
self.onmessage=async ({data})=>{
  const {id,operation}=data??{};
  if(!Number.isSafeInteger(id)||id<1||busy)return;
  busy=true;
  try{
    if(operation==='prepare'){
      const {wasm,weights}=data;
      if(runtime||!(wasm instanceof Blob)||wasm.size!==10838652||!(weights instanceof Blob)||weights.size!==491400032)throw Error('model-assets');
      const pinned=URL.createObjectURL(new Blob([wasm],{type:'application/wasm'}));
      // Blob URL is owned by this Worker and is released when the session terminates.
      runtime=new Wllama({default:pinned},{logger:{log:noop,debug:noop,info:noop,warn:noop,error:noop}});
      await runtime.loadModel([weights],{n_threads:1,n_ctx:3072});
      self.postMessage({id,ok:true});
    }else if(operation==='reply'){
      const m=data.message;
      if(!runtime||typeof m!=='string'||!m.trim()||m.length>1800)throw Error('turn');
      const result=await runtime.createChatCompletion({
        messages:composeLocalMessages(m,data.references,data.history),
        cache_prompt:false,max_tokens:160,temperature:0.4
      });
      const answer=result?.choices?.[0]?.message?.content;
      if(typeof answer!=='string'||!answer.trim())throw Error('empty');
      self.postMessage({id,ok:true,answer:answer.slice(0,3000)});
    }else throw Error('operation');
  }catch{self.postMessage({id,ok:false});}
  finally{busy=false;}
};
