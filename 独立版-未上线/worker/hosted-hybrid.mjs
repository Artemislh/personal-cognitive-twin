// No URL override: the only egress is the Sites provisioned private HTTP binding.
function hostedHybrid(env,owner){
  const pipe=env.CUSTOMER_HTTP_TWIN_HYBRID,key=env.TWIN_HYBRID_GATEWAY_KEY;
  if(env.TWIN_OFFLINE===true||env.TWIN_HYBRID_OWNER_ID!==owner||!pipe||typeof pipe.fetch!=='function'||
    typeof key!=='string'||!/^[a-f0-9]{64}$/u.test(key))return null;
  return {status:()=>'private-configured',async search(query,docs){
    const body=JSON.stringify({query,docs});
    if(new TextEncoder().encode(body).byteLength>4*1024*1024)return null;
    let response;
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),15000);
    try{
      response=await pipe.fetch(new Request('https://twin-hybrid.invalid/v1/rank',{method:'POST',redirect:'error',signal:controller.signal,
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body}));
      if(!response.ok||response.redirected||!/^(?:application\/json)(?:;|$)/iu.test(response.headers.get('Content-Type')??''))return null;
      const reader=response.body?.getReader();
      if(!reader)return null;
      const decoder=new TextDecoder(),fragments=[];
      let bytes=0;
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        bytes+=value.byteLength;
        if(bytes>8192){await reader.cancel();return null;}
        fragments.push(decoder.decode(value,{stream:true}));
      }
      fragments.push(decoder.decode());
      const data=JSON.parse(fragments.join('')),allowed=new Set(docs.map(x=>x.id)),valid=list=>Array.isArray(list)&&list.length<=20&&list.every(x=>allowed.has(x));
      return valid(data?.keyword)&&valid(data?.vector)?{keyword:data.keyword,vector:data.vector}:null;
    }catch{return null;}finally{clearTimeout(timer);}
  }};
}
