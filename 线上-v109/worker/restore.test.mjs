import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {runInNewContext} from 'node:vm';
import {createHash} from 'node:crypto';
import {backupPayload,inspectBackup} from '../web/backup-validation.mjs';
import {compareRecoverySnapshots} from '../web/backup-restore-plan.mjs';
import {parseMemoryClause} from '../web/memory-clause-format.mjs';
import {restoreLocal} from '../scripts/restore-local.mjs';
import {toNotes} from '../web/archive.js';
import {archiveRecords} from '../web/archive-format.mjs';
import app from '../dist/server/index.js';

test('Whole snapshot preflight compares histories and graph references locally without a merge or writes',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'twin-whole-preflight-'));
  const a=new DatabaseSync(':memory:'),blank=new DatabaseSync(':memory:');
  const schema=readFileSync('drizzle/0000_knowledge.sql','utf8');a.exec(schema);blank.exec(schema);
  let b;
  const use=sql=>({prepare(q){return{bind(...v){return{first:async()=>sql.prepare(q).get(...v),all:async()=>({results:sql.prepare(q).all(...v)}),run:async()=>({meta:sql.prepare(q).run(...v).changes})}}}}});
  const req=(db,path,p)=>app.fetch(new Request('https://test.invalid'+path,{method:p?'POST':'GET',headers:{
    'oai-authenticated-user-id':'local-owner','x-twin-request':'1','content-type':'application/json'},body:p?JSON.stringify(p):undefined}),{DB:use(db)});
  const json=async(...args)=>{const res=await req(...args);assert.ok(res.ok,res.status);return res.json();};
  const backup=db=>json(db,'/api/export');
  const note=(db,source,body)=>json(db,'/api/import',{source,title:source,body,raw_only:true});
  try{
    const marker='私密模拟原话不能出现在预检回执';
    await note(a,'起草成两版','待补原句');
    await note(a,'将分叉','首版');
    const chat=await json(a,'/api/agent/chat',{id:crypto.randomUUID(),message:'我已决定：虚构恢复门槛：'+marker+'。'});
    assert.equal((await json(a,'/api/twin/confirm',{source:chat.id,line:2,topic:'虚构恢复门槛',expected:0,confirm:true})).saved,true);
    const base=await backup(a),targetPath=join(dir,'distinct.sqlite');
    restoreLocal(base,targetPath);b=new DatabaseSync(targetPath);
    await note(a,'将分叉','源库版本');await note(b,'将分叉','目标版本');
    await note(a,'起草成两版','收尾原句');
    const sid=(await note(a,'独立原文','源库独有')).id;
    // Avoid an accidental row-ID collision in this fixture's target-only row.
    b.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='note_versions'").run(sid+10);
    await note(b,'目标独有','目标库独有');
    const source=await backup(a),target=await backup(b),empty=await backup(blank);
    const actual=await compareRecoverySnapshots(source,target);
    assert.deepEqual(actual.histories,{exact:3,missing:1,different:1,conflict:1,targetOnly:1});
    assert.deepEqual(actual.evidence,{exact:1,missing:0,conflict:0});
    const fresh=await compareRecoverySnapshots(source,empty);
    assert.equal(fresh.histories.missing,6);assert.equal(fresh.evidence.missing,1);
    assert.deepEqual((await compareRecoverySnapshots(source,source)).histories,{exact:6,missing:0,different:0,conflict:0,targetOnly:0});
    const broken=structuredClone(source);broken.records=broken.records.filter(r=>r.id!==chat.id);
    await assert.rejects(compareRecoverySnapshots(broken,target),/待恢复备份.*断开/u);
    const duplicate=structuredClone(target);duplicate.records.push(duplicate.records[0]);
    await assert.rejects(compareRecoverySnapshots(source,duplicate),/目标备份.*重复/u);
    const worker=await req(a,'/backup/check-worker.js');
    assert.match(worker.headers.get('content-security-policy'),/connect-src 'none'/u);
    let returned;const self={postMessage:x=>{returned=JSON.parse(JSON.stringify(x));}};
    runInNewContext(await worker.text(),{self,TextDecoder,TextEncoder,crypto,fetch:()=>{throw Error('must remain offline');}});
    await self.onmessage({data:{op:'compare',source:new File([JSON.stringify(source)],'incoming.json'),target:new File([JSON.stringify(target)],'target.json')}});
    assert.deepEqual(returned,{comparison:actual});assert.doesNotMatch(JSON.stringify(returned),new RegExp(marker,'u'));
    assert.deepEqual((await backup(a)).records,source.records);assert.deepEqual((await backup(b)).records,target.records);
  }finally{a.close();b?.close();blank.close();rmSync(dir,{recursive:true,force:true});}
});

test('Local restore checks memory value, state and selected original role rather than trusting valid IDs or digests',async()=>{
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const DB={prepare(q){return{bind(...v){return{first:async()=>sql.prepare(q).get(...v),all:async()=>({results:sql.prepare(q).all(...v)}),run:async()=>({meta:sql.prepare(q).run(...v).changes})}}}}};
  const request=(path,p)=>app.fetch(new Request('https://test.invalid'+path,{method:p?'POST':'GET',headers:{
    'oai-authenticated-user-id':'local-owner','x-twin-request':'1','content-type':'application/json'},body:p?JSON.stringify(p):undefined}),{DB});
  const post=async(...args)=>{const r=await request(...args);assert.ok(r.ok,r.status);return r.json();};
  const dir=mkdtempSync(join(tmpdir(),'memory-provenance-'));
  try{
    const speak=message=>post('/api/agent/chat',{id:crypto.randomUUID(),message});
    const utterance='  我已决定：虚构原主题：先核对备份。；我偏好：虚构显示：每周一次。  \r\n我正在考虑：虚构后续：立即上线。';
    const said=await speak(utterance);
    const [sliced]=(await post('/api/twin/propose',{source:said.id})).choices;
    const commit=(source,line,topic,extra={})=>post('/api/twin/confirm',{source,line,topic,expected:0,confirm:true,...extra});
    assert.ok((await commit(said.id,sliced.line,'自定义显示名称',{span:sliced.span})).saved);
    const handwritten=await post('/api/import',{source:'owner-note',title:'虚构随记',body:'我计划：学习计划：周末复习。',raw_only:true});
    assert.ok((await commit(handwritten.id,1,'资料里的计划')).saved);
    const same='我已决定：虚构归档主题：先恢复再上线。';
    const [arc]=await toNotes({provider:'ChatGPT',id:'restore-provenance',title:'旧记录',archived:true,branchKnown:true,created:'',
      messages:[{role:'user',branch:false,text:same,time:'2024-05-01T09:00:00.000Z',attachmentCount:0},
        {role:'assistant',branch:false,text:same,time:'2024-05-01T09:00:05.000Z',attachmentCount:0},
        {role:'user',branch:true,text:same,time:'2024-05-01T09:00:10.000Z',attachmentCount:0}]});
    const archive=await post('/api/import',arc),[selected,assistant,alternate]=archiveRecords(arc.body);
    assert.ok((await commit(archive.id,selected.line,'归档确认主题')).saved);
    const backup=await post('/api/export');
    const resign=s=>{s.sha256=createHash('sha256').update(backupPayload(s.captured_at,s.records)).digest('hex');return s;};
    const modify=(topic,change)=>{
      const snapshot=structuredClone(backup),row=snapshot.records.find(r=>r.source_key==='~memory-'+topic),data=JSON.parse(row.body);
      Object.assign(data,change);row.body=JSON.stringify(data);
      row.facts[0]={line_no:data.line,subject:'我',relation:data.topic,object:data.value,source:data.source,...(data.span?{span:data.span}:{})};
      return resign(snapshot);
    };
    assert.equal((await inspectBackup(backup)).restore.blocked,false);
    assert.equal(restoreLocal(backup,join(dir,'valid.sqlite')),backup.records.length);
    const historicalWhole=modify('自定义显示名称',{span:undefined,value:parseMemoryClause(utterance.split('\r\n')[0]).value});
    assert.equal(restoreLocal(historicalWhole,join(dir,'old-whole-line.sqlite')),backup.records.length);
    const stale=[modify('自定义显示名称',{value:'立即上线'}),modify('资料里的计划',{state:'decided'}),
      modify('自定义显示名称',{line:3,span:undefined}),modify('归档确认主题',{line:assistant.line}),modify('归档确认主题',{line:alternate.line})];
    for(const [i,snapshot] of stale.entries()){
      const file=join(dir,'bad-'+i+'.sqlite');
      assert.throws(()=>restoreLocal(snapshot,file),/记忆.*原话/u);assert.equal(existsSync(file),false);
      await assert.rejects(inspectBackup(snapshot),/记忆.*原话/u);
    }
    const legacy=modify('归档确认主题',{line:1});
    legacy.records.find(x=>x.id===archive.id).body=same;
    resign(legacy);
    assert.equal((await inspectBackup(legacy)).stats.unattributedMemoryVersions,1);
    const file=join(dir,'legacy.sqlite');assert.throws(()=>restoreLocal(legacy,file),/说话人标记/u);assert.equal(existsSync(file),false);
  }finally{sql.close();rmSync(dir,{recursive:true,force:true});}
});

test('An actual Site export restores to a new local database without touching the existing one',async()=>{
  const src=new DatabaseSync(':memory:');src.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const use=sql=>({prepare(q){return{bind(...a){return{first:async()=>sql.prepare(q).get(...a),all:async()=>({results:sql.prepare(q).all(...a)}),run:async()=>({meta:sql.prepare(q).run(...a)})}}}}});
  async function rpc(sql,path,p){const r=await app.fetch(new Request('https://test.invalid'+path,{method:p?'POST':'GET',
    headers:{'oai-authenticated-user-id':'local-owner','content-type':'application/json','x-twin-request':'1'},body:p?JSON.stringify(p):undefined}),{DB:use(sql)});return r.json();}
  const [archive]=await toNotes({provider:'ChatGPT',id:'restore-v2',title:'记录',archived:true,branchKnown:true,created:'',
    messages:[{role:'user',text:'我确认：复盘安排：星期五。　\r\n尾行。',branch:false,time:'',attachmentCount:0}]});
  const {body}=archive, line=archiveRecords(body)[0].line;
  const a=await rpc(src,'/api/import',archive);
  assert.equal((await rpc(src,'/api/twin/confirm',{source:a.id,line,topic:'复盘安排',expected:0,confirm:true})).saved,true);
  const b=await rpc(src,'/api/import',{source:'test-correction',title:'更正',body:'我确认：复盘安排：星期六。',raw_only:true});
  const approved=await rpc(src,'/api/twin/history',{topic:'复盘安排'});
  assert.equal((await rpc(src,'/api/twin/confirm',{source:b.id,line:1,topic:'复盘安排',expected:1,expectedId:approved.entries[0].id,confirm:true})).saved,true);
  const queued=await rpc(src,'/api/agent/chat',{id:crypto.randomUUID(),message:'我在考虑：练习地点：图书馆。'});
  assert.equal((await rpc(src,'/api/learning/inbox',{})).items[0].source,queued.id);
  await rpc(src,'/api/learning/dismiss',{source:queued.id,line:2,hidden:true,confirm:true});
  const exported=await rpc(src,'/api/export');
  const tmp=mkdtempSync(join(tmpdir(),'twin-restore-')), file=join(tmp,'new.sqlite'), bad=join(tmp,'bad.sqlite');
  try{
    assert.equal(restoreLocal(exported,file),exported.records.length);
    assert.throws(()=>restoreLocal(exported,file),/不会覆盖/u);
    const dst=new DatabaseSync(file);
    assert.deepEqual((await rpc(dst,'/api/export')).records,exported.records);
    assert.deepEqual(await rpc(dst,'/api/graph?history=1'),await rpc(src,'/api/graph?history=1'));
    assert.equal((await rpc(dst,'/api/source/'+a.id)).body,body);
    assert.deepEqual(await rpc(dst,'/api/learning/inbox',{hidden:true}),await rpc(src,'/api/learning/inbox',{hidden:true}));
    assert.equal((await inspectBackup(exported)).checksum,'verified');
    dst.close();
    const damaged=structuredClone(exported);damaged.records=damaged.records.filter(r=>r.id!==a.id);
    assert.throws(()=>restoreLocal(damaged,bad),/断开/u);assert.equal(existsSync(bad),false);
  }finally{src.close();rmSync(tmp,{recursive:true,force:true});}
});


test('Snapshots distinguish pre/post revocation and downloadable local recovery does not alter live state',async()=>{
  const src=new DatabaseSync(':memory:');src.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const dir=mkdtempSync(join(tmpdir(),'twin-snapshot-'));
  const DB=sql=>({prepare(q){return{bind(...a){return{first:async()=>sql.prepare(q).get(...a),all:async()=>({results:sql.prepare(q).all(...a)}),run:async()=>({meta:sql.prepare(q).run(...a).changes})}}}}});
  async function req(path,p,db=src,owner='local-owner'){
    return app.fetch(new Request('https://test.invalid'+path,{method:p?'POST':'GET',
      headers:{...(owner?{'oai-authenticated-user-id':owner}:{}),'content-type':'application/json','x-twin-request':'1'},body:p?JSON.stringify(p):undefined}),{DB:DB(db)});
  }
  const rpc=async(...args)=>(await req(...args)).json();
  const ask=(message,db)=>rpc('/api/agent/chat',{id:crypto.randomUUID(),message},db);
  const srcPath=join(dir,'backup.json'),kitPath=join(dir,'restore-twin.mjs');
  const newDb=join(dir,'newer.sqlite'),olderPath=join(dir,'older.sqlite');
  try{
    const raw='背包颜色：紫色款。背包样式：紫色款。  ';
    const {id:bad}=await rpc('/api/import',{source:'synthetic-revocation-example',title:'初稿',body:raw,raw_only:true});
    const first=await ask('背包颜色');
    const direct={source:first.id,citation:bad,kind:'evidence'};
    await rpc('/api/control/feedback',direct);
    const phrase='背包样式', request={turn:first.id,citation:bad,phrase};
    const {stamp}=await rpc('/api/control/link',{...request,action:'preview'});
    assert.ok(stamp);
    await rpc('/api/control/link',{...request,action:'enable',stamp,confirm:true});
    const older=await rpc('/api/export');
    assert.equal((await inspectBackup(older)).stats.activeLinks,1);
    await rpc('/api/control/feedback',{...direct,active:false});
    const newer=await rpc('/api/export');
    const viewed=await inspectBackup(newer);
    assert.equal(viewed.stats.activeLinks,0);assert.equal(viewed.stats.feedbackLinks,1);
    assert.ok(Date.parse(viewed.capturedAt)>=Date.parse(older.captured_at));
    const legacy=await inspectBackup({version:1,records:older.records});
    assert.equal(legacy.capturedAt,null);assert.equal(legacy.checksum,'legacy');
    assert.equal((await req('/backup/restore-twin.mjs',null,src,null)).status,401);
    const kit=await req('/backup/restore-twin.mjs');
    assert.match(kit.headers.get('content-disposition'),/attachment/u);
    writeFileSync(kitPath,await kit.text());writeFileSync(srcPath,JSON.stringify(newer));
    const tool=spawnSync(process.execPath,[kitPath,srcPath,newDb],{encoding:'utf8'});
    assert.equal(tool.status,0,tool.stderr);
    assert.match(tool.stdout,/线上数据未修改/u);
    assert.notEqual(spawnSync(process.execPath,[kitPath,srcPath,newDb]).status,0);
    const restored=new DatabaseSync(newDb);
    try{
      assert.match((await ask(phrase,restored)).reply,/紫色款/u);
      assert.equal((await rpc('/api/source/'+bad,null,restored)).body,raw);
    }finally{restored.close();}
    restoreLocal(older,olderPath);
    const prior=new DatabaseSync(olderPath);
    try{assert.doesNotMatch((await ask(phrase,prior)).reply,/紫色款/u);}
    finally{prior.close();}
    assert.match((await ask(phrase)).reply,/紫色款/u);
    const changed=structuredClone(newer);
    changed.records.find(r=>r.id===bad).body=raw.replace('紫色','橙色');
    await assert.rejects(inspectBackup(changed),/校验码不匹配/u);
    changed.records=newer.records.filter(r=>r.id!==bad);
    changed.sha256=createHash('sha256').update(backupPayload(changed.captured_at,changed.records)).digest('hex');
    await assert.rejects(inspectBackup(changed),/无效来源/u);
    assert.equal((await req('/backup/check-worker.js',null,src,null)).status,401);
    const asset=await req('/backup/check-worker.js');
    assert.match(asset.headers.get('content-security-policy'),/connect-src 'none'/u);
    const reports=[], self={postMessage:r=>reports.push(r)};
    runInNewContext(await asset.text(),{self,crypto,TextDecoder,TextEncoder});
    await self.onmessage({data:new File([JSON.stringify(newer)],'synthetic.json')});
    assert.equal(reports[0].summary.stats.activeLinks,0);
    assert.doesNotMatch(JSON.stringify(reports[0]),/背包|紫色/u);
  }finally{src.close();rmSync(dir,{recursive:true,force:true});}
});

test('A genuine selected PDF page supplements one exact archive line and survives a real no-overwrite local restore',async()=>{
  const {fixturePDF}=await import('./test-fixtures/invented-pdf.mjs');
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs');
  const {pdfTextOptions,readPdfText}=await import('../web/pdf-extract.mjs');
  const parsing=getDocument(pdfTextOptions(fixturePDF()));
  let pdf;
  try{pdf=await readPdfText(await parsing.promise);}
  finally{await parsing.destroy();}
  assert.deepEqual(pdf,{total:3,pages:[{page:1,text:'First invented evidence'},{page:3,text:'Third invented evidence'}],skipped:[2]});

  const src=new DatabaseSync(':memory:');
  src.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const use=sql=>({prepare(q){return {bind(...a){
    return {first:async()=>sql.prepare(q).get(...a),all:async()=>({results:sql.prepare(q).all(...a)}),run:async()=>({meta:sql.prepare(q).run(...a)})};
  }}}});
  const api=async(path,p,sql=src,owner='local-owner')=>{
    const r=await app.fetch(new Request('https://fixture.invalid'+path,{method:p?'POST':'GET',headers:{
      'oai-authenticated-user-id':owner,'content-type':'application/json','x-twin-request':'1'
    },body:p?JSON.stringify(p):undefined}),{DB:use(sql)});
    return [r.status,await r.json()];
  };
  const make=(text,branchKnown=true)=>toNotes({provider:'ChatGPT',id:'synthetic-pdf-attachment',title:'虚构附件对话',archived:true,branchKnown,created:'',
    messages:[{role:'user',text,branch:false,time:'',attachmentCount:1},
      {role:'assistant',text:'只在别的分支。',branch:true,time:'',attachmentCount:1}]});
  const dir=mkdtempSync(join(tmpdir(),'twin-restore-pdf-supplement-'));
  try{
    const [arch]=await make('原附件未导出。');
    const [insert,a]=await api('/api/import',arch);assert.equal(insert,201);
    const [own,other]=archiveRecords(arch.body);
    const line=own.line-1,endpoint='/api/archive/supplements';
    const selection=pdf.pages[1];
    const payload={source:a.id,line,page:selection.page,title:'由我提供的虚构 PDF.pdf',body:selection.text,confirm:true};
    assert.equal((await api(endpoint,{...payload,confirm:false}))[0],400);
    assert.equal((await api(endpoint,{...payload,title:'纯文本.md'}))[0],400);
    assert.equal((await api(endpoint,{...payload,page:81}))[0],400);
    assert.equal((await api(endpoint,{...payload,page:0}))[0],400);
    assert.equal((await api(endpoint,{...payload,page:'3'}))[0],400);
    assert.equal((await api(endpoint,{...payload,line:other.line-1}))[0],409);
    assert.equal((await api(endpoint,{...payload,bytes:'binary-not-supported'}))[0],400);
    assert.equal((await api(endpoint,{...payload,body:'密码: INVENTED_ONLY'}))[0],400);
    assert.equal((await api(endpoint,payload,src,'different-owner'))[0],404);
    assert.equal((await api('/api/governor/policy',{expected:0,enabled:false,confirm:true}))[0],200);
    assert.equal((await api(endpoint,payload))[0],409);
    assert.equal((await api('/api/governor/policy',{expected:1,enabled:true,confirm:true}))[0],200);
    const concurrent=await Promise.all([api(endpoint,payload),api(endpoint,payload)]);
    assert.deepEqual(concurrent.map(x=>x[0]).sort(),[200,201]);
    const newID=concurrent[0][1].id;assert.equal(newID,concurrent[1][1].id);
    const [,source]=await api('/api/source/'+newID);
    assert.match(source.title,/手动补档.*非原附件核验.*PDF 提取文字 · 第 3 页/u);
    assert.equal(source.body,selection.text);assert.equal(source.supplementOrigin.id,a.id);assert.equal(source.supplementOrigin.line,line);
    assert.equal((await api('/api/source/'+a.id))[1].archiveAttachments,true);
    assert.deepEqual((await api('/api/graph'))[1].facts,[]);
    const [,exported]=await api('/api/export');assert.equal((await inspectBackup(exported)).checksum,'verified');
    assert.doesNotMatch(JSON.stringify(exported),/First invented evidence|%PDF/u);
    const fullPath=join(dir,'restored.sqlite');
    assert.equal(restoreLocal(exported,fullPath),exported.records.length);
    const restored=new DatabaseSync(fullPath);
    try{
      assert.deepEqual((await api('/api/source/'+newID,null,restored))[1],source);
      assert.deepEqual((await api(endpoint,{source:a.id},restored))[1].supplements,[{id:newID,title:source.title,line}]);
      assert.equal((await api('/api/source/'+a.id,null,restored))[1].body,arch.body);
    }finally{restored.close();}
    const [updated]=await make('此档案后续新增文字。');await api('/api/import',updated);
    assert.equal((await api(endpoint,payload))[0],409);
    assert.equal((await api('/api/source/'+newID))[1].supplementOrigin.current,false);
  }finally{src.close();rmSync(dir,{recursive:true,force:true});}
});
