import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';

const script=fileURLToPath(new URL('./inspect-original.mjs',import.meta.url));

// Keep CPU work, document decoders and their timeouts out of the HTTP/SQLite lane.
function inspectOriginal({name,digest,bytes,parts,image},signal){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--max-old-space-size=384',script],{
      stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH,HOME:process.env.HOME,
        TWIN_SOFFICE:process.env.TWIN_SOFFICE,TMPDIR:tmpdir(),LANG:'en_US.UTF-8',TWIN_OCR_LANG:process.env.TWIN_OCR_LANG||''}
    });
    const chunks=[];
    let size=0,killTimer,stopping=false;
    function stop(){
      if(stopping)return;
      stopping=true;
      child.kill('SIGTERM');
      killTimer=setTimeout(()=>child.kill('SIGKILL'),1500);
    }
    signal.addEventListener('abort',stop,{once:true});
    const timer=setTimeout(stop,240000);
    child.stdout.on('data',chunk=>{
      if((size+=chunk.length)>(image?11500000:6500000))stop();
      else chunks.push(chunk);
    });
    child.on('error',()=>{stopping=true;});
    child.on('close',code=>{
      clearTimeout(timer);clearTimeout(killTimer);
      signal.removeEventListener('abort',stop);
      if(stopping||code!==0)return reject(Error('Document check interrupted'));
      try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
      catch{reject(Error('Document check failed'));}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({name,digest,parts,image,bytes:Buffer.from(bytes).toString('base64')}));
  });
}

// A preview may only be reused for exactly the same bytes and name.
export function createOfficeReader(){
  const cache=new Map();
  return async(name,bytes,preview=false)=>{
    const digest=createHash('sha256').update(bytes).digest('hex'),key=digest+name;
    if(typeof preview==='string'){
      const result=await inspectOriginal({name,digest,bytes,parts:[],image:preview},new AbortController().signal);
      return result.image?Buffer.from(result.image,'base64'):null;
    }
    const hit=cache.get(key);
    if(hit&&!preview){cache.delete(key);clearTimeout(hit.timer);return hit.result;}
    let result;
    try{result=await inspectOriginal({name,digest,bytes,parts:[]},new AbortController().signal);}
    catch{return {state:'retry'};}
    if(preview&&result.parts?.length){
      if(hit)clearTimeout(hit.timer);
      if(cache.size>=4){
        const first=cache.keys().next().value;
        clearTimeout(cache.get(first).timer);cache.delete(first);
      }
      const timer=setTimeout(()=>cache.delete(key),120000);
      timer.unref();cache.set(key,{result,timer});
    }
    return result;
  };
}

export function createFileChecks({store,owner,serialize,refresh,sensitive,busy,inspect=inspectOriginal}){
  let timer=null,running=null,controller=null,closed=false,again=false;
  function wake(delay=300){
    if(closed)return;
    if(running){again=true;return;}
    clearTimeout(timer);
    timer=setTimeout(()=>{
      timer=null;
      controller=new AbortController();
      running=step(controller.signal).catch(()=>30000).then(next=>{
        running=null;controller=null;
        const wait=again?300:next;
        again=false;
        if(wait!==null)wake(wait);
      });
    },delay);
    timer.unref();
  }
  async function step(signal){
    if(busy())return 1000;
    const job=await serialize(()=>store.nextCheck(owner));
    if(!job)return (await serialize(()=>store.checkStatus(owner))).retry?30000:null;
    if(signal.aborted)return null;
    let result;
    if(sensitive(job.name)||sensitive(job.parts.map(p=>p.body).join('\n')))result={state:'sensitive'};
    else{
      try{
        result=await inspect(job,signal);
        const additions=result.parts??[];
        if(!Array.isArray(additions)||additions.length>180||additions.some(p=>
          !p.title||p.title.length>120||!p.body?.trim()||p.body.length>20000||p.body.includes('\0')||
          p.page!==null&&(!Number.isSafeInteger(p.page)||p.page<1||p.page>3000)))
          result={state:'limited'};
        else if(sensitive(additions.map(p=>[p.sheet,p.visual?.label,p.body,...(p.cells??[]).flatMap(c=>[c.formula,c.calc?.result,...Object.values(c.calc?.names??{})])].filter(Boolean).join('\n')).join('\n')))result={state:'sensitive'};
      }catch{result={state:'retry'};}
    }
    if(signal.aborted)return null;
    await serialize(async()=>{
      if(signal.aborted)return;
      let appended;
      try{appended=store.finishCheck(owner,job,result);}
      catch(error){
        if(error.status!==400)throw error;
        store.finishCheck(owner,job,{state:'limited'});
      }
      if(appended)await refresh(appended);
    });
    return 300;
  }
  function invalidate(){
    clearTimeout(timer);timer=null;again=false;
    controller?.abort();
  }
  return {
    wake,
    policyChanged(enabled){invalidate();if(enabled)wake();},
    async close(){closed=true;invalidate();await running;}
  };
}
