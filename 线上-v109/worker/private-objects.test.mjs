import {test} from 'node:test';
import assert from 'node:assert/strict';
import app from '../dist/server/index.js';
test('optional owner-isolated R2, explicit uploads and inert downloads',async()=>{
  const files=new Map();
  const TWIN_OBJECTS={
    put:async(key,bytes,options)=>{const v={key,size:bytes.length,uploaded:new Date(),customMetadata:options.customMetadata,bytes};files.set(key,v);return v;},
    get:async key=>{const v=files.get(key);return v?{...v,body:v.bytes}:null;},
    list:async({prefix})=>({objects:[...files.values()].filter(f=>f.key.startsWith(prefix)),truncated:false}),
    delete:async key=>files.delete(key)
  };
  const origin='https://example.invalid';
  async function request(action,{owner='alpha',method='POST',body={},binding=true,extra={}}={}){
    const raw=body instanceof Uint8Array;
    return app.fetch(new Request(origin+'/api/private-objects/'+action,{
      method,headers:{'oai-authenticated-user-id':owner,'X-Twin-Request':'1',Origin:origin,
        'Content-Type':raw?'application/octet-stream':'application/json',...(raw?{'X-Twin-Filename':encodeURIComponent("合成文件(1).html")}:{}) ,...extra},
      body:method==='GET'?undefined:raw?body:JSON.stringify(body)}),binding?{TWIN_OBJECTS}:{});
  }
  assert.equal((await (await request('state',{binding:false})).json()).configured,false);
  assert.equal((await request('upload',{body:new Uint8Array([42]),extra:{Origin:'https://other.invalid'}})).status,403);
  assert.equal((await request('upload',{body:new Uint8Array([42]),extra:{'X-Twin-Filename':'%2Fescape'}})).status,400);
  assert.equal((await request('upload',{body:new Uint8Array(5*1024*1024+1)})).status,413);
  const r=await request('upload',{body:new Uint8Array([60,62,42])});assert.equal(r.status,201);
  const {id}=await r.json();assert.equal(files.size,1);
  assert.equal((await request('download/'+id,{method:'GET',owner:'beta'})).status,404);
  assert.deepEqual((await (await request('list',{owner:'beta'})).json()).files,[]);
  const owned=await request('download/'+id,{method:'GET'});
  assert.equal(owned.headers.get('content-type'),'application/octet-stream');
  assert.match(owned.headers.get('content-disposition'),/^attachment;.*%28/u);
  assert.equal(await owned.text(),'<>*');
  const listing=(await (await request('list')).json()).files;
  assert.deepEqual(listing.map(f=>[f.id,f.name]),[[id,'合成文件(1).html']]);
  await request('delete',{owner:'beta',body:{id,confirm:true}});assert.equal(files.size,1);
  await request('delete',{body:{id,confirm:true}});assert.equal(files.size,0);
});
