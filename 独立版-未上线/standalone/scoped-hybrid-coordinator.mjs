// Isolated reference implementation. Access and version checks are supplied by the caller.
// It creates no hosted endpoint and does not touch archives or the production D1 binding.
import {createHash,randomUUID} from 'node:crypto';
import {materialChunks} from './material-chunks.mjs';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function scopedHybridCoordinator({store,engineFor,model,models}){
  const supported=new Set(models??[model]);
  const scope=(owner,base)=>hash([owner,base]);
  async function rebuild(owner,base){
    // Begin and promote in the application store. A later build request supersedes an earlier one.
    const snapshot=await store.begin(owner,base);
    if(!snapshot)return {state:'denied'};
    // The desired embedding revision is a registry key, not a model label or vector size.
    const selectedModel=snapshot.embeddingRevision??model;
    if(!supported.has(selectedModel))return {state:'model-unavailable'};
    const spans=[];
    let size=0;
    for(const entry of snapshot.sources){
      size+=Buffer.byteLength(entry.original);
      if(size>4*1024*1024)throw Error('source budget exceeded');
      for(const part of materialChunks(entry.original,snapshot.profile)){
        spans.push({...part,id:hash([entry.source,entry.version,part.start,part.end]),source:entry.source,version:entry.version,
          page:entry.page,title:entry.title});
        if(spans.length>8000)throw Error('span budget exceeded');
      }
    }
    const generation=randomUUID(), manifest=hash([scope(owner,base),snapshot.revision,selectedModel,spans]);
    let engine,activated=false,promoteAttempted=false,outcomeKnown=false;
    try{
      engine=engineFor(scope(owner,base),generation,selectedModel);
      await engine.buildGeneration(spans.map(({id,text,title})=>({id,text,title,context:''})));
      promoteAttempted=true;
      activated=await store.promote(owner,base,snapshot,{generation,manifest,model:selectedModel,revision:snapshot.revision,
        spans:spans.map(({text,title,...pin})=>({...pin,digest:hash(text)}))});
      outcomeKnown=true;
      return {state:activated?'ready':'superseded',generation};
    }catch{return {state:'failed',generation};}
    finally{
      // A generation that was never made active is disposable. No deletion of active or prior builds.
      if(engine&&!activated&&(!promoteAttempted||outcomeKnown))await engine.dropGeneration().catch(()=>{});
      engine?.close();
    }
  }
  async function search(owner,base,query){
    if(typeof query!=='string'||!query.trim()||query.length>240)return {state:'invalid',evidence:[]};
    const active=await store.active(owner,base);
    if(!active)return {state:'not-indexed',evidence:[]};
    let engine;
    try{
      const lexicalOnly=!supported.has(active.model);
      engine=engineFor(scope(owner,base),active.generation,active.model,{lexicalOnly});
      const hits=await engine.rankGeneration(query,{lexicalOnly,allowLexicalFallback:true}), byId=new Map(active.spans.map(x=>[x.id,x])), scores=new Map();
      for(const list of [hits.keyword,hits.vector]){
        const seen=new Set();
        for(const [i,id] of list.slice(0,20).entries()){
          if(!byId.has(id)||seen.has(id))continue;
          seen.add(id);scores.set(id,(scores.get(id)??0)+1/(41+i));
        }
      }
      const pins=[...scores.keys()].sort((a,b)=>scores.get(b)-scores.get(a)).map(id=>byId.get(id));
      // Authorization and source versions are checked again after retrieving remote candidates.
      const fresh=await store.verify(owner,base,pins);
      if(!fresh)return {state:'denied',evidence:[]};
      const evidence=[], duplicateSpans=[], citedSources=new Set();
      for(const pin of pins){
        const current=fresh.get(pin.source);
        if(!current||current.version!==pin.version||current.page!==pin.page)continue;
        const text=current.original.slice(pin.start,pin.end);
        if(hash(text)!==pin.digest)continue;
        const span={source:pin.source,page:pin.page,start:pin.start,end:pin.end,startLine:pin.startLine,endLine:pin.endLine,text};
        // Show distinct originals before allowing one long item's overlapping chunks to fill all slots.
        if(citedSources.has(pin.source))duplicateSpans.push(span);
        else{evidence.push(span);citedSources.add(pin.source);}
        if(evidence.length===3)break;
      }
      return {state:hits.lexicalOnly||lexicalOnly?'lexical-only':'ready',generation:active.generation,evidence:evidence.concat(duplicateSpans).slice(0,3)};
    }catch{return {state:'not-ready',evidence:[]};}
    finally{engine?.close();}
  }
  return {rebuild,search};
}
