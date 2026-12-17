import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import worker from '../dist/server/index.js';
import {restoreLocal,validateExport} from '../scripts/restore-local.mjs';
const schema=readFileSync(new URL('../drizzle/0000_knowledge.sql',import.meta.url),'utf8');
function D1(sql){
  return {prepare(query){return {bind(...args){return {
    first:async()=>sql.prepare(query).get(...args),
    all:async()=>({results:sql.prepare(query).all(...args)}),
    run:async()=>({meta:{changes:sql.prepare(query).run(...args).changes}})
  };}};}};
}
const key='/api/personal-space';
function rpc(sql,owner,path=key,payload,headers={}){
  const body=payload!==undefined;
  return worker.fetch(new Request('https://fixture.invalid'+path,{
    method:body?'POST':'GET',body:body?JSON.stringify(payload):undefined,
    headers:{...(owner?{'oai-authenticated-user-id':owner}:{}),
      ...(body?{'X-Twin-Request':'1','Content-Type':'application/json'}:{}),...headers}
  }),{DB:D1(sql)});
}
const shape={name:'研发与学习',description:'仅用于本地测试。\n第二行',start:'graph'};
const write=(settings=shape,expectedRevision=0,confirm=true)=>({confirm,settings,expectedRevision});
test('personal space is owner scoped, revision protected and safe against invalid writes',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(schema);
    assert.equal((await rpc(sql,'')).status,401);
    assert.equal((await rpc(sql,'','/personal-space.mjs')).status,401);
    assert.equal((await rpc(sql,'owner','/personal-space.mjs')).status,200);
    assert.deepEqual(await (await rpc(sql,'owner')).json(),{revision:0,settings:{name:'私人工作区',description:'',start:'dialogue'}});
    assert.equal((await rpc(sql,'owner',key,write(shape,0,false))).status,400);
    assert.equal((await rpc(sql,'owner',key,write(),{Origin:'https://attacker.invalid'})).status,403);
    assert.equal((await rpc(sql,'owner',key,write(),{'X-Twin-Request':''})).status,403);
    for(const change of [{name:''},{name:'a'.repeat(41)},{name:'an\u202Eame'},{description:'a'.repeat(241)},
        {start:'javascript:alert(1)'},{owner:'another-owner'},{secret:'fake-key'},{sharing:true}]){
      assert.equal((await rpc(sql,'owner',key,write({...shape,...change}))).status,400);
    }
    assert.equal((await rpc(sql,'owner',key,{...write(),owner:'stranger'})).status,400);
    assert.equal((await rpc(sql,'owner',key,write())).status,201);
    assert.deepEqual(await (await rpc(sql,'owner')).json(),{revision:1,settings:shape});
    assert.equal((await (await rpc(sql,'another-owner')).json()).revision,0);
    assert.equal((await rpc(sql,'owner',key,write({...shape,name:'过期版本'}))).status,409);
    assert.equal((await (await rpc(sql,'owner',key,write(shape,1))).json()).unchanged,true);
    assert.equal((await rpc(sql,'another-owner',key,write({...shape,name:'第二个用户'}))).status,201);
    assert.deepEqual((await (await rpc(sql,'owner','/api/graph')).json()).sources,[]);
    assert.deepEqual((await (await rpc(sql,'owner','/api/search?q=研发')).json()).matches,[]);
    const id=sql.prepare('SELECT id FROM note_versions WHERE owner=?').get('owner').id;
    assert.equal((await rpc(sql,'owner','/api/source/'+id)).status,404);
    assert.equal((await (await rpc(sql,'owner','/api/delete',{id,confirm:true})).json()).deleted,0);
    const races=await Promise.all(['一','二'].map(name=>rpc(sql,'owner',key,write({...shape,name},1))));
    assert.deepEqual(races.map(r=>r.status).sort(),[201,409]);
    assert.equal((await (await rpc(sql,'owner')).json()).revision,2);
  }finally{sql.close();}
});
test('personal space restores to a new database and malformed reserved rows fail backup validation',async()=>{
  const sql=new DatabaseSync(':memory:'),dir=mkdtempSync(join(tmpdir(),'space-restore-'));
  try{
    sql.exec(schema);
    await rpc(sql,'owner',key,write());
    await rpc(sql,'other',key,write({...shape,name:'另一个人'}));
    const backup=await (await rpc(sql,'owner','/api/export')).json();
    assert.equal(backup.records.length,1);
    assert.equal(backup.records[0].source_key,'~personal-space-v1');
    const path=join(dir,'new.sqlite');
    assert.equal(restoreLocal(backup,path),1);
    const restored=new DatabaseSync(path);
    try{assert.deepEqual(await (await rpc(restored,'local-owner')).json(),{revision:1,settings:shape});}finally{restored.close();}
    for(const patch of [{body:JSON.stringify({...shape,sharing:true})},{title:'误导性标题'},{facts:[{}]}]){
      const bad=structuredClone(backup);Object.assign(bad.records[0],patch);
      assert.throws(()=>validateExport(bad),/个人空间设置备份格式无效/u);
    }
  }finally{sql.close();rmSync(dir,{recursive:true,force:true});}
});
