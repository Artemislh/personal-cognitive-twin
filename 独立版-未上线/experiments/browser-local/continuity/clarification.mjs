import {createTransientHistory,turnWithLocalReply} from './local-dialogue.mjs';
const $=id=>document.getElementById(id);
const pending=new Map();let serial=0,worker;
const set=s=>{$('state').textContent=s;};
function call(operation,extra){
  return new Promise((resolve,reject)=>{
    const id=++serial, timer=setTimeout(()=>{pending.delete(id);reject(Error(operation+' timeout'));},105000);
    pending.set(id,data=>{clearTimeout(timer);data?.ok?resolve(data.answer):reject(Error(operation+' failed'));});
    worker.postMessage({id,operation,...extra});
  });
}
async function asset(path,size,digest){
  const r=await fetch(path,{credentials:'omit',cache:'no-store',redirect:'error'});
  if(!r.ok)throw Error('fixture download failed');
  const blob=await r.blob();
  if(blob.size!==size)throw Error('fixture size mismatch');
  const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('');
  if(actual!==digest)throw Error('fixture digest mismatch');
  return blob;
}
$('go').addEventListener('click',async()=>{
  $('go').disabled=true;$('result').textContent='';
  try{
    set('校验已缓存的公开模型…');
    const [weights,wasm]=await Promise.all([
      asset('./public-model.gguf',491400032,'74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db'),
      asset('./public-runtime.wasm',10838652,'b012436a101ede8c877f2d26644c3181429d4fb8da4fd90c356110d86bfd74a6')
    ]);
    set('加载隔离的 WASM 引擎…');
    worker=new Worker('./engine.js',{type:'module',credentials:'same-origin'});
    worker.onmessage=({data})=>{const reply=pending.get(data?.id);if(reply){pending.delete(data.id);reply(data);}};
    await call('prepare',{weights,wasm});
    const history=createTransientHistory(), trace=[];
    const reference={number:1,source:44,line:3,kind:'document',text:'备用编号是 FIR42。'};
    const deps={
      record:p=>{trace.push({phase:'record',noCloud:!p.useModel&&!p.useContext,keys:Object.keys(p)});return Promise.resolve({id:trace.length,mode:'evidence'});},
      permit:p=>{trace.push({phase:'permit',context:p.confirmLocalContext===true});return Promise.resolve({allowed:true,revision:7,...(p.confirmLocalContext?{references:[reference]}:{})});},
      runLocal:(message,{references,history})=>{trace.push({phase:'worker',references:references.length,prior:history.length});return call('reply',{message,references,history});}
    };
    const inputs=['我决定以后周末复盘。','周日晚上，先试两周。','如果我改周六，会改掉现在的安排吗？'];
    const answers=[];
    for(const [i,message] of inputs.entries()){
      set('正在生成第 '+(i+1)+' 轮真实本机回复…');
      const r=await turnWithLocalReply({id:'clarify-'+(i+1),message,confirmLocal:true,
        confirmLocalHistory:i>0,previousTurns:history.selected(i>0)},deps);
      answers.push({message,reply:r.localReply??null,reason:r.reason,historyCount:r.historyCount,references:r.linkedReferences?.length??0});
      if(r.localReply)history.remember(message,r.localReply);
      $('result').textContent=JSON.stringify({runtime:'real Wllama',answers,trace},null,2);
    }
    set('三轮测试已结束。');
  }catch(e){set('未通过：'+e.message);}
  finally{worker?.terminate();$('go').disabled=false;}
});
