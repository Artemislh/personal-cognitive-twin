import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createLocalHybrid,localHybridOptions} from '../standalone/hybrid-local.mjs';
import {scopedHybridCoordinator} from '../experiments/scoped-hybrid/coordinator.mjs';

test('two private libraries keep separate current evidence through a failed and retried real dual-index generation',
  {skip:process.env.TWIN_HYBRID!=='1',timeout:65000},async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE kb(owner TEXT,base TEXT, revision INTEGER, ticket INTEGER, profile TEXT, active TEXT, PRIMARY KEY(owner,base));
      CREATE TABLE docs(owner TEXT,base TEXT,source TEXT,version INTEGER, page INTEGER, title TEXT, original TEXT, PRIMARY KEY(owner,base,source));`);
  const profile={parser:'paragraphs',target:600,overlap:20};
  const config=localHybridOptions(), nonce=randomUUID();
  const get=(o,b)=>db.prepare('SELECT * FROM kb WHERE owner=? AND base=?').get(o,b);
  const input=(o,b)=>db.prepare('SELECT source,version,page,title,original FROM docs WHERE owner=? AND base=? ORDER BY source').all(o,b);
  for(const [o,b,source,text] of [
    ['alice','A','a1','指数退避应逐步拉长重试间隔，先等一秒再等两秒。'],
    ['alice','B','b1','指数退避应逐步拉长重试间隔，演练先等九秒。'],
    ['bob','A','private','指数退避应逐步拉长重试间隔，先等十秒。']]){
    db.prepare('INSERT INTO kb VALUES(?,?,1,0,?,NULL)').run(o,b,JSON.stringify(profile));
    db.prepare('INSERT INTO docs VALUES(?,?,?,1,2,?,?)').run(o,b,source,'同名手册',text+'\n\n'+'另附补充说明。'.repeat(31));
  }
  const store={
    async begin(o,b){
      const row=db.prepare('UPDATE kb SET ticket=ticket+1 WHERE owner=? AND base=? RETURNING *').get(o,b);
      return row?{revision:row.revision,ticket:row.ticket,profile:JSON.parse(row.profile),sources:input(o,b)}:null;
    },
    async promote(o,b,snap,pin){
      if(JSON.stringify(input(o,b))!==JSON.stringify(snap.sources))return false;
      return db.prepare('UPDATE kb SET active=? WHERE owner=? AND base=? AND revision=? AND ticket=?')
        .run(JSON.stringify(pin),o,b,snap.revision,snap.ticket).changes===1;
    },
    async active(o,b){return JSON.parse(get(o,b)?.active??'null');},
    async verify(o,b){return get(o,b)?new Map(input(o,b).map(x=>[x.source,x])):null;}
  };
  const ephemeral=new Map();
  let onBetween=async()=>{};
  const engineFor=(scope,generation)=>{
    const key=nonce+'|'+scope+'|'+generation, e=createLocalHybrid(config,key);
    ephemeral.set(key,true);
    return {...e,buildGeneration:docs=>e.buildGeneration(docs,onBetween)};
  };
  const c=scopedHybridCoordinator({store,engineFor,model:'bge-small-zh-v1.5'});
  const query='指数退避如何安排重试间隔？';
  const search=b=>c.search('alice',b,query);
  try{
    const startA=await c.rebuild('alice','A'), startB=await c.rebuild('alice','B');
    assert.equal(startA.state,'ready');assert.equal(startB.state,'ready');
    assert.match((await search('A')).evidence[0].text,/一秒/u);
    assert.match((await search('B')).evidence[0].text,/九秒/u);
    assert.deepEqual(await c.search('bob','B',query),{state:'not-indexed',evidence:[]});
    db.prepare('UPDATE kb SET revision=2,profile=? WHERE owner=? AND base=?')
      .run(JSON.stringify({...profile,parser:'lines',target:160}),'alice','A');
    let between=false;
    onBetween=async()=>{
      between=true;
      assert.equal((await search('A')).generation,startA.generation);
      assert.equal((await search('B')).generation,startB.generation);
      throw Error('simulated vector build failure after actual lexical commit');
    };
    assert.equal((await c.rebuild('alice','A')).state,'failed');
    assert.equal(between,true);
    assert.equal((await search('A')).generation,startA.generation);
    onBetween=async()=>{};
    const again=await c.rebuild('alice','A'), found=await search('A');
    assert.equal(again.state,'ready');assert.equal(found.generation,again.generation);
    assert.equal((await search('B')).generation,startB.generation);
    const best=found.evidence[0], current=input('alice','A')[0];
    assert.equal(best.source,'a1');assert.equal(best.page,2);
    assert.equal(best.text,current.original.slice(best.start,best.end));
    assert.ok(best.end<=160);
    db.prepare('UPDATE docs SET version=2 WHERE owner=? AND base=? AND source=?').run('alice','A','a1');
    assert.deepEqual((await search('A')).evidence,[]);
    assert.match((await search('B')).evidence[0].text,/九秒/u);
    // A later parser update supersedes an in-flight build even if both physical indexes finish.
    onBetween=async()=>db.prepare('UPDATE kb SET revision=revision+1 WHERE owner=? AND base=?').run('alice','A');
    assert.equal((await c.rebuild('alice','A')).state,'superseded');
    assert.equal((await search('A')).generation,again.generation);
  }finally{
    for(const key of ephemeral.keys()){
      const e=createLocalHybrid(config,key);
      try{await e.dropGeneration();}finally{e.close();}
    }
    db.close();
  }
});

test('equal-dimensional embedding revisions activate with their own indexes, never by shape',
  {skip:process.env.TWIN_HYBRID!=='1',timeout:55000},async()=>{
  const config=localHybridOptions(), nonce=randomUUID();
  const profile={parser:'paragraphs',target:600,overlap:20};
  const docs=(suffix)=>[
    {source:'correct'+suffix,version:1,page:1,title:'同名资料',original:'星河编码：保留本库证据。'},
    {source:'decoy'+suffix,version:1,page:2,title:'同名资料',original:'极光归档：这个段落是干扰项。'}
  ];
  const row=(suffix)=>({embeddingRevision:'test-m1@fixed',revision:1,chat:'old',ticket:0,profile,sources:docs(suffix),pin:null});
  const rows={A:row('A'),B:row('B')};
  const store={
    async begin(o,b){const r=o==='alice'&&rows[b];return r?{...r,ticket:++r.ticket}:null;},
    async promote(o,b,s,p){
      const r=rows[b];
      if(r.ticket!==s.ticket||r.revision!==s.revision||r.embeddingRevision!==s.embeddingRevision||
        JSON.stringify(r.sources)!==JSON.stringify(s.sources))return false;
      r.pin=p;return true;
    },
    async active(o,b){return o==='alice'?rows[b]?.pin:null;},
    async verify(o,b){return o==='alice'?new Map(rows[b].sources.map(d=>[d.source,d])):null;}
  };
  const m1='test-m1@fixed',m2='test-m2@fixed', available=new Set([m1,m2]);
  const touched=[], allocated=new Set();
  let failure=false, onBetween=()=>{};
  const engineFor=(scope,generation,name)=>{
    const key=nonce+'|'+scope+'|'+generation;
    allocated.add(key);
    const e=createLocalHybrid(config,key,{dimensions:2,close(){},async embed(texts,role){
      touched.push([name,role]);
      if(!available.has(name))throw Error('embedder unavailable');
      return texts.map(text=>{
        const correct=role==='query'||text.includes('星河编码');
        return (correct===(name===m1))?[1,0]:[0,1];
      });
    }});
    return {...e,buildGeneration:xs=>e.buildGeneration(xs,async()=>{await onBetween();if(failure)throw Error('staged failure');})};
  };
  const factory=(models)=>scopedHybridCoordinator({store,engineFor,model:m1,models});
  let c=factory([m1,m2]);
  // Vector-only paraphrase contains none of the indexed words.
  const search=(b)=>c.search('alice',b,'retrievalproxyzzz');
  const desired=(b,embeddingRevision)=>{rows[b].embeddingRevision=embeddingRevision;rows[b].revision++;};
  try{
    const a=await c.rebuild('alice','A'), b=await c.rebuild('alice','B');
    assert.equal(a.state,'ready');assert.equal(b.state,'ready');
    assert.equal((await search('A')).evidence[0].source,'correctA');
    const aScope=createHash('sha256').update(JSON.stringify(['alice','A'])).digest('hex');
    const wrong=engineFor(aScope,a.generation,m2);
    try {
      const mixed=await wrong.rankGeneration('retrievalproxyzzz');
      assert.equal(rows.A.pin.spans.find(s=>s.id===mixed.vector[0]).source,'decoyA');
    }finally{wrong.close();}
    desired('A',m2);
    assert.equal((await search('A')).generation,a.generation);
    assert.deepEqual(touched.at(-1),[m1,'query']);
    failure=true;
    assert.equal((await c.rebuild('alice','A')).state,'failed');
    assert.equal((await search('A')).evidence[0].source,'correctA');
    failure=false;
    const applied=await c.rebuild('alice','A');
    assert.equal(applied.state,'ready');
    assert.equal(rows.A.pin.model,m2);
    assert.equal((await search('A')).evidence[0].source,'correctA');
    assert.deepEqual(touched.at(-1),[m2,'query']);
    rows.A.chat='other';
    assert.equal((await search('A')).generation,applied.generation);
    assert.equal((await search('B')).generation,b.generation);
    assert.deepEqual(touched.at(-1),[m1,'query']);
    available.delete(m1);
    const offline=await c.search('alice','B','星河编码');
    assert.equal(offline.state,'lexical-only');assert.equal(offline.evidence[0].source,'correctB');
    c=factory([m2]);
    const before=touched.length;
    assert.equal((await c.search('alice','B','星河编码')).state,'lexical-only');
    assert.equal(touched.length,before);
    assert.equal((await c.rebuild('alice','B')).state,'model-unavailable');
    available.add(m1);c=factory([m1,m2]);
    desired('A',m1);onBetween=()=>desired('A',m2);
    assert.equal((await c.rebuild('alice','A')).state,'superseded');
    rows.A.sources.shift();
    assert.deepEqual((await search('A')).evidence,[]);
  }finally{
    for(const key of allocated){
      const e=createLocalHybrid(config,key);
      try{await e.dropGeneration();}finally{e.close();}
    }
  }
});
