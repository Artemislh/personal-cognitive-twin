import {browserSha256,readPinnedWeights,readOfflineArtifacts} from '/local/weights.mjs';
// Explicit download and prompt transfer are separate actions. No prompt reaches
// the opaque download-only frame; the persistent engine has its own no-HTTP CSP.
const aborted=()=>new DOMException('已停止本机模型。','AbortError');
function loadArtifacts({signal,onStage,wasmOnly}){
  return new Promise((resolve,reject)=>{
    if(signal.aborted){reject(aborted());return;}
    const frame=document.createElement('iframe'), channel=new MessageChannel();
    frame.hidden=true;frame.title='本机模型文件下载';
    frame.setAttribute('sandbox','allow-scripts');frame.src='/local/artifacts';
    let timer=setTimeout(()=>finish(Error('本机文件下载未启动。')),8000);
    function finish(error,files){
      clearTimeout(timer);window.removeEventListener('message',onReady);
      signal.removeEventListener('abort',stop);channel.port1.close();channel.port2.close();frame.remove();
      error?reject(error):resolve(files);
    }
    function stop(){finish(aborted());}
    function onReady(ev){
      if(ev.source!==frame.contentWindow||ev.origin!=='null'||ev.data!=='artifact-loader-ready')return;
      window.removeEventListener('message',onReady);clearTimeout(timer);
      timer=setTimeout(()=>finish(Error('模型下载超时。')),165000);
      frame.contentWindow.postMessage(wasmOnly?'open-wasm':'open-artifacts','*',[channel.port2]);
    }
    channel.port1.onmessage=({data})=>{
      if(data?.stage==='downloaded'){onStage('正在校验模型文件…');return;}
      if(data?.ok===true&&data.wasm instanceof Blob&&(wasmOnly||data.weights instanceof Blob))finish(null,data);
      else finish(Error('模型下载或校验失败。'));
    };
    signal.addEventListener('abort',stop,{once:true});
    window.addEventListener('message',onReady);document.body.append(frame);
  });
}

export function createLocalSession({onStage=()=>{},offlineOnly=false}={}){
  let worker,aborter,pending,serial=0,ready=false,preparing=false;
  function stop(){
    ready=false;preparing=false;aborter?.abort();aborter=null;
    worker?.terminate();worker=null;
    if(pending)pending.finish(aborted());
  }
  function request(payload,{signal,timeout}){
    return new Promise((resolve,reject)=>{
      if(!worker||pending||signal?.aborted){reject(Error('本机运行器不可用或正忙。'));return;}
      const id=++serial;
      const timer=setTimeout(()=>{finish(Error('本机模型处理超时。'));stop();},timeout);
      function finish(error,value){
        clearTimeout(timer);signal?.removeEventListener('abort',stop);
        if(pending?.id===id)pending=null;
        error?reject(error):resolve(value);
      }
      pending={id,finish};
      signal?.addEventListener('abort',stop,{once:true});
      try{worker.postMessage({id,...payload});}catch(e){finish(e);stop();}
    });
  }
  async function prepare({file=null,wasmFile=null}={}){
    if(ready||preparing)return;
    preparing=true;
    const control=new AbortController();aborter=control;
    try{
      let artifacts;
      if(offlineOnly){
        onStage('正在校验两份本机文件，不联网…');
        artifacts=await readOfflineArtifacts({file,wasmFile,signal:control.signal});
      }else{
        onStage(file?'正在校验你选的模型文件，不下载权重…':'正在下载公开模型文件，不会发送你的对话…');
        const picked=file?await readPinnedWeights({mode:'file',file,digest:browserSha256}):null;
        if(control.signal.aborted)throw aborted();
        const {wasm,weights}=await loadArtifacts({signal:control.signal,onStage,wasmOnly:!!picked});
        artifacts={wasm,weights:picked??weights};
      }
      if(control.signal.aborted)throw aborted();
      const instance=new Worker('/local/engine.js',{type:'module',credentials:'same-origin'});worker=instance;
      instance.onmessage=({data})=>{
        if(worker!==instance||!pending||data?.id!==pending.id)return;
        const complete=pending.finish;
        data.ok===true?complete(null,data.answer):complete(Error('本机模型未能完成。'));
      };
      instance.onerror=()=>{if(worker===instance)stop();};
      onStage('模型文件已校验，正在加载到本机…');
      await request({operation:'prepare',...artifacts},{signal:control.signal,timeout:120000});
      if(control.signal.aborted||worker!==instance)throw aborted();
      ready=true;
    }catch(e){if(aborter===control)stop();throw e;}
    finally{if(aborter===control)preparing=false;}
  }
  return {prepare,stop,get ready(){return ready;},get preparing(){return preparing;},
    runLocal(message,{signal,references=[],history=[]}={}){
      if(!ready)throw Error('请先准备本机模型。');
      return request({operation:'reply',message,references,history},{signal,timeout:120000});
    }};
}
