import {request} from 'node:http';
const modelName=/^[a-z0-9][a-z0-9._:/-]{0,127}$/iu;

// The loopback adapter has a fixed destination and does not follow redirects.
function ollamaRequest(path,payload,{timeout=8000,limit=65536}={}){
  return new Promise((resolve,reject)=>{
    const body=payload===undefined?null:JSON.stringify(payload);
    const req=request({host:'127.0.0.1',port:11434,path,method:body===null?'GET':'POST',agent:false,
      ...(body===null?{}:{headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}})},res=>{
      if(res.statusCode!==200){res.destroy();reject(Error('Ollama request failed'));return;}
      let size=0;const chunks=[];
      res.on('data',part=>{
        size+=part.length;
        if(size>limit){res.destroy();reject(Error('Ollama response too large'));}
        else chunks.push(part);
      });
      res.on('error',reject);
      res.on('end',()=>{
        try{resolve(JSON.parse(Buffer.concat(chunks).toString()));}catch{reject(Error('Invalid Ollama response'));}
      });
    });
    const timer=setTimeout(()=>req.destroy(Error('Ollama request timed out')),timeout);
    req.on('error',reject);req.on('close',()=>clearTimeout(timer));req.end(body);
  });
}

export function probeLocalOllama(type,model){
  if(!['embedding','dialogue'].includes(type)||typeof model!=='string'||!modelName.test(model))return Promise.resolve(false);
  const embedding=type==='embedding';
  const body=embedding?{model,input:'synthetic connection test',keep_alive:0}:{model,stream:false,keep_alive:0,
    messages:[{role:'user',content:'Reply OK.'}],options:{num_predict:4}};
  return ollamaRequest(embedding?'/api/embed':'/api/chat',body).then(value=>embedding?
    Array.isArray(value.embeddings?.[0])&&value.embeddings[0].length>0&&value.embeddings[0].every(Number.isFinite):
    typeof value.message?.content==='string'&&value.message.content.trim().length>0).catch(()=>false);
}

export function createOllamaRuntime(){
  let cached=[],expires=0,pending=null;
  async function list(refresh=false){
    if(!refresh&&expires>Date.now())return cached;
    if(pending)return pending;
    pending=ollamaRequest('/api/tags',undefined,{timeout:900,limit:262144}).then(value=>(value.models??[])
      .filter(row=>typeof row.name==='string'&&modelName.test(row.name)&&!/(?:^|[-:])cloud(?:$|[-:])/iu.test(row.name)&&
        !row.remote_host&&!row.remote_model&&row.size>0&&row.details?.format==='gguf'&&/^[a-f\d]{64}$/iu.test(row.digest))
      .slice(0,40).map(row=>({model:row.name,digest:row.digest}))).catch(()=>[]).then(models=>{
        cached=models;expires=Date.now()+(models.length?30000:3000);return models;
      }).finally(()=>{pending=null;});
    return pending;
  }
  async function requireInstalled(model,digest){
    if(!(await list()).some(row=>row.model===model&&row.digest===digest))throw Error('Installed model unavailable');
  }
  return {
    list,
    async probe(type,model,digest){
      await requireInstalled(model,digest);
      return probeLocalOllama(type,model);
    },
    async chat(model,digest,messages){
      await requireInstalled(model,digest);
      const result=await ollamaRequest('/api/chat',{model,messages,stream:false,options:{num_predict:900}},
        {timeout:25000,limit:524288});
      if(result.done!==true||typeof result.message?.content!=='string')throw Error('Incomplete Ollama reply');
      return result.message.content.trim();
    },
    async embed(model,digest,input){
      await requireInstalled(model,digest);
      return (await ollamaRequest('/api/embed',{model,input,truncate:false},{timeout:12000,limit:2097152})).embeddings;
    },
  };
}
