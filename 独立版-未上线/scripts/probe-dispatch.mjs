// The only permitted destination is the exact private live HTTPS origin passed
// from the current native Sites metadata. Read its credential on hidden stdin.
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
const probePath='/internal/dispatch-readiness-v1';
function siteOrigin(value){
  const url=new URL(value);
  if(url.protocol!=='https:'||!url.hostname.endsWith('.chatgpt.site')||url.port||url.username||url.password||
    url.pathname!=='/'||url.search||url.hash)throw Error('Expected a verified Sites HTTPS origin.');
  return url.origin;
}
export async function checkDispatch(origin,bearer,fetcher=fetch){
  const endpoint=siteOrigin(origin)+probePath;
  if(typeof bearer!=='string'||!/^[A-Za-z0-9._~+\/-]{16,4096}={0,3}$/u.test(bearer))throw Error('Malformed credential.');
  const options={method:'GET',redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(12000)};
  const anonymous=await fetcher(endpoint,options);
  await anonymous.body?.cancel();
  const denied=[302,303,307,308,401,403].includes(anonymous.status);
  if(!denied)return {anonymous:anonymous.status,denied:false,service:null,marker:false,withoutVisitor:false};
  const service=await fetcher(endpoint,{...options,signal:AbortSignal.timeout(12000),headers:{'OAI-Sites-Authorization':'Bearer '+bearer}});
  let marker=false,withoutVisitor=false;
  if(service.status===200&&(service.headers.get('content-type')??'').startsWith('application/json')){
    const reader=service.body?.getReader();
    let size=0,value='';
    for(;;){
      const block=await reader.read();
      if(block.done)break;
      if((size+=block.value.length)>1024){await reader.cancel();throw Error('Unexpected probe response size.');}
      value+=new TextDecoder().decode(block.value);
    }
    let data;try{data=JSON.parse(value);}catch{}
    marker=data?.probe==='twin-dispatch-v1'&&data?.readOnly===true&&data?.sample?.eligible===2&&data?.sample?.rejected===1;
    withoutVisitor=marker&&data.identity==='no-visitor';
  }else await service.body?.cancel();
  return {anonymous:anonymous.status,denied,service:service.status,marker,withoutVisitor};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  let rc;
  try{
    const origin=siteOrigin(process.argv[2]);
    rc=createInterface({input:process.stdin,terminal:false});
    process.stdout.write('Ready for private Site service credential on hidden stdin.\n');
    for await(const line of rc){
      rc.close();
      const result=await checkDispatch(origin,line.trim());
      process.stdout.write(JSON.stringify(result)+'\n');
      if(!result.denied||!result.marker||!result.withoutVisitor)process.exitCode=1;
      break;
    }
  }catch{process.stdout.write('Dispatch transport or response verification failed. No result trusted.\n');process.exitCode=1;}
  finally{rc?.close();}
}
