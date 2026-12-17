import {CPU_WEIGHTS,CPU_WASM as WASM,readPinnedWeights,browserSha256} from '../local-weights.mjs';
let started=false;
window.addEventListener('message',async ev=>{
  if(started||ev.source!==parent||!['open-artifacts','open-wasm'].includes(ev.data)||ev.ports.length!==1)return;
  started=true;
  const port=ev.ports[0];
  const fetchArtifact=(url,init)=>fetch(url,{...init,signal:AbortSignal.timeout(150000)});
  try{
    const get=expected=>readPinnedWeights({mode:'download',expected,fetchArtifact});
    const wantsWeights=ev.data==='open-artifacts';
    const [wasm,weights]=await Promise.all([get(WASM),wantsWeights?get(CPU_WEIGHTS):null]);
    port.postMessage({stage:'downloaded'});
    if(await browserSha256(wasm)!==WASM.sha256||(weights&&await browserSha256(weights)!==CPU_WEIGHTS.sha256))throw Error('artifact hash mismatch');
    port.postMessage({ok:true,wasm,weights});
  }catch(error){
    port.postMessage({ok:false,code:error?.name==='TimeoutError'?'超时':'下载或校验失败'});
  }finally{port.close();}
});

if(parent!==window)parent.postMessage('artifact-loader-ready','*');
