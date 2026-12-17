import {request} from 'node:http';
// No address selection, DNS, use of proxy settings, redirects or source content.
export function probeLocalOllama(type,model){
  if(!['embedding','dialogue'].includes(type)||typeof model!=='string'||!/^[a-z0-9][a-z0-9._:/-]{0,127}$/iu.test(model))return Promise.resolve(false);
  const embedding=type==='embedding';
  return new Promise(resolve=>{
    const body=JSON.stringify(embedding?{model,input:'synthetic connection test',keep_alive:0}:{model,stream:false,keep_alive:0,
      messages:[{role:'user',content:'Reply OK.'}],options:{num_predict:4}});
    const req=request({host:'127.0.0.1',port:11434,path:embedding?'/api/embed':'/api/chat',method:'POST',agent:false,
      headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},r=>{
      if(r.statusCode!==200){r.destroy();resolve(false);return;}
      let size=0;const chunks=[];
      r.on('data',part=>{size+=part.length;if(size>65536){r.destroy();resolve(false);}else chunks.push(part);});
      r.on('error',()=>resolve(false));
      r.on('end',()=>{
        try{const value=JSON.parse(Buffer.concat(chunks).toString());resolve(embedding?
          Array.isArray(value.embeddings?.[0])&&value.embeddings[0].length>0&&value.embeddings[0].every(Number.isFinite):
          typeof value.message?.content==='string'&&value.message.content.trim().length>0);}catch{resolve(false);}
      });
    });
    const timeout=setTimeout(()=>{req.destroy();resolve(false);},8000);
    req.on('error',()=>resolve(false));req.on('close',()=>clearTimeout(timeout));req.end(body);
  });
}
