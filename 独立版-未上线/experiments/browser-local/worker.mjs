import {runLocalProbe,createArtifactFetch} from './probe.mjs';
const network=createArtifactFetch(self.fetch.bind(self));
self.fetch=network.fetch;
let busy=false;
self.onmessage=async ({data})=>{
  if(busy||data!=='probe')return;
  busy=true;
  try{
    const result=await runLocalProbe({gpu:navigator.gpu,loadRuntime:()=>import('./runtime.mjs'),sealNetwork:network.seal,
      onProgress:p=>self.postMessage({phase:'loading',value:p})});
    self.postMessage({phase:'done',result});
  }finally{busy=false;}
};
