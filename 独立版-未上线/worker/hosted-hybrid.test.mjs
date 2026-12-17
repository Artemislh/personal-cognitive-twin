import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {toNotes} from '../web/archive.js';
import worker from '../dist/server/index.js';
import {createLocalHybrid,localHybridOptions} from '../standalone/hybrid-local.mjs';
import {startPrivateGateway} from '../standalone/hybrid-gateway.mjs';
import {randomBytes} from 'node:crypto';

const owner='fixture-owner', other='fixture-not-owner';
async function check({useReal=false}={}){
  const tmp=mkdtempSync(join(tmpdir(),'twin-gateway-fixture-')), key=randomBytes(32).toString('hex');
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const DB={prepare:q=>({bind:(...a)=>({first:async()=>sql.prepare(q).get(...a),all:async()=>({results:sql.prepare(q).all(...a)}),
    run:async()=>({meta:{changes:sql.prepare(q).run(...a).changes}})})})};
  const received=[];
  const local=useReal?createLocalHybrid(localHybridOptions(),tmp):null;
  const engine={close:()=>local?.close(),search:async(query,docs)=>{
    const result=local?await local.search(query,docs):{keyword:[],vector:docs.filter(d=>d.text.includes('逐步拉长')).map(d=>d.id)};
    received.push({query,docs,result});return result;
  }};
  const gw=await startPrivateGateway({engine,key,port:0});
  const endpoint='http://127.0.0.1:'+gw.address.port+'/v1/rank';
  let trips=0;
  const environment={DB,TWIN_HYBRID_OWNER_ID:owner,TWIN_HYBRID_GATEWAY_KEY:key,
    CUSTOMER_HTTP_TWIN_HYBRID:{fetch:async req=>{
      assert.equal(req.url,'https://twin-hybrid.invalid/v1/rank');trips++;
      return fetch(new Request(endpoint,req));
    }}};
  const call=async(path,p,who=owner,env=environment)=>{
    const r=await worker.fetch(new Request('https://fixture.invalid'+path,{method:p===undefined?'GET':'POST',
      headers:{'Content-Type':'application/json','X-Twin-Request':'1',...(who?{'oai-authenticated-user-id':who}:{})},
      body:p===undefined?undefined:JSON.stringify(p)}),env);
    return {code:r.status,data:await r.json()};
  };
  const seed=async(id,text,who=owner)=>{
    const time='2024-05-21T06:36:18.000Z';
    const [part]=await toNotes({provider:'ChatGPT',id,title:'合成资料'+id,created:time,archived:true,branchKnown:true,
      messages:[{role:'assistant',text,branch:false,time}]});
    const r=await call('/api/import',{...part,raw_only:true},who);
    assert.equal(r.code,201);return r.data.id;
  };
  const ask=(message,usePrivateHybrid,who=owner,env=environment)=>call('/api/agent/chat',{
    id:crypto.randomUUID(),message,useModel:false,useContext:false,usePrivateHybrid},who,env);
  try{
    const own=await seed('delivery','连续投递失败时，应该逐步拉长两次尝试之间的间隔，例如从一秒增加到两秒、四秒。');
    await seed('geo','埃及的首都是开罗。');
    await seed('other','禁止其他账户的测试材料进入结果。',other);
    const unauth=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    assert.equal(unauth.status,401);
    const rejected=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify({query:'?',docs:[{id:'bad'}]})});
    assert.equal(rejected.status,400);
    assert.equal((await call('/api/agent/state',{})).data.hybridStatus,'private-configured');
    assert.equal((await call('/api/agent/state',{},other)).data.hybridStatus,'disabled');
    assert.equal((await call('/api/agent/state',{},owner,{DB})).data.hybridStatus,'disabled');
    const query='指数退避怎样安排重试？';
    await ask(query,false);
    await ask(query,true,other);
    await ask(query,true,null);
    await ask(query,true,owner,{DB});
    assert.equal(trips,0);
    const reply=await ask(query,true);
    assert.equal(reply.data.retrievalStatus,'hybrid');
    assert.match(reply.data.reply,/逐步拉长/u);
    assert.equal(trips,1);
    assert.equal(received[0].docs.some(x=>x.text.includes('禁止其他账户')),false);
    assert.ok(received[0].result.vector.some(id=>id.startsWith(own+'_')));
    if(useReal){
      assert.equal(received[0].result.keyword.some(id=>id.startsWith(own+'_')),false);
      assert.match((await ask('埃及首都在哪儿？',true)).data.reply,/开罗/u);
      assert.ok(received.at(-1).result.keyword.length);
      assert.ok(received.at(-1).result.vector.length);
    }
    const fake={...environment,CUSTOMER_HTTP_TWIN_HYBRID:{fetch:()=>Response.json({keyword:['9999_1'],vector:[]})}};
    assert.equal((await ask(query,true,owner,fake)).data.retrievalStatus,'basic-fallback');
    sql.prepare('DELETE FROM note_versions WHERE id=?').run(own);
    assert.equal((await call('/api/agent/state',{})).data.turns.filter(t=>t.user===query).some(t=>t.archiveHybridCitations),false);
    const current=await seed('fresh','指数退避应该逐步拉长每次重试的等待时间。');
    let pausedDuringFetch=false;
    const inFlight={...environment,CUSTOMER_HTTP_TWIN_HYBRID:{fetch:async req=>{
      const match=(await req.json()).docs.find(d=>d.id.startsWith(current+'_'));
      assert.ok(match);
      const policy=await call('/api/governor/policy',{enabled:false,confirm:true,expected:0});
      assert.equal(policy.code,200);
      pausedDuringFetch=true;
      return Response.json({keyword:[match.id],vector:[]});
    }}};
    const interrupted=(await ask(query,true,owner,inFlight)).data;
    assert.equal(pausedDuringFetch,true);
    assert.equal(interrupted.mode,'paused');
    assert.equal(interrupted.retrievalStatus,undefined);
    assert.deepEqual(interrupted.sources,[]);
    assert.doesNotMatch(interrupted.reply,/逐步拉长/u);
    const before=trips;await ask(query,true);assert.equal(trips,before);
  }finally{await gw.close();sql.close();rmSync(tmp,{recursive:true,force:true});}
}
test('hosted Worker uses the private gateway only for owner-approved turns',()=>check());
test('hosted Worker → test tunnel → private gateway → real Meilisearch/Qdrant/BGE',
  {skip:process.env.TWIN_HYBRID!=='1',timeout:60000},()=>check({useReal:true}));
