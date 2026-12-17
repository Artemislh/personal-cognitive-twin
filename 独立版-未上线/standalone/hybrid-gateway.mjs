import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {createLocalHybrid,localHybridOptions} from './hybrid-local.mjs';

const limit=4*1024*1024;
const tokenFormat=/^[a-f0-9]{64}$/u;
const phase=/^[1-9][0-9]{0,13}_[1-9][0-9]{0,8}$/u;
function valid(body){
  if(!body||typeof body.query!=='string'||body.query.length<1||body.query.length>240||/[\r\n]/u.test(body.query)||
    !Array.isArray(body.docs)||body.docs.length>8000)return false;
  const ids=new Set();
  for(const doc of body.docs){
    if(!doc||typeof doc.id!=='string'||!phase.test(doc.id)||ids.has(doc.id)||
      typeof doc.title!=='string'||doc.title.length>400||typeof doc.text!=='string'||doc.text.length>1350||
      typeof doc.context!=='string'||doc.context.length>200)return false;
    ids.add(doc.id);
  }
  return true;
}
export async function startPrivateGateway({engine,key,port=17773}){
  if(!tokenFormat.test(key??''))throw Error('需要专用的 64 位十六进制网关密钥。');
  const secret=Buffer.from('Bearer '+key);
  let busy=false;
  const server=createServer({requestTimeout:18000,headersTimeout:5000},async(req,res)=>{
    const reply=(status,data)=>{
      if(!res.destroyed&&!res.writableEnded)res.writeHead(status,{
        'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}).end(JSON.stringify(data));
    };
    if(req.method!=='POST'||req.url!=='/v1/rank')return reply(404,{error:'not-found'});
    const supplied=Buffer.from(req.headers.authorization??'');
    if(supplied.length!==secret.length||!timingSafeEqual(supplied,secret))return reply(401,{error:'unauthorized'});
    if(!/^application\/json(?:;|$)/iu.test(req.headers['content-type']??''))return reply(415,{error:'unsupported'});
    const length=Number(req.headers['content-length']);
    if(Number.isFinite(length)&&length>limit)return reply(413,{error:'limit'});
    if(busy)return reply(503,{error:'busy'});
    busy=true;
    try{
      let size=0;
      const parts=[];
      for await(const part of req){
        size+=part.byteLength;
        if(size>limit){reply(413,{error:'limit'});return;}
        parts.push(part);
      }
      let body;
      try{body=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{return reply(400,{error:'invalid'});}
      if(!valid(body))return reply(400,{error:'invalid'});
      // Pass only defined input fields and keep the whole service on loopback.
      const docs=body.docs.map(({id,title,text,context})=>({id,title,text,context}));
      const result=await engine.search(body.query,docs);
      if(!result)return reply(503,{error:'unavailable'});
      return reply(200,{keyword:result.keyword,vector:result.vector});
    }catch{return reply(503,{error:'unavailable'});}finally{busy=false;}
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
  return {address:server.address(),async close(){engine.close?.();await new Promise(resolve=>server.close(resolve));}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const settings=localHybridOptions();
  if(!settings)throw Error('没有启用私有检索组件。');
  const namespace=process.env.TWIN_HYBRID_GATEWAY_NAMESPACE;
  if(!/^[a-f0-9]{32}$/u.test(namespace??''))throw Error('需要独立的站点索引命名空间。');
  const gateway=await startPrivateGateway({key:process.env.TWIN_HYBRID_GATEWAY_KEY,engine:createLocalHybrid(settings,'site:'+namespace)});
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>void gateway.close());
  console.log('私有检索网关就绪：127.0.0.1:'+gateway.address.port);
}
