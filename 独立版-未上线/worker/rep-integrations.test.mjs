import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from '../dist/server/index.js';
function fixture(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
 const DB={prepare:q=>({bind:(...a)=>({first:async()=>sql.prepare(q).get(...a),
  all:async()=>({results:sql.prepare(q).all(...a)}),run:async()=>({meta:{changes:sql.prepare(q).run(...a).changes}})})})};
 const call=async(path,data,owner='owner-a',env={})=>{
  const r=await worker.fetch(new Request('https://fixture.invalid'+path,{method:data===undefined?'GET':'POST',
    headers:{...(owner?{'oai-authenticated-user-id':owner}:{}),'Content-Type':'application/json','X-Twin-Request':'1'},
    body:data===undefined?undefined:JSON.stringify(data)}),{DB,...env});
  return {status:r.status,body:await r.json()};
 };
 const mcp=(method,params,owner,env)=>call('/mcp',{jsonrpc:'2.0',id:1,method,params},owner,env);
 return {call,mcp,sql};
}
test('MCP permits explicit per-Skill read access only; default and pause are fail-closed',async()=>{
 const f=fixture();
 try{
  assert.equal((await f.mcp('tools/list',{},null)).status,401);
  assert.equal((await f.mcp('tools/list',{},'owner-a',{TWIN_OFFLINE:true})).status,404);
  assert.deepEqual((await f.mcp('server/discover')).body.result.supportedVersions,['2026-07-28']);
  const list=async owner=>JSON.parse((await f.mcp('tools/call',{name:'list_enabled_skills'},owner)).body.result.content[0].text).skills;
  assert.deepEqual(await list('owner-a'),[]);
  const cmd={action:'put-skill',expected:0,confirm:true,skill:{name:'check-sources',description:'证据核对',steps:['检查来源。','核对原文。'],active:true,mcp:false}};
  assert.equal((await f.call('/api/rep-integrations',cmd)).status,200);
  assert.deepEqual(await list('owner-a'),[]);
  assert.equal((await f.call('/api/rep-integrations',{...cmd,expected:1,skill:{...cmd.skill,mcp:true}})).status,200);
  assert.deepEqual(await list('owner-a'),[{name:'check-sources'}]);assert.deepEqual(await list('owner-b'),[]);
  const one=await f.mcp('tools/call',{name:'get_skill_checklist',arguments:{name:'check-sources'}});
  assert.equal(JSON.parse(one.body.result.content[0].text).execution,'not-executed');
  assert.ok((await f.mcp('tools/call',{name:'get_skill_checklist',arguments:{name:'check-sources'}},'owner-b')).body.result.isError);
  assert.equal((await f.call('/api/rep-integrations',cmd)).status,409);
  const leak=f.sql.prepare("SELECT id FROM note_versions WHERE source_key='~rep-integrations-v1'").get();
  assert.equal((await f.call('/api/source/'+leak.id)).status,404);
  assert.equal((await f.call('/api/rep-integrations',{action:'remove-skill',expected:2,confirm:true,name:'check-sources'})).status,200);
  assert.deepEqual(await list('owner-a'),[]);
 }finally{f.sql.close();}
});
test('Web search only sends an explicitly approved typed query to fixed endpoint and never persists it',async()=>{
 const f=fixture(),native=globalThis.fetch;const called=[];
 globalThis.fetch=async(url,init)=>{
  called.push({url:String(url),init});
  if(String(url).startsWith('https://zh.wikipedia.org/'))return Response.json({query:{search:[{title:'Java',pageid:123,snippet:'<b>公开条目</b>'}]}});
  return Response.json({web:{results:[{title:'<b>可核对标题</b>',url:'https://example.org/a',description:'<i>摘要</i>'},{title:'不安全',url:'javascript:alert(1)'}]}});
 };
 try{
  const env={TWIN_BRAVE_SEARCH_KEY:'synthetic-fixture-key-not-real'};
  const s={action:'search',confirm:true,provider:'Brave Search',query:'Java 编译器公开发布说明'};
  assert.equal((await f.call('/api/rep-integrations',s,'owner-a',env)).status,503);
  assert.equal(called.length,0);
  assert.equal((await f.call('/api/rep-integrations',{action:'web-settings',expected:0,confirm:true,enabled:true},'owner-a',env)).status,200);
  for(const bad of [{...s,confirm:false},{...s,query:'api_key: sample-secret'}, {...s,archive:1}]){
   assert.equal((await f.call('/api/rep-integrations',bad,'owner-a',env)).status,400);
  }
  assert.equal(called.length,0);
  const result=await f.call('/api/rep-integrations',s,'owner-a',env);
  assert.equal(result.status,200);
  assert.deepEqual(result.body.results,[{title:'可核对标题',url:'https://example.org/a',snippet:'摘要'}]);
  assert.match(called[0].url,/^https:\/\/api\.search\.brave\.com\//u);
  assert.equal(called[0].init.redirect,'error');assert.equal(JSON.parse(called[0].init.body).q,s.query);
  assert.equal((await f.call('/api/rep-integrations',s)).status,409);
  const wiki=await f.call('/api/rep-integrations',{...s,provider:'维基百科'});
  assert.equal(wiki.body.results[0].url,'https://zh.wikipedia.org/wiki/?curid=123');
  assert.equal(new URL(called[1].url).searchParams.get('srsearch'),s.query);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE body LIKE ?").get('%'+s.query+'%').n,0);
 }finally{globalThis.fetch=native;f.sql.close();}
});
