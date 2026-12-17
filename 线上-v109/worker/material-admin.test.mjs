import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import app from '../dist/server/index.js';
import {validateBackup} from '../web/backup-validation.mjs';
test('material settings, exact preview offsets, isolated version restore and backup compatibility',async()=>{
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  try{
    const DB={prepare:q=>({bind:(...a)=>({first:async()=>sqlite.prepare(q).get(...a),all:async()=>({results:sqlite.prepare(q).all(...a)}),run:async()=>({meta:{changes:sqlite.prepare(q).run(...a).changes}})})})};
    async function req(path,p,owner='fixture'){
      const r=await app.fetch(new Request('https://fixture.invalid'+path,{method:p?'POST':'GET',headers:{'oai-authenticated-user-id':owner,
        'X-Twin-Request':'1','Content-Type':'application/json'},body:p?JSON.stringify(p):undefined}),{DB,TWIN_OFFLINE:true});
      return {status:r.status,data:await r.json()};
    }
    const m=(op,p,owner)=>req('/api/material-admin/'+op,p,owner);
    assert.equal((await m('state',{})).data.storage.active,'sqlite');
    assert.equal((await m('settings',{confirm:true,profile:{parser:'lines',target:161,overlap:35}})).status,200);
    const body=('第一行😀\r\n第二行正文\r\n\r\n# 标题\n').repeat(35);
    const chunks=(await m('preview',{body})).data.chunks;
    assert.ok(chunks.length>2);
    for(const c of chunks){assert.equal(c.text,body.slice(c.start,c.end));assert.ok(c.endLine>=c.startLine);}
    assert.equal((await m('state',{},'other')).data.profile.target,600);
    const store=body=>req('/api/import',{source:'plain',title:'合成原文',body,raw_only:true});
    const old=(await store('第一版')).data.id, recent=(await store('第二版')).data.id;
    assert.equal((await m('versions',{id:old},'other')).status,404);
    assert.equal((await m('restore',{id:old,current:old,confirm:true})).status,409);
    const restored=(await m('restore',{id:old,current:recent,confirm:true})).data;
    assert.equal(restored.revision,3);
    assert.equal((await m('revision',{id:recent})).data.body,'第二版');
    assert.equal((await m('revision',{id:restored.id})).data.body,'第一版');
    const exported=(await req('/api/export')).data;
    assert.ok(exported.records.some(r=>r.source_key==='~material-config-default'));
    await validateBackup(exported);
  }finally{sqlite.close();}
});
