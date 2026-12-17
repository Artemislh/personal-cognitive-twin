import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const portURL=raw=>{
  const u=new URL(raw);
  if(u.origin!=='http://127.0.0.1:'+u.port||!u.port||u.username||u.password||u.pathname!=='/'||u.search||u.hash)
    throw Error('混合检索服务只允许连接本机 127.0.0.1。');
  return u.origin;
};
const digest=t=>createHash('sha256').update(t).digest('hex');
const uuid=t=>{const h=digest(t);return h.slice(0,8)+'-'+h.slice(8,12)+'-4'+h.slice(13,16)+'-a'+h.slice(17,20)+'-'+h.slice(20,32);};
const chunks=(list,n)=>Array.from({length:Math.ceil(list.length/n)},(_,i)=>list.slice(i*n,(i+1)*n));
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
function terms(q){
  const stop=new Set(['请问','哪里','哪儿','什么','哪个','哪座','怎么','怎样','如何','以前','历史','聊天','聊过','帮','查','我','的','在','是','有','吗','呢','和','与','中','了','它']);
  return [...segmenter.segment(q.normalize('NFKC').toLowerCase())].filter(x=>x.isWordLike&&!stop.has(x.segment))
    .map(x=>x.segment).filter(x=>x.length>=2).slice(0,24).join(' ');
}
function embedder(python,modelDir){
  let child=null,read=null,pending=null;
  function close(){
    if(child){const old=child;child=null;read?.close();old.kill();}
    pending?.(null);
  }
  async function embed(texts){
    if(pending)throw Error('embedding busy');
    if(!child){
      const p=spawn(python,[fileURLToPath(new URL('./embed-local.py',import.meta.url)),modelDir],
        {stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin',PYTHONNOUSERSITE:'1'}});
      child=p;read=createInterface({input:p.stdout,crlfDelay:Infinity});
      read.on('line',line=>{
        if(child!==p)return;
        let vectors=null;try{vectors=JSON.parse(line);}catch{}
        pending?.(vectors);
      });
      p.on('error',()=>{if(child===p)close();});p.stdin.on('error',()=>{if(child===p)close();});
      p.on('exit',()=>{if(child===p)close();});
    }
    const vectors=await new Promise(resolve=>{
      const timer=setTimeout(()=>close(),18000);
      pending=value=>{clearTimeout(timer);pending=null;resolve(value);};
      child.stdin.write(JSON.stringify(texts)+'\n');
    });
    if(!Array.isArray(vectors)||vectors.length!==texts.length||vectors.some(v=>!Array.isArray(v)||v.length!==512||!v.every(Number.isFinite)))
      throw Error('local embedding unavailable');
    return vectors;
  }
  return {embed,close};
}
export function localHybridOptions(env=process.env){
  if(env.TWIN_HYBRID!=='1')return null;
  const {TWIN_MEILI_URL:meili,TWIN_MEILI_KEY:meiliKey,TWIN_QDRANT_URL:qdrant,TWIN_QDRANT_KEY:qdrantKey,
    TWIN_EMBED_PYTHON:python,TWIN_EMBED_MODEL_DIR:modelDir}=env;
  if(![meili,qdrant].every(x=>typeof x==='string'&&x.length>0)||
    ![meiliKey,qdrantKey].every(x=>typeof x==='string'&&/^[A-Za-z0-9_-]{32,128}$/u.test(x))||
    ![python,modelDir].every(x=>typeof x==='string'&&x.startsWith('/')))throw Error('混合检索配置不完整。');
  return {meili:portURL(meili),qdrant:portURL(qdrant),meiliKey,qdrantKey,python,modelDir};
}
export function createLocalHybrid(config,directory){
  config={...config,meili:portURL(config.meili),qdrant:portURL(config.qdrant)};
  // Dedicated indexes for one protected standalone SQLite directory. The key is never exposed to the browser.
  const namespace='twin_hybrid_v1_'+digest(directory).slice(0,24), mi='/indexes/'+namespace, qi='/collections/'+namespace;
  const model=embedder(config.python,config.modelDir);
  let indexed=null, available=false;
  async function call(service,method,path,body,missing=false){
    const keyword=service==='m';
    const response=await fetch((keyword?config.meili:config.qdrant)+path,
      {method,redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{'content-type':'application/json',...(keyword?{authorization:'Bearer '+config.meiliKey}:{'api-key':config.qdrantKey})},
        ...(body===undefined?{}:{body:JSON.stringify(body)})});
    if(missing&&response.status===404)return null;
    if(!response.ok)throw Error('local index unavailable');
    return response.json();
  }
  const m=(...args)=>call('m',...args), q=(...args)=>call('q',...args);
  async function meiliWrite(method,path,body,missing=false){
    const task=await m(method,path,body,missing);
    if(!task)return;
    if(!Number.isSafeInteger(task.taskUid))throw Error('index task unavailable');
    for(let i=0;i<60;i++){
      const status=(await m('GET','/tasks/'+task.taskUid)).status;
      if(status==='succeeded')return;
      if(status!=='enqueued'&&status!=='processing')break;
      await delay(100);
    }
    throw Error('index task unavailable');
  }
  async function reset(){
    if(await m('GET',mi,undefined,true))await meiliWrite('DELETE',mi);
    await q('DELETE',qi,undefined,true);
    await meiliWrite('POST','/indexes',{uid:namespace,primaryKey:'id'});
    await meiliWrite('PATCH',mi+'/settings',{searchableAttributes:['text','context','title'],displayedAttributes:['id'],
      typoTolerance:{enabled:false}});
    await q('PUT',qi,{vectors:{size:512,distance:'Cosine'}});
  }
  async function sync(docs){
    const next=new Map(docs.map(d=>[d.id,uuid(d.id)]));
    if(!indexed){await reset();indexed=new Map();}
    const removed=[...indexed.keys()].filter(id=>!next.has(id));
    for(const ids of chunks(removed,500)){
      await meiliWrite('POST',mi+'/documents/delete-batch',ids);
      await q('POST',qi+'/points/delete?wait=true',{points:ids.map(id=>indexed.get(id))});
    }
    for(const batch of chunks(docs.filter(d=>!indexed.has(d.id)),24)){
      const vectors=await model.embed(batch.map(d=>d.text+(d.context?'\n'+d.context:'')));
      await meiliWrite('POST',mi+'/documents',batch.map(({id,title,text,context})=>({id,title,text,context})));
      await q('PUT',qi+'/points?wait=true',{points:batch.map(({id},i)=>({id:next.get(id),vector:vectors[i],payload:{id}}))});
    }
    indexed=next;
  }
  return Object.freeze({
    close:()=>model.close(),
    status:()=>available?'available':'not-verified',
    async search(query,docs){
      try{
        await sync(docs);
        if(!docs.length){available=true;return {keyword:[],vector:[]};}
        const tokenQuery=terms(query);
        const [kw,vector]=await Promise.all([
          tokenQuery?m('POST',mi+'/search',{q:tokenQuery,limit:20,matchingStrategy:'last',attributesToRetrieve:['id'],showRankingScore:true}):{hits:[]},
          model.embed([query]).then(([embedding])=>
            q('POST',qi+'/points/query',{query:embedding,limit:20,with_payload:true,score_threshold:0.51})),
        ]);
        if(!Array.isArray(kw.hits)||!Array.isArray(vector.result?.points))throw Error('missing index results');
        available=true;
        return {keyword:kw.hits.map(x=>x.id),vector:vector.result.points.map(x=>x.payload?.id)};
      }catch{
        available=false;indexed=null;return null;
      }
    }
  });
}
