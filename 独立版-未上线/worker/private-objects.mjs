const PRIVATE_OBJECT_MAX=5*1024*1024;
const objectFileId=s=>typeof s==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(s);
const privateObjectAssets={'/private-objects':['private-objects.html','text/html'],'/private-objects.mjs':['private-objects.mjs','text/javascript']};
const objectName=s=>typeof s==='string'&&s.length<=120&&s.trim()&&!/[\/\\\p{C}]/u.test(s);
function objectRecord(prefix,o){
  if(!o||typeof o.key!=='string'||!o.key.startsWith(prefix))return null;
  const id=o.key.slice(prefix.length),name=o.customMetadata?.name;
  if(!objectFileId(id)||!objectName(name)||!Number.isInteger(o.size)||o.size<1||o.size>PRIVATE_OBJECT_MAX)return null;
  return {id,name,bytes:o.size,at:o.uploaded?.toISOString?.()??null};
}
async function readPrivateObject(request){
  const reader=request.body?.getReader();if(!reader)fail('没有收到文件。');
  const chunks=[];let size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;if(size>PRIVATE_OBJECT_MAX){await reader.cancel();fail('单文件最多 5 MB。',413);}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  if(!size)fail('不能上传空文件。');
  const data=new Uint8Array(size);let offset=0;
  for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.byteLength;}
  return data;
}
async function privateObjectAPI(request,env,owner,action){
  const bucket=env.TWIN_OBJECTS;
  if(action==='state'&&request.method==='POST'){await getInput(request);return json({configured:!!bucket,maxBytes:PRIVATE_OBJECT_MAX});}
  if(!bucket)fail('此部署尚未绑定私人对象存储。',503);
  const prefix='private-v1/'+await hash(owner)+'/';
  if(action==='upload'&&request.method==='POST'){
    if(request.headers.get(SCOPE)!=='1'||request.headers.get('Origin')!==new URL(request.url).origin||
      request.headers.get('Sec-Fetch-Site')==='cross-site')fail('拒绝跨站上传。',403);
    if(request.headers.get('content-type')!=='application/octet-stream')fail('需要二进制文件。',415);
    const declared=request.headers.get('content-length');
    if(declared!==null&&Number(declared)>PRIVATE_OBJECT_MAX)fail('单文件最多 5 MB。',413);
    let name;try{name=decodeURIComponent(request.headers.get('X-Twin-Filename')??'');}catch{fail('文件名无效。');}
    if(!objectName(name))fail('文件名无效，最多 120 字。');
    const data=await readPrivateObject(request),id=crypto.randomUUID();
    const stored=await bucket.put(prefix+id,data,{httpMetadata:{contentType:'application/octet-stream'},customMetadata:{name},
      onlyIf:{etagDoesNotMatch:'*'}});
    if(!stored)fail('文件编号冲突，请重试。',409);
    return json({id,name,bytes:data.byteLength},201);
  }
  if(action==='list'&&request.method==='POST'){
    const p=await getInput(request),cursor=p.cursor;
    if(cursor!==undefined&&(typeof cursor!=='string'||cursor.length<1||cursor.length>2048))fail('分页位置无效。');
    const data=await bucket.list({prefix,limit:50,include:['customMetadata'],...(cursor?{cursor}:{})});
    return json({files:data.objects.map(o=>objectRecord(prefix,o)).filter(Boolean),next:data.truncated?data.cursor:null});
  }
  if(action==='delete'&&request.method==='POST'){
    const p=await getInput(request);
    if(p.confirm!==true||!objectFileId(p.id))fail('请确认要移除的文件。');
    await bucket.delete(prefix+p.id);
    return json({removed:true});
  }
  const match=/^download\/(.+)$/u.exec(action);
  if(request.method==='GET'&&match&&objectFileId(match[1])){
    const found=await bucket.get(prefix+match[1]), row=objectRecord(prefix,found);
    if(!row||!found.body)fail('找不到文件。',404);
    const escaped=encodeURIComponent(row.name).replace(/['()*]/gu,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
    return new Response(found.body,{headers:{...HEADERS,'Content-Type':'application/octet-stream','Content-Length':String(row.bytes),
      'Content-Disposition':"attachment; filename=\"file\"; filename*=UTF-8''"+escaped,
      'Content-Security-Policy':"default-src 'none'; sandbox;" }});
  }
  fail('找不到这项内容。',404);
}
