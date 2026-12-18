import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

async function session(instance){
  const unlockPage=readFileSync(instance.htmlPath,'utf8');
  const endpoint=new URL(/action="([^"]+)"/u.exec(unlockPage)[1]);
  const code=/name="code" value="([^"]+)"/u.exec(unlockPage)[1];
  let cookie;
  function call(path,{method='GET',headers={},body}={}){
    return new Promise((resolve,reject)=>{
      const open=request({hostname:'127.0.0.1',port:endpoint.port,path,method,
        headers:{Host:endpoint.host,...(cookie?{Cookie:cookie}:{}),...headers}},response=>{
        const chunks=[];
        response.on('data',chunk=>chunks.push(chunk));
        response.on('error',reject);
        response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,bytes:Buffer.concat(chunks)}));
      });
      open.on('error',reject);
      open.end(body);
    });
  }
  assert.equal((await call('/api/backup/full')).status,401);
  const gate=await call('/unlock',{method:'POST',headers:{Origin:'null','Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code}).toString()});
  assert.equal(gate.status,200);
  cookie=gate.headers['set-cookie'][0].split(';')[0];
  const base={Origin:endpoint.origin,'X-Twin-Request':'1'};
  async function json(path,body,status=200){
    const answer=body===undefined?await call(path):await call(path,{method:'POST',
      headers:{...base,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(answer.status,status,answer.bytes.toString());
    return JSON.parse(answer.bytes);
  }
  async function upload(name,bytes,parts,id=crypto.randomUUID(),status=201,lastModified){
    const form=new FormData();
    form.set('file',new File([bytes],name));
    form.set('document',JSON.stringify({id,parts,confirm:true,lastModified}));
    const submission=new Request(endpoint.origin+'/api/documents/original',{method:'POST',body:form});
    const result=await call('/api/documents/original',{method:'POST',headers:{...base,...Object.fromEntries(submission.headers)},
      body:Buffer.from(await submission.arrayBuffer())});
    assert.equal(result.status,status,result.bytes.toString());
    return JSON.parse(result.bytes);
  }
  return {call,json,upload,chat:message=>json('/api/agent/chat',{id:crypto.randomUUID(),message})};
}

test('Packaged originals, old citations, a complete backup, and restored project evidence share immutable source IDs',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-originals-'));
  const instances=[];
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    const sourcePath=join(root,'active');
    const local=await startLocal({dataDir:sourcePath});instances.push(local);
    const a=await session(local);
    const name='北辰项目-配置.txt',title='[TXT 原文] '+name;
    const oldBytes=Buffer.from('\uFEFF北辰项目\r\n网关最大重试次数为 3 次。\r\n历史归档窗口为午夜。\r\n','utf8');
    const nextBytes=Buffer.from('北辰项目\n状态：生产已上线\n网关最大重试次数为 5 次。\n','utf8');
    const firstParts=[{title,body:'\uFEFF北辰项目\r\n网关最大重试次数为 3 次。',page:null,position:1},
      {title,body:'历史归档窗口为午夜。',page:null,position:2}];
    const old=await a.upload(name,oldBytes,firstParts);
    const answer=await a.chat('北辰项目的最大重试次数是多少？');
    assert.deepEqual(answer.sources.map(x=>x.id),[old.id]);
    const noop=crypto.randomUUID();
    assert.equal((await a.upload(name,oldBytes,firstParts,noop,200)).version,1);

    const newer=await a.upload(name,nextBytes,[{title,body:nextBytes.toString(),page:null,position:1}]);
    assert.equal(newer.version,2);
    assert.equal((await a.upload(name,oldBytes,firstParts,noop,200)).version,1);
    assert.equal((await a.chat('北辰项目的最大重试次数是多少？')).sources[0].id,newer.id);
    assert.equal((await a.chat('北辰项目的历史归档窗口是什么？')).sources.length,0);
    const oldOriginal=await a.call('/api/original-file/'+old.sources[1]+'/download');
    assert.match(oldOriginal.headers['content-disposition'],/attachment/u);
    assert.equal(oldOriginal.headers['content-type'],'application/octet-stream');
    assert.deepEqual(oldOriginal.bytes,oldBytes);
    assert.deepEqual((await a.call('/api/original-file/'+newer.id+'/download')).bytes,nextBytes);
    const historical=await a.json('/api/source/'+old.id);
    assert.equal(historical.originalFile.version,1);
    assert.equal(historical.originalFile.current,false);
    assert.match((await a.json('/api/source/'+answer.id)).dialogue.reply,/3 次/u);
    await a.json('/api/import',{source:historical.source_key,title,body:'伪造的正文',raw_only:true},409);
    const latestProject=await a.json('/api/personal-projects?project='+encodeURIComponent('北辰'));
    assert.ok(latestProject.project.points.some(p=>p.id===newer.id));
    assert.ok(latestProject.project.edges.some(e=>e.object==='5'&&e.proof.id===newer.id));
    assert.ok(latestProject.project.edges.every(e=>!old.sources.includes(e.proof.id)));

    const backupPath=join(root,'完整备份.twin-backup');
    const snapshot=await a.call('/api/backup/full');
    assert.equal(snapshot.status,200);
    assert.match(snapshot.headers['content-disposition'],/\.twin-backup/u);
    assert.equal(Number(snapshot.headers['content-length']),snapshot.bytes.length);
    writeFileSync(backupPath,snapshot.bytes,{mode:0o600});
    const damaged=Buffer.from(snapshot.bytes);
    damaged[damaged.length-20]^=1;
    const bad=join(root,'损坏.twin-backup');
    writeFileSync(bad,damaged,{mode:0o600});
    const badTarget=join(root,'未写入');
    await assert.rejects(startLocal({dataDir:badTarget,backup:bad}),/校验失败/u);
    assert.equal(existsSync(join(badTarget,'twin.sqlite')),false);
    await assert.rejects(startLocal({dataDir:sourcePath,backup:backupPath}),/不会覆盖/u);

    const restoredPath=join(root,'restored');
    const copy=await startLocal({dataDir:restoredPath,backup:backupPath});instances.push(copy);
    const b=await session(copy);
    assert.deepEqual((await b.call('/api/original-file/'+old.id+'/download')).bytes,oldBytes);
    assert.deepEqual((await b.call('/api/original-file/'+newer.id+'/download')).bytes,nextBytes);
    assert.match((await b.json('/api/source/'+answer.id)).dialogue.reply,/3 次/u);
    assert.deepEqual((await b.json('/api/original-file/'+old.id+'/versions')).versions.map(x=>[x.version,x.current]),[[2,true],[1,false]]);
    assert.equal((await b.chat('北辰项目的最大重试次数是多少？')).sources[0].id,newer.id);
    const restoredProject=(await b.json('/api/personal-projects?project='+encodeURIComponent('北辰'))).project;
    assert.ok(restoredProject.points.some(p=>p.id===newer.id&&p.excerpt.includes('生产已上线')));
    assert.ok(restoredProject.edges.some(e=>e.object==='5'&&e.proof.id===newer.id));
    const promoted=await b.json('/api/original-file/'+old.id+'/activate',{id:crypto.randomUUID(),expected:2,confirm:true},201);
    assert.equal(promoted.version,3);
    assert.deepEqual((await b.call('/api/original-file/'+promoted.id+'/download')).bytes,oldBytes);
    assert.equal((await b.chat('北辰项目的最大重试次数是多少？')).sources[0].id,promoted.id);
    await b.json('/api/delete',{id:old.sources[1],confirm:true});
    assert.equal((await b.call('/api/original-file/'+newer.id+'/download')).status,404);
    assert.equal((await b.call('/api/original-file/'+promoted.id+'/download')).status,404);
    assert.match((await b.json('/api/source/'+answer.id)).dialogue.reply,/原资料已不可用/u);
    const db=new DatabaseSync(join(restoredPath,'twin.sqlite'),{readOnly:true});
    try{
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM original_file_blobs').get().count,0);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM original_file_segments').get().count,0);
    }finally{db.close();}
    assert.deepEqual((await a.call('/api/original-file/'+newer.id+'/download')).bytes,nextBytes);
  }finally{
    await Promise.all(instances.map(instance=>instance.close()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('A complete backup from before chat tools restores its file versions into the new runtime',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-originals-upgrade-'));
  let app,source;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    const {createFullBackup}=await import(pathToFileURL(join(root,'full-backup.mjs')).href);
    const {createOriginalFileStore}=await import(pathToFileURL(join(root,'original-files.mjs')).href);
    source=new DatabaseSync(join(root,'legacy.sqlite'));
    source.exec(readFileSync(join(root,'schema.sql'),'utf8'));
    const content=Buffer.from('状态：上一版备份已完成。');
    const legacy=createOriginalFileStore(source).save('local-owner',{
      name:'北辰项目-状态.txt',bytes:content,requestId:crypto.randomUUID(),
      parts:[{title:'北辰项目-状态.txt',body:content.toString(),page:null}]
    });
    source.exec('DROP TABLE original_file_cells; DROP TABLE personal_chat_tools; DROP TABLE personal_project_changes; DROP TABLE original_file_times; DROP TABLE personal_version_times; DROP TABLE original_file_checks; DROP TRIGGER original_need_undo; DROP TABLE original_file_needs');
    const backupData=await createFullBackup(source,root,'local-owner');
    const backup=join(root,'legacy.twin-backup');
    writeFileSync(backup,Buffer.from(await new Response(backupData.body).arrayBuffer()),{mode:0o600});
    app=await startLocal({dataDir:join(root,'migrated'),backup});
    const migrated=await session(app);
    assert.deepEqual((await migrated.call('/api/original-file/'+legacy.id+'/download')).bytes,content);
    const amended='状态：旧版备份已无缝升级。';
    const next=await migrated.upload('北辰项目-状态.txt',Buffer.from(amended),[
      {title:'北辰项目-状态.txt',body:amended,page:null,position:1}
    ]);
    assert.equal(next.version,2);
    assert.deepEqual(next.projects,['北辰']);
    assert.deepEqual((await migrated.json('/api/original-file/'+next.id+'/versions')).versions.map(item=>item.source),[next.id,legacy.id]);
    assert.match((await migrated.chat('这版跟上版改了什么？')).reply,/v1 → v2.*\n.*实际变更时间未知/u);
    assert.equal((await migrated.chat('北辰项目进度怎么样？')).sources[0]?.id,next.id);
    const tools=await migrated.chat('/skill');
    assert.ok(tools.chatSkill.items.some(item=>item.name==='project-brief'));
  }finally{await app?.close();source?.close();rmSync(root,{recursive:true,force:true});}
});

test('Same-named originals stay current in their own projects and unassigned copies cannot replace them',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-file-projects-'));
  let local,restored;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    local=await startLocal({dataDir:join(root,'active')});
    const sessionA=await session(local);
    const filename='进度.txt';
    const upload=(owner,texts)=>owner.upload(filename,Buffer.from(texts.join('\n')),texts.map((body,i)=>({
      title:'[TXT 原文] '+filename,body,page:null,position:i+1
    })));
    const north=await upload(sessionA,['项目：北辰\n网关最大重试次数为 3 次。']);
    const fly=await upload(sessionA,['项目：云帆\n网关最大重试次数为 9 次。']);
    assert.deepEqual([north.version,fly.version],[1,1]);
    assert.deepEqual([north.projects,fly.projects],[['北辰'],['云帆']]);
    const old=await sessionA.chat('北辰项目的最大重试次数是多少？');
    assert.equal(old.sources[0]?.id,north.id);

    const update=await upload(sessionA,['网关最大重试次数为 5 次。','项目：北辰\n状态：进入灰度。']);
    assert.equal(update.version,2);
    assert.equal((await sessionA.chat('北辰项目的最大重试次数是多少？')).sources[0]?.id,update.id);
    assert.equal((await sessionA.chat('云帆项目的最大重试次数是多少？')).sources[0]?.id,fly.id);
    assert.deepEqual((await sessionA.json('/api/original-file/'+update.id+'/versions')).versions.map(revision=>revision.source),[update.id,north.id]);
    assert.deepEqual((await sessionA.json('/api/original-file/'+fly.id+'/versions')).versions.map(revision=>revision.source),[fly.id]);

    const unlabeled=await upload(sessionA,['日志保留三天。']);
    assert.equal(unlabeled.version,1);
    assert.deepEqual(unlabeled.projects,[]);
    assert.equal((await sessionA.json('/api/source/'+fly.id)).originalFile.current,true);
    assert.equal((await sessionA.json('/api/source/'+update.id)).originalFile.current,true);

    const backup=join(root,'同名资料.twin-backup');
    writeFileSync(backup,(await sessionA.call('/api/backup/full')).bytes,{mode:0o600});
    restored=await startLocal({dataDir:join(root,'restored'),backup});
    const sessionB=await session(restored);
    const wiki=(await sessionB.json('/api/personal-projects?project='+encodeURIComponent('云帆'))).project;
    assert.ok(wiki.edges.some(edge=>edge.object==='9'&&edge.proof.id===fly.id));
    const oldSource=await sessionB.json('/api/source/'+old.id);
    assert.match(oldSource.dialogue.reply,/3 次/u);
    await sessionB.json('/api/delete',{id:update.id,confirm:true});
    assert.equal((await sessionB.call('/api/original-file/'+north.id+'/download')).status,404);
    assert.equal((await sessionB.call('/api/original-file/'+fly.id+'/download')).bytes.toString(),'项目：云帆\n网关最大重试次数为 9 次。');
    assert.equal((await sessionB.call('/api/original-file/'+unlabeled.id+'/download')).bytes.toString(),'日志保留三天。');
    assert.equal((await sessionB.chat('云帆项目的最大重试次数是多少？')).sources[0]?.id,fly.id);
  }finally{
    await Promise.all([local?.close(),restored?.close()]);
    rmSync(root,{recursive:true,force:true});
  }
});

test('Packaged alias routing, moves, cross-project comparison and historical downloads survive backup',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-project-changes-')),instances=[];
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    const start=async(name,backup)=>{
      const app=await startLocal({dataDir:join(root,name),backup});
      instances.push(app);return session(app);
    };
    const upload=(client,label,value)=>{
      const name='进度.txt',body='项目：'+label+'\n负责人：'+value;
      return client.upload(name,Buffer.from(body),[{title:'[TXT 原文] '+name,body,page:null,position:1}]);
    };
    const a=await start('active');
    const old=await upload(a,'北辰','小陈'),other=await upload(a,'云帆','小吴');
    await a.chat('北辰项目也叫 Polaris');
    await a.chat('北辰项目改名为星河');
    const next=await upload(a,'星河','小李');
    assert.equal(next.version,2);
    assert.equal((await a.chat('Polaris 项目负责人是谁？')).sources[0].id,next.id);
    assert.equal((await a.json('/api/source/'+old.id)).originalFile.projects[0],'星河');
    assert.match((await a.chat('把进度.txt归到海星项目')).reply,/同名/u);
    const moved=await a.chat('把来源 #'+old.id+' 归到海星项目');
    assert.match(moved.reply,/已将/u);
    assert.equal((await a.chat('星河项目的负责人是谁？')).sources.length,0);
    const latest=await upload(a,'海星','小周');
    assert.equal(latest.version,3);
    const comparison=await a.chat('对比海星和云帆项目负责人');
    assert.deepEqual(comparison.sources.map(x=>x.id),[latest.id,other.id]);
    const query='海星项目的负责人历史变化';
    const history=await a.chat(query);
    assert.deepEqual(history.sources.map(x=>x.id),[old.id,next.id,latest.id]);
    assert.match(history.reply,/v1.*小陈/u);
    assert.match(history.reply,/v3.*小周/u);
    const backup=join(root,'copy.twin-backup');
    writeFileSync(backup,(await a.call('/api/backup/full')).bytes,{mode:0o600});
    const b=await start('restored',backup);
    const turns=(await b.json('/api/agent/state',{})).turns;
    assert.deepEqual(turns.find(x=>x.id===history.id).personalCitations.map(x=>x.source),[old.id,next.id,latest.id]);
    assert.deepEqual((await b.chat(query)).sources.map(x=>x.id),[old.id,next.id,latest.id]);
    const wiki=(await b.json('/api/personal-projects?history=1&project='+encodeURIComponent('海星'))).project;
    assert.ok(wiki.edges.some(x=>x.object==='小周'&&x.proof.id===latest.id));
    assert.ok(wiki.timeline.some(x=>x.kind==='move'));
    assert.equal((await b.json('/api/source/'+old.id)).originalFile.projects[0],'海星');
    assert.equal((await b.call('/api/original-file/'+old.id+'/download')).bytes.toString(),'项目：北辰\n负责人：小陈');
    assert.equal((await b.json('/api/original-file/'+next.id+'/versions')).versions.length,3);
    await b.json('/api/delete',{id:old.id,confirm:true});
    assert.doesNotMatch((await b.json('/api/source/'+history.id)).dialogue.reply,/小陈|小李|小周/u);
    assert.equal((await b.chat('云帆项目的负责人是谁？')).sources[0].id,other.id);
    assert.equal((await b.call('/api/original-file/'+latest.id+'/download')).status,404);
  }finally{
    await Promise.all(instances.map(app=>app.close()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('Packaged full-text comparison resolves a file across pages, keeps both snapshots through restore and isolates duplicate names',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-version-diff-')),instances=[];
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    const start=async(name,backup)=>{
      const app=await startLocal({dataDir:join(root,name),backup});
      instances.push(app);return session(app);
    };
    const name='进度.pdf',modified='2026-03-01T00:30:00.000Z';
    const upload=async(client,label,value,date)=>{
      const body=Array.from({length:55},(_,i)=>'参数'+i+'：'+value).join('\n');
      const pages=['项目：'+label+'\n负责人：'+value,body,'附录\n'+(date?'修订日期：'+date:'没有日期')];
      const bytes=Buffer.from('%PDF-fixture\n'+pages.join('\n'));
      const receipt=await client.upload(name,bytes,pages.map((body,i)=>({
        title:'[PDF 第 '+(i+1)+' 页] '+name,body,page:i+1,position:i+1})),undefined,201,Date.parse(modified));
      return {...receipt,bytes};
    };
    const a=await start('active');
    const blank=await a.upload('扫描.pdf',Buffer.from('%PDF-unreadable'),[]);
    const scan=await a.upload('扫描.pdf',Buffer.from('%PDF-readable'),[
      {title:'[PDF 第 1 页] 扫描.pdf',body:'可以识别',page:1,position:1}
    ]);
    assert.match((await a.chat('这版跟上版改了什么？')).reply,/缺少可比较的文字/u);
    assert.equal((await a.call('/api/version-diff?from='+blank.id+'&to='+scan.id)).status,409);
    const first=await upload(a,'北辰','小陈','2026-02-01');
    assert.match((await a.chat('这版跟上版改了什么？')).reply,/没有可用的上一版/u);
    const other=await upload(a,'云帆','小吴');
    const second=await upload(a,'北辰','小李');
    const third=await upload(a,'北辰','小周','2026-03-05');
    const latest=await a.chat('这版跟上版改了什么？');
    assert.match(latest.reply,/v2 → v3.*已列 10/u);
    assert.match(latest.reply,/实际变更时间未知.*文件最后修改 2026-03-01 08:30/u);
    assert.ok(latest.sources.some(s=>s.id===third.sources[2]&&s.line===2));
    assert.match((await a.chat('比较《进度.pdf》第一版和第三版')).reply,/多份/u);
    await a.chat('北辰项目也叫 Polaris');
    const report=await a.chat('对比 Polaris 项目《进度.pdf》的第三版和第一版');
    assert.match(report.reply,/v1 → v3 · 新增 0 · 删除 0 · 修改 57/u);
    assert.doesNotMatch(report.reply,/小吴|小李/u);
    const query='/api/version-diff?from='+first.id+'&to=';
    assert.equal((await a.call(query+other.id)).status,404);
    const page=await a.json(query+third.id);
    assert.equal(page.next,50);
    const last=await a.json(query+third.id+'&offset=50');
    assert.equal(last.next,null);
    assert.equal(last.changes.length,7);
    assert.deepEqual(last.changes[5].old,{id:first.sources[1],page:2,line:55,text:'参数54：小陈'});
    assert.equal(last.changes[5].next.id,third.sources[1]);
    const correction=await a.chat('来源 #'+second.id+' 的实际变更时间是 2026年3月2日');
    assert.match(correction.reply,/你更正.*2026-03-02/u);
    const backup=join(root,'copy.twin-backup');
    writeFileSync(backup,(await a.call('/api/backup/full')).bytes,{mode:0o600});
    const b=await start('restored',backup);
    const versions=(await b.json('/api/original-file/'+second.id+'/versions')).versions;
    assert.equal(versions[1].change.date,'2026-03-02');
    assert.equal(versions[1].modifiedAt,modified);
    await upload(b,'北辰','小白');
    const saved=(await b.json('/api/agent/state',{})).turns.find(row=>row.id===report.id);
    assert.deepEqual(saved.report.comparison,{from:first.id,to:third.id,total:57,shown:10});
    assert.deepEqual(await b.json(query+third.id+'&offset=50'),last);
    assert.deepEqual((await b.call('/api/original-file/'+last.changes[5].old.id+'/download')).bytes,first.bytes);
    assert.deepEqual((await b.call('/api/original-file/'+last.changes[5].next.id+'/download')).bytes,third.bytes);
    await b.json('/api/delete',{id:first.id,confirm:true});
    assert.equal((await b.call(query+third.id)).status,404);
    assert.doesNotMatch((await b.json('/api/source/'+report.id)).dialogue.reply,/小陈|小周/u);
  }finally{
    await Promise.all(instances.map(app=>app.close()));
    rmSync(root,{recursive:true,force:true});
  }
});

test('A pre-upgrade database backfills before unlock, preserves its old answers and survives a complete restore without rescanning',async t=>{
  if(process.platform!=='darwin'||process.env.TWIN_OCR_LANG){t.skip('Requires Apple Vision');return;}
  const {headerWithImage}=await import('./test-fixtures/invented-pdf.mjs');
  const root=mkdtempSync(join(tmpdir(),'twin-backfill-')),directory=join(root,'data'),path=join(directory,'twin.sqlite');
  let app,db;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const load=file=>import(pathToFileURL(join(root,file+'.mjs')).href);
    const [{startLocal},{createOriginalFileStore},{originalFileProjects}]=await Promise.all(
      ['start','original-files','worker'].map(load));
    execFileSync('python3',['-c',String.raw`from PIL import Image,ImageDraw,ImageFont
from zipfile import ZipFile,ZIP_DEFLATED
font=ImageFont.truetype('/System/Library/Fonts/STHeiti Medium.ttc',72)
for name,project,n in [('header','北辰',3),('word','云帆',5),('photo','海星',7)]:
 im=Image.new('RGB',(1400,480),'white')
 ImageDraw.Draw(im).text((40,40),f'{project}项目\n网关最大重试次数为 {n} 次。\nRELEASE ORBIT',fill='black',font=font,spacing=46)
 if name=='header': im.save('header.jpg',quality=96)
 else: im.save(name+'.png')
rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
with ZipFile('summary.docx','w',ZIP_DEFLATED) as z:
 z.write('word.png','word/media/a.png')
 z.writestr('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="'+rel+'" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body><w:p><w:r><w:t>Protocol</w:t><w:br w:type="page"/><w:t>RELEASE ORBIT</w:t><w:drawing><a:blip r:embed="one"/></w:drawing></w:r></w:p></w:body></w:document>')
 z.writestr('word/_rels/document.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="one" Type="'+rel+'/image" Target="media/a.png"/></Relationships>')`],{cwd:root});
    const bytes=Buffer.from(headerWithImage(readFileSync(join(root,'header.jpg'))));
    app=await startLocal({dataDir:directory});
    const client=await session(app);
    db=new DatabaseSync(path);
    const store=createOriginalFileStore(db,originalFileProjects);
    function seed(name,bytes,text,page=null){
      const saved=store.save('local-owner',{name,bytes,requestId:crypto.randomUUID(),
        parts:[{title:name,body:text,page}],modifiedAt:'2026-01-01T01:30:00.000Z'});
      store.markChecked('local-owner',saved.id);
      return saved;
    }
    const old=seed('报告.pdf',bytes,'RELEASE ORBIT\n2',2);
    const word=seed('汇总.docx',readFileSync(join(root,'summary.docx')),'Protocol\nRELEASE ORBIT');
    const photo=seed('记录.png',readFileSync(join(root,'photo.png')),' ');
    const recent=seed('最近.txt',Buffer.from('最近的上传'),'最近的上传');
    const {toNotes}=await import('../web/archive.js');
    const {createHash}=await import('node:crypto');
    const [archiveNote]=await toNotes({id:'scan-link',provider:'Dot',title:'历史报告',messages:[
      {role:'user',branch:false,text:'核对附件',attachmentCount:1,
        attachments:[{name:'改名前的报告.pdf',sha256:createHash('sha256').update(bytes).digest('hex')}]}
    ]});
    const historical=await client.json('/api/import',archiveNote,201);
    const statement=await client.chat('《报告.pdf》v1 实际变更时间是 2026年3月8日');
    assert.ok(statement.sources.some(x=>x.id===old.id));
    const legacyOCR=await client.json('/api/documents/import',{source:'document-'+'a'.repeat(40)+'-p002-001',
      title:'[OCR 待核对 · 第 2 页] 报告.pdf',body:'北辰项目\n网关最大重试次数为3次。',confirm:true},201);
    await app.close();app=null;
    db.exec('DROP TABLE original_file_checks; DROP TRIGGER original_need_undo; DROP TABLE original_file_needs');
    app=await startLocal({dataDir:directory});
    // Nothing unlocks the session, starts a job or polls HTTP until all three are done.
    const total=db.prepare('SELECT count(*) n FROM original_file_checks WHERE state<>\'retry\'');
    for(let i=0;i<200&&total.get().n<3;i++)await new Promise(resolve=>setTimeout(resolve,150));
    const a=await session(app);
    const checks=await a.json('/api/documents/checks');
    assert.equal(checks.updated,3,JSON.stringify(checks));
    assert.equal(checks.pending,0);
    assert.match((await a.chat('旧资料补识别完成了吗？')).reply,/自动补齐 3 份/u);
    const moved=await a.chat('把刚上传的文件归到启明项目');
    assert.match(moved.reply,new RegExp('#'+recent.id+' '));
    const links=await a.json('/api/documents/missing?linked=1');
    assert.equal(links.linked,2,JSON.stringify(links));
    assert.ok(links.items.some(item=>item.source===historical.id&&item.method==='sha256'));
    assert.ok(links.items.some(item=>item.source===legacyOCR.id&&item.page===2&&item.version===2));
    const versions=(await a.json('/api/original-file/'+old.id+'/versions')).versions;
    assert.equal(versions[0].change.date,'2026-03-08');
    assert.equal(versions[0].modifiedAt,'2026-01-01T01:30:00.000Z');
    assert.match((await a.chat('对比《报告.pdf》的 v1 和 v2')).reply,/自动补识别，原文件未变/u);
    const source=versions[0].source;
    const diff=await a.json('/api/version-diff?from='+old.id+'&to='+source);
    assert.equal(diff.counts.removed,0);
    assert.ok(diff.changes.some(c=>c.next?.page===2&&/重试次数为3次/u.test(c.next.text)));
    assert.ok(!diff.changes.some(c=>c.next?.text.includes('RELEASE ORBIT')));
    for(const [label,n,first,page] of [['北辰',3,old,2],['云帆',5,word,2],['海星',7,photo,1]]){
      const answer=await a.chat(label+'项目网关最大重试次数是多少？');
      assert.match(answer.reply,new RegExp(n+'次'));
      const proof=await a.json('/api/source/'+answer.sources[0].id);
      assert.equal(proof.originalFile.version,2);
      if(label==='北辰')assert.ok(proof.fileLinks.some(r=>r.source===historical.id));
      assert.equal(proof.originalFile.page,page);
      assert.deepEqual((await a.call('/api/original-file/'+first.id+'/download')).bytes,
        (await a.call('/api/original-file/'+proof.id+'/download')).bytes);
      const wiki=(await a.json('/api/personal-projects?project='+encodeURIComponent(label))).project;
      assert.ok(wiki.edges.some(e=>e.proof.id===proof.id&&e.object===String(n)));
      assert.ok(wiki.points.some(p=>p.id===proof.id));
    }
    const backup=join(root,'archive.twin-backup');
    writeFileSync(backup,(await a.call('/api/backup/full')).bytes,{mode:0o600});
    const stamps=db.prepare('SELECT source,checked_at FROM original_file_checks ORDER BY source').all();
    await app.close();db.close();
    const restored=join(root,'restored');
    app=await startLocal({dataDir:restored,backup});
    const b=await session(app);
    await new Promise(resolve=>setTimeout(resolve,650));
    db=new DatabaseSync(join(restored,'twin.sqlite'),{readOnly:true});
    assert.deepEqual(db.prepare('SELECT source,checked_at FROM original_file_checks ORDER BY source').all(),stamps);
    assert.equal((await b.json('/api/original-file/'+old.id+'/versions')).versions.length,2);
    const pin=(await b.json('/api/agent/state',{})).turns.find(row=>row.id===statement.id);
    assert.equal(pin.personalCitations[0].source,old.id);
    assert.equal((await b.json('/api/source/'+old.id)).originalFile.current,false);
    assert.deepEqual((await b.call('/api/original-file/'+old.id+'/download')).bytes,bytes);
    assert.match((await b.chat('北辰项目网关最大重试次数是多少？')).reply,/3次/u);
  }finally{
    await app?.close();
    if(db?.isOpen)db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('Historical chat attachments and exact legacy text reconnect in either order, preserving v1 and projects across restore',async()=>{
  const {parseExport,toNotes}=await import('../web/archive.js');
  const {createHash}=await import('node:crypto');
  const root=mkdtempSync(join(tmpdir(),'twin-links-test-')),instances=[];
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    const start=async(name,backup)=>{
      const app=await startLocal({dataDir:join(root,name),backup});
      instances.push(app);return session(app);
    };
    const a=await start('first');
    const upload=(name,body,status=201)=>a.upload(name,Buffer.from(body),[{title:'[TXT 原文] '+name,body,page:null,position:1}],undefined,status);
    const name='网关核对单.txt',body='网关最大重试次数为 3 次。',sha=createHash('sha256').update(body).digest('hex');
    const [chat]=parseExport([{conversation_id:'synthetic-link',title:'历史联调',current_node:'b',mapping:{
      a:{parent:null,message:{author:{role:'user'},content:{parts:['北辰项目，见附件。']},
        metadata:{attachments:[{name,size:Buffer.byteLength(body),sha256:sha,url:'https://example.invalid/SECRET'}]}}},
      b:{parent:'a',message:{author:{role:'user'},content:{parts:['这里还有一张图。',{asset_pointer:'local://invisible'}]}}},
      other:{parent:'a',message:{author:{role:'user'},content:{parts:['其他分支']},metadata:{attachments:[{name:'hidden.png'}]}}}
    }}]);
    const [note]=await toNotes(chat);
    assert.doesNotMatch(note.body,/SECRET|local:\/\//u);
    const archive=await a.json('/api/import',note,201);
    const legacy=await a.json('/api/documents/import',{source:'document-'+'d'.repeat(40)+'-001',title:'[TXT 原文] '+name,body,confirm:true},201);
    const before=await a.chat('还有哪些附件没补齐？');
    assert.match(before.reply,/待补 3 项/u);
    assert.ok(before.sources.some(p=>p.id===archive.id));
    const file=await upload(name,body);
    assert.deepEqual(file.projects,['北辰']);
    assert.equal((await upload(name,body,200)).id,file.id);
    const check=await a.json('/api/documents/missing?linked=1');
    assert.deepEqual(check.items.map(x=>x.method).sort(),['sha256','text']);
    assert.equal(check.missing,1);
    assert.equal((await a.json('/api/source/'+legacy.id)).fileLinks[0].target,file.id);
    const reverse=(await a.json('/api/source/'+file.id)).fileLinks;
    assert.ok(reverse.some(r=>r.source===archive.id));
    const answer=await a.chat('北辰项目网关最大重试次数是多少？');
    assert.deepEqual(answer.sources.map(x=>x.id),[file.id]);
    const current=await upload(name,'网关最大重试次数为 5 次。');
    assert.equal(current.version,2);
    assert.equal((await upload(name,body,200)).id,file.id);
    assert.equal((await a.json('/api/original-file/'+file.id+'/versions')).versions.length,2);
    assert.match((await a.chat('北辰项目网关最大重试次数是多少？')).reply,/5 次/u);
    const linked=await a.chat('哪些附件已关联？');
    assert.ok(linked.sources.some(p=>p.id===file.id));
    assert.ok(!linked.sources.some(p=>p.id===current.id));
    assert.match((await a.chat('北辰项目有哪些附件？')).reply,/已关联 1 项/u);
    assert.match((await a.chat('云帆项目有哪些附件？')).reply,/已关联 0 项/u);
    const old=await a.json('/api/source/'+archive.id);
    assert.equal(old.body,note.body);
    assert.equal(old.fileLinks[0].target,file.id);
    const id=old.fileLinks[1].id;
    assert.match((await a.chat('把刚上传的文件关联到缺件 #'+id)).reply,/已按你的说明/u);
    assert.equal((await a.json('/api/documents/missing')).missing,0);
    assert.match((await a.chat('取消缺件 #'+id+' 的关联')).reply,/已解除关联/u);
    assert.equal((await a.json('/api/documents/missing')).missing,1);
    const later=await upload('归档材料.txt','后到的档案也能关联。');
    const [late]=await toNotes({id:'other',provider:'Dot',title:'旧聊天',messages:[
      {role:'user',branch:false,text:'附件：《归档材料.txt》',attachmentCount:1}
    ]});
    const lateChat=await a.json('/api/import',late,201);
    assert.equal((await a.json('/api/source/'+lateChat.id)).fileLinks[0].target,later.id);
    const spreadsheet=execFileSync('python3',['-c',[
      'import zipfile,sys,io','out=io.BytesIO()','with zipfile.ZipFile(out,"w") as z:',
      ' z.writestr("xl/workbook.xml","<workbook/>")','sys.stdout.buffer.write(out.getvalue())'
    ].join('\n')]);
    const sheetName='交付清单.xlsx';
    const [sheetNote]=await toNotes({id:'sheet',provider:'Dot',title:'交付附件',messages:[
      {role:'user',branch:false,text:'附件：《交付清单.xlsx》',attachmentCount:1}
    ]});
    const sheetAnchor=await a.json('/api/import',sheetNote,201);
    await a.upload(sheetName,Buffer.from('unreadable'),[],undefined,400);
    const sheet=await a.upload(sheetName,spreadsheet,[]);
    assert.equal((await a.json('/api/source/'+sheetAnchor.id)).fileLinks[0].target,sheet.id);
    assert.deepEqual((await a.call('/api/original-file/'+sheet.id+'/download')).bytes,spreadsheet);
    assert.equal((await a.json('/api/source/'+sheet.id)).body.trim(),'');
    const backup=join(root,'links.twin-backup');
    writeFileSync(backup,(await a.call('/api/backup/full')).bytes,{mode:0o600});
    const b=await start('restored',backup);
    const saved=await b.json('/api/source/'+archive.id);
    assert.equal(saved.fileLinks[0].target,file.id);
    assert.equal(saved.fileLinks[1].target,null);
    assert.deepEqual((await b.call('/api/original-file/'+saved.fileLinks[0].target+'/download')).bytes,Buffer.from(body));
    assert.equal((await b.json('/api/source/'+linked.id)).dialogue.reply,linked.reply);
    const wiki=(await b.json('/api/personal-projects?project='+encodeURIComponent('北辰'))).project;
    assert.ok(wiki.edges.some(e=>e.proof.id===current.id&&e.object==='5'));
    await b.json('/api/delete',{id:current.id,confirm:true});
    assert.equal((await b.json('/api/source/'+archive.id)).fileLinks[0].target,null);
    assert.doesNotMatch((await b.json('/api/source/'+linked.id)).dialogue.reply,/网关核对单/u);
    assert.equal((await b.call('/api/original-file/'+file.id+'/download')).status,404);
    assert.equal((await b.json('/api/source/'+legacy.id)).body,body);
  }finally{
    await Promise.all(instances.map(app=>app.close()));
    rmSync(root,{recursive:true,force:true});
  }
});

function officeZip(files){
  return execFileSync('python3',['-c',[
    'import sys,zipfile,json,io','out=io.BytesIO()',
    'with zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as z:',
    ' for path,body in json.load(sys.stdin).items(): z.writestr(path,bytes(body["data"]) if isinstance(body,dict) else body)',
    'sys.stdout.buffer.write(out.getvalue())'
  ].join('\n')],{input:JSON.stringify(files)});
}
const ooxml='http://schemas.openxmlformats.org/',rel=ooxml+'officeDocument/2006/relationships';
const packageRel=ooxml+'package/2006/relationships',sheetNS=ooxml+'spreadsheetml/2006/main';
function workbook(n,target='worksheets/custom.xml',formula=n===1?'1/2':'2/4'){
  return officeZip({
    'xl/workbook.xml':`<workbook xmlns="${sheetNS}" xmlns:r="${rel}"><sheets><sheet name="交付" r:id="id3"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`<Relationships xmlns="${packageRel}"><Relationship Id="id3" Type="${rel}/worksheet" Target="${target}"/></Relationships>`,
    'xl/sharedStrings.xml':`<sst xmlns="${sheetNS}"><si><r><t>北</t></r><r><t>辰</t></r></si></sst>`,
    'xl/styles.xml':`<styleSheet xmlns="${sheetNS}"><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="10"/></cellXfs></styleSheet>`,
    'xl/worksheets/custom.xml':`<worksheet xmlns="${sheetNS}"><cols><col min="5" max="5" hidden="1"/></cols><sheetData>
      <row r="1"><c r="A1" t="inlineStr"><is><t>项目</t></is></c><c r="B1" t="s"><v>0</v></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>负责人</t></is></c><c r="B2" t="inlineStr"><is><t>${n===1?'小陈':'小林'}</t></is></c></row>
      <row r="4"><c r="C4" s="1"><v>45292</v></c><c r="E4" t="inlineStr"><is><t>隐藏信息</t></is></c><c r="F4" s="2"><f>${formula}</f><v>0.5</v></c></row>
      <row r="6" hidden="1"><c t="inlineStr"><is><t>隐藏信息</t></is></c></row>
      <row r="9"><c r="AA9" t="inlineStr"><is><t>网关最大重试次数为 ${n===1?3:5} 次。</t></is></c></row>
    </sheetData></worksheet>`
  });
}

test('Office parser respects relationship order, visible rows, raw coordinates, formulas and external boundaries',async()=>{
  const {readOfficeXml}=await import('../web/office-text.mjs');
  const {compareRevisionText}=await import('../dist/server/index.js');
  const sheet=async(n,target)=>readOfficeXml(new File([workbook(n,target)],'计划.xlsx'),true);
  const before=await sheet(1),after=await sheet(2);
  assert.deepEqual(before[0].cells.map(c=>c.ref),['A1','B1','A2','B2','C4','F4','AA9']);
  assert.equal(before[0].cells[4].value,'2024-01-01');
  assert.equal(before[0].cells[5].value,'50%');
  assert.match(before[0].body,/项目：北辰/u);
  assert.doesNotMatch(before[0].body,/隐藏信息/u);
  await assert.rejects(sheet(1,'https://example.invalid/file.xml'));
  await assert.rejects(sheet(1,'worksheets/../custom.xml'));
  const extra={sheet:'统计',cells:[{ref:'B2',value:'小陈'}]};
  const diff=compareRevisionText([...before,extra],[{sheet:'统计',cells:[{ref:'B3',value:'小陈'}]},...after]);
  assert.deepEqual(diff.counts,{added:1,removed:1,modified:3});
  assert.equal(diff.changes[1].old.cell,'F4');
  assert.match(diff.changes[1].next.text,/2\/4/u);
  const ppt=ooxml+'presentationml/2006/main',draw=ooxml+'drawingml/2006/main';
  const slide=t=>`<p:sld xmlns:p="${ppt}" xmlns:a="${draw}"><p:cSld><p:spTree><a:p><a:r><a:t>${t}</a:t></a:r><a:r><a:t>页</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>`;
  const zip=officeZip({
    'ppt/presentation.xml':`<p:presentation xmlns:p="${ppt}" xmlns:r="${rel}"><p:sldIdLst><p:sldId r:id="two"/><p:sldId r:id="one"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels':`<Relationships xmlns="${packageRel}"><Relationship Id="one" Type="${rel}/slide" Target="slides/slide1.xml"/><Relationship Id="two" Type="${rel}/slide" Target="slides/slide2.xml"/></Relationships>`,
    'ppt/slides/slide1.xml':slide('次'),'ppt/slides/slide2.xml':slide('首')
  });
  const slides=await readOfficeXml(new File([zip],'汇报.pptx'),false);
  assert.deepEqual(slides.map(p=>[p.page,p.body]),[[1,'首页'],[2,'次页']]);
});

test('Word pagination keeps model text even when rendered glyphs reorder or a page is unreadable',async()=>{
  const {wordLayout}=await import('../web/office-text.mjs');
  const pages=[{page:1,text:'页眉\n目项 北辰\n1'},{page:3,text:'页眉\n小陈 负责人\n3'}];
  const word=['项目北辰\n负责人小陈'];
  assert.deepEqual(wordLayout(word,{total:3,pages}).map(p=>p.trim()),['项目北辰','','负责人小陈']);
  assert.equal(wordLayout(word,{total:3,pages:pages.slice(0,1)}),null);
  assert.deepEqual(wordLayout(['甲','乙'],{total:2,pages:[]}),['甲','乙']);
});

test('Old Office attachments gain evidence in place on startup, with project, version and cell proofs surviving restore',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-office-test-'));
  let app,db;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    const {createOriginalFileStore}=await import(pathToFileURL(join(root,'original-files.mjs')).href);
    const dataDir=join(root,'active'),name='清单.xlsx',owner='local-owner';
    app=await startLocal({dataDir});await app.close();app=null;
    db=new DatabaseSync(join(dataDir,'twin.sqlite'));
    const store=createOriginalFileStore(db);
    const bytes=[workbook(1),workbook(2)];
    const [old,current]=bytes.map(data=>store.save(owner,{name,bytes:data,requestId:crypto.randomUUID(),
      parts:[{title:name,body:' ',page:null}],modifiedAt:'2026-03-02T11:00:00.000Z'}));
    db.exec('DROP TABLE original_file_cells');
    app=await startLocal({dataDir});
    const count=db.prepare("SELECT count(*) AS n FROM original_file_checks WHERE state='complete'");
    for(let i=0;i<100&&count.get().n<2;i++)await new Promise(resolve=>setTimeout(resolve,100));
    const a=await session(app);
    assert.equal((await a.json('/api/documents/checks')).updated,2);
    const source=await a.json('/api/source/'+old.id);
    assert.equal(source.body,' ');
    assert.ok(source.originalFile.supplement);
    const historical=await a.chat('《清单.xlsx》v1 工作表「交付」的 B2 是什么？');
    assert.match(historical.reply,/交付!B2 · 小陈/u);
    assert.equal(historical.sources[0].id,source.originalFile.supplement);
    assert.match((await a.chat('《清单.xlsx》交付!B2 是什么？')).reply,/交付!B2 · 小林/u);
    assert.equal((await a.chat('《清单.xlsx》工作表「其他」的 B2 是什么？')).sources.length,0);
    await a.upload('敏感.xlsx',workbook(1,undefined,'&quot;password:samplevalue&quot;'),[],undefined,409);
    assert.deepEqual((await a.call('/api/original-file/'+historical.sources[0].id+'/download')).bytes,bytes[0]);
    const response=await a.chat('北辰项目的最大重试次数是多少？');
    assert.match(response.reply,/5 次.*交付!AA9/u);
    const wiki=(await a.json('/api/personal-projects?project='+encodeURIComponent('北辰'))).project;
    assert.ok(wiki.edges.some(e=>e.proof.id===response.sources[0].id&&e.object==='5'));
    assert.ok(wiki.points.some(p=>p.id===response.sources[0].id));
    const diff=await a.json('/api/version-diff?from='+old.id+'&to='+current.id);
    assert.deepEqual(diff.counts,{added:0,removed:0,modified:3});
    assert.equal((await a.upload(name,bytes[0],[],undefined,200)).id,old.id);
    assert.equal((await a.upload(name,bytes[1],[],undefined,200)).id,current.id);
    await a.upload(name,bytes[1],[{title:name,position:1,page:null,body:'伪造正文'}],undefined,400);
    const versions=(await a.json('/api/original-file/'+old.id+'/versions')).versions;
    assert.deepEqual(versions.map(v=>v.version),[2,1]);
    assert.equal(versions[0].modifiedAt,'2026-03-02T11:00:00.000Z');
    const backup=join(root,'copy.twin-backup');
    writeFileSync(backup,(await a.call('/api/backup/full')).bytes,{mode:0o600});
    await app.close();app=null;
    app=await startLocal({dataDir:join(root,'restored'),backup});
    const b=await session(app);
    assert.match((await b.json('/api/source/'+historical.id)).dialogue.reply,/小陈/u);
    assert.equal((await b.json('/api/documents/checks')).pending,0);
    const promoted=await b.json('/api/original-file/'+old.id+'/activate',{id:crypto.randomUUID(),expected:2,confirm:true},201);
    assert.equal(promoted.version,3);
    assert.match((await b.chat('《清单.xlsx》v3 的 B2 是什么？')).reply,/交付!B2 · 小陈/u);
  }finally{
    await app?.close();db?.close();rmSync(root,{recursive:true,force:true});
  }
});


test('Already checked workbooks gain chart evidence per project without moving citations, including after restore',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-charts-'));
  let app,db;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    const {readOfficeXml}=await import('../web/office-text.mjs');
    const {createOriginalFileStore}=await import('../standalone/original-files.mjs');
    const {originalFileProjects}=await import('../dist/server/index.js');
    const dataDir=join(root,'active'),owner='local-owner',name='交付统计.xlsx';
    app=await startLocal({dataDir});await app.close();app=null;
    db=new DatabaseSync(join(dataDir,'twin.sqlite'));
    const store=createOriginalFileStore(db,originalFileProjects);
    const relationship=(id,type,target)=>`<Relationship Id="${id}" Type="${rel}/${type}" Target="${target}"/>`;
    const relationships=content=>`<Relationships xmlns="${packageRel}">${content}</Relationships>`;
    const saved=[];
    for(const retries of [3,5]){
      const entries={
        'xl/workbook.xml':`<workbook xmlns="${sheetNS}" xmlns:r="${rel}"><sheets><sheet name="A区" r:id="a"/><sheet name="B区" r:id="b"/></sheets></workbook>`,
        'xl/_rels/workbook.xml.rels':relationships(['a','b'].map(id=>relationship(id,'worksheet','worksheets/'+id+'.xml')).join(''))
      };
      for(const [id,project,value] of [['a','北辰',retries],['b','云帆',7]]){
        entries['xl/worksheets/'+id+'.xml']=`<worksheet xmlns="${sheetNS}" xmlns:r="${rel}"><sheetData><row r="1">
          <c t="inlineStr"><is><t>项目：${project}</t></is></c></row></sheetData><drawing r:id="d"/></worksheet>`;
        entries['xl/worksheets/_rels/'+id+'.xml.rels']=relationships(relationship('d','drawing','../drawings/'+id+'.xml'));
        entries['xl/drawings/'+id+'.xml']=`<wsDr xmlns="${ooxml}drawingml/2006/spreadsheetDrawing" xmlns:r="${rel}">
          <oneCellAnchor><from><col>2</col><row>3</row></from><chart xmlns="${ooxml}drawingml/2006/chart" r:id="c"/></oneCellAnchor></wsDr>`;
        entries['xl/drawings/_rels/'+id+'.xml.rels']=relationships(relationship('c','chart','../charts/'+id+'.xml'));
        entries['xl/charts/'+id+'.xml']=`<chart xmlns="${ooxml}drawingml/2006/chart"><title><tx><rich>
          <p xmlns="${ooxml}drawingml/2006/main"><r><t>网关最大重试次数为 ${value} 次。</t></r></p></rich></tx></title></chart>`;
      }
      const bytes=officeZip(entries),parts=await readOfficeXml(new File([bytes],name),true);
      const original=store.save(owner,{name,bytes,parts,requestId:crypto.randomUUID()});
      store.markChecked(owner,original.id);
      saved.push({...original,bytes});
    }
    db.exec("UPDATE original_file_checks SET generation='1-vision'; DROP TABLE original_file_figures");
    app=await startLocal({dataDir});
    for(let i=0;i<100&&db.prepare('SELECT COUNT(*) AS n FROM original_file_figures').get().n<4;i++)
      await new Promise(resolve=>setTimeout(resolve,100));
    const a=await session(app),[old,current]=saved;
    assert.equal((await a.json('/api/documents/checks')).updated,2);
    assert.equal((await a.json('/api/source/'+old.id)).body,'项目：北辰');
    for(const [project,value,sheet] of [['北辰',5,'A区'],['云帆',7,'B区']]){
      const answer=await a.chat(project+'项目网关最大重试次数是多少？');
      assert.match(answer.reply,new RegExp(value+' 次.*'+sheet+' · C4 · 图表 1'));
      assert.equal(answer.sources.length,1);
      const wiki=(await a.json('/api/personal-projects?project='+encodeURIComponent(project))).project;
      assert.ok(wiki.edges.some(e=>e.object===String(value)&&e.proof.id===answer.sources[0].id));
    }
    const diff=await a.json('/api/version-diff?from='+old.id+'&to='+current.id);
    assert.deepEqual(diff.counts,{added:0,removed:0,modified:1});
    assert.equal(diff.changes[0].old.visual.sheet,'A区');
    const answer=await a.chat('《交付统计.xlsx》v1 工作表「A区」中的图表 1 写了什么？');
    assert.match(answer.reply,/3 次/u);
    assert.equal((await a.call('/api/original-file/'+answer.sources[0].id+'/figure')).status,404);
    assert.equal((await a.upload(name,current.bytes,[],undefined,200)).id,current.id);
    assert.equal(db.prepare('SELECT count(*) n FROM original_file_figures').get().n,4);
    const backup=join(root,'saved.twin-backup');
    writeFileSync(backup,(await a.call('/api/backup/full')).bytes,{mode:0o600});
    await app.close();app=null;
    app=await startLocal({dataDir:join(root,'restored'),backup});
    const b=await session(app);
    assert.equal((await b.json('/api/documents/checks')).pending,0);
    assert.match((await b.json('/api/source/'+answer.id)).dialogue.reply,/3 次/u);
    assert.deepEqual((await b.call('/api/original-file/'+answer.sources[0].id+'/download')).bytes,old.bytes);
  }finally{await app?.close();db?.close();rmSync(root,{recursive:true,force:true});}
});


function formulaBook(price){
  return officeZip({
    'xl/workbook.xml':`<workbook xmlns="${sheetNS}" xmlns:r="${rel}"><sheets>
      <sheet name="汇总" r:id="a"/><sheet name="明细 表" r:id="b"/></sheets>
      <definedNames><definedName name="折扣">'明细 表'!$C$1</definedName></definedNames></workbook>`,
    'xl/_rels/workbook.xml.rels':`<Relationships xmlns="${packageRel}">${['a','b'].map(id=>
      `<Relationship Id="${id}" Type="${rel}/worksheet" Target="worksheets/${id}.xml"/>`).join('')}</Relationships>`,
    'xl/worksheets/a.xml':`<worksheet xmlns="${sheetNS}"><sheetData>
      <row r="1"><c t="inlineStr"><is><t>项目：北辰</t></is></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>应付</t></is></c>
      <c r="B2"><f>ROUND(SUM('明细 表'!B2:B3)*(1-折扣),2)</f><v>54</v></c></row>
    </sheetData></worksheet>`,
    'xl/worksheets/b.xml':`<worksheet xmlns="${sheetNS}"><sheetData>
      <row r="1"><c r="C1"><v>0.1</v></c></row>
      <row r="2"><c r="A2"><v>${price}</v></c><c r="B2"><f t="shared" si="1" ref="B2:B3">A2*2</f></c></row>
      <row r="3"><c r="A3"><v>20</v></c><c r="B3"><f t="shared" si="1"/></c></row>
    </sheetData></worksheet>`
  });
}

test('An upgraded workbook and two embedded tables trace only their own version, keep old source lines and survive restore',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-formulas-'));
  let app,db;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    const {createOfficeReader}=await import(pathToFileURL(join(root,'file-checks.mjs')).href);
    const {createOriginalFileStore}=await import('../standalone/original-files.mjs');
    const {originalFileProjects}=await import('../dist/server/index.js');
    const dataDir=join(root,'active'),owner='local-owner';
    app=await startLocal({dataDir});await app.close();app=null;
    db=new DatabaseSync(join(dataDir,'twin.sqlite'));
    const store=createOriginalFileStore(db,originalFileProjects),read=createOfficeReader(),records=[];
    for(const name of ['付款.xlsx','计划.pptx']){
      const embedded=name.endsWith('pptx'),versions=[];
      for(const price of [10,15]){
        const book=formulaBook(price),ns=ooxml+'presentationml/2006/main';
        const bytes=embedded?officeZip({
          'ppt/presentation.xml':`<p:presentation xmlns:p="${ns}" xmlns:r="${rel}"><p:sldIdLst><p:sldId r:id="r"/></p:sldIdLst></p:presentation>`,
          'ppt/_rels/presentation.xml.rels':`<Relationships xmlns="${packageRel}"><Relationship Id="r" Type="${rel}/slide" Target="slides/a.xml"/></Relationships>`,
          'ppt/slides/a.xml':`<p:sld xmlns:p="${ns}" xmlns:r="${rel}"><p:spTree><p:oleObj r:id="one"/><p:oleObj r:id="two"/></p:spTree></p:sld>`,
          'ppt/slides/_rels/a.xml.rels':`<Relationships xmlns="${packageRel}">${['one','two'].map(id=>
            `<Relationship Id="${id}" Type="${rel}/package" Target="../embeddings/${id}.xlsx"/>`).join('')}</Relationships>`,
          'ppt/embeddings/one.xlsx':book,'ppt/embeddings/two.xlsx':formulaBook(99)
        }):book;
        const {parts}=await read(name,bytes);
        assert.equal(parts[0].cells[2].calc.result,price===10?'54':'63');
        assert.equal(parts[1].cells.at(-1).formula,'A3*2');
        // Simulate the prior release: no metadata for embedded cells and
        // the uncached shared follower had no line or source yet.
        for(const p of parts){
          if(p.sheet==='明细 表'){
            p.cells.pop();p.body=p.body.split('\n').slice(0,-1).join('\n');
            if(embedded)p.visual.refs.pop();
          }
          if(embedded){delete p.cells;delete p.sheet;}
          else for(const cell of p.cells)delete cell.calc;
        }
        const result=store.save(owner,{name,bytes,parts,requestId:crypto.randomUUID()});
        store.markChecked(owner,result.id);
        versions.push({...result,bytes,original:parts[0].body});
      }
      records.push({name,versions,embedded});
    }
    db.exec("UPDATE original_file_checks SET generation='office-images-2-vision'");
    app=await startLocal({dataDir});
    for(let i=0;i<150&&db.prepare("SELECT count(*) n FROM original_file_checks WHERE generation LIKE 'office-images-4-%'").get().n<4;i++)
      await new Promise(resolve=>setTimeout(resolve,100));
    const a=await session(app);assert.equal((await a.json('/api/documents/checks')).updated,4);
    let last;
    for(const {name,embedded,versions} of records){
      const location=embedded?'第 1 页嵌入对象 1 内表「汇总」':'工作表「汇总」';
      for(const [i,v] of versions.entries()){
        assert.equal((await a.json('/api/source/'+v.id)).body,v.original);
        const q='《'+name+'》v'+(i+1)+' '+location+' 的 B2';
        assert.match((await a.chat(q+' 是多少？')).reply,/文件值 54/u);
        last=await a.chat('这个数字怎么算出来的？');
        assert.equal(last.reply,(await a.chat(q+' 是怎么算出来的？')).reply);
        assert.equal(last.sources.length,6,last.reply);
        assert.equal(last.reply.includes('不一致'),i===1);
        assert.match(last.reply,i===0?/本机复算 54/u:/复算 63/u);
        assert.match(last.reply,/A3\*2/u);assert.doesNotMatch(last.reply,/嵌入对象 2|直接记录值 99/u);
        for(const point of last.sources){
          const proof=await a.json('/api/source/'+point.id);
          assert.equal(proof.originalFile.version,i+1);
          assert.deepEqual((await a.call('/api/original-file/'+point.id+'/download')).bytes,v.bytes);
        }
      }
      if(!embedded){
        const named=await a.chat('《付款.xlsx》应付金额怎么算出来的？');
        assert.match(named.reply,/复算 63/u);
      }
      const diff=await a.json('/api/version-diff?from='+versions[0].id+'&to='+versions[1].id);
      assert.deepEqual(diff.counts,{added:0,removed:0,modified:3});
      const seen=db.prepare('SELECT count(*) n FROM original_file_segments').get().n;
      assert.equal((await a.upload(name,versions[1].bytes,[],undefined,200)).id,versions[1].id);
      assert.equal(db.prepare('SELECT count(*) n FROM original_file_segments').get().n,seen);
      assert.equal((await a.json('/api/original-file/'+versions[0].id+'/versions')).versions.length,2);
    }
    const backup=join(root,'copy.twin-backup');
    writeFileSync(backup,(await a.call('/api/backup/full')).bytes,{mode:0o600});
    await app.close();app=null;
    app=await startLocal({dataDir:join(root,'restored'),backup});
    const b=await session(app);
    assert.equal((await b.json('/api/documents/checks')).pending,0);
    assert.equal((await b.json('/api/source/'+last.id)).dialogue.reply,last.reply);
    assert.match((await b.chat('《计划.pptx》v1 第 1 页嵌入对象 2 内表「汇总」B2 怎么算的？')).reply,/直接记录值 99/u);
  }finally{await app?.close();db?.close();rmSync(root,{recursive:true,force:true});}
});


function linkedWorkbook(report,n,cached=true,project='北辰',factor=2){
  const name=report?'汇总':'明细';
  const files={
    'xl/workbook.xml':`<workbook xmlns="${sheetNS}" xmlns:r="${rel}"><sheets><sheet name="${name}" r:id="s"/></sheets>
      ${report?'<externalReferences><externalReference r:id="e"/></externalReferences>':''}</workbook>`,
    'xl/_rels/workbook.xml.rels':`<Relationships xmlns="${packageRel}"><Relationship Id="s" Type="${rel}/worksheet" Target="worksheets/tab.xml"/>
      ${report?`<Relationship Id="e" Type="${rel}/externalLink" Target="externalLinks/externalLink1.xml"/>`:''}</Relationships>`,
    'xl/worksheets/tab.xml':`<worksheet xmlns="${sheetNS}"><sheetData>
      <row r="1"><c r="A1" t="str"><v>项目：${project}</v></c></row>
      ${report?`<row r="2"><c r="B2"><f>SUM(C2#)*${factor}</f><v>${(n+5)*factor}</v></c>
        <c r="C2"><f t="array" ref="C2:C3">_xlfn._xlws.FILTER('[1]明细'!B2:B4,'[1]明细'!A2:A4="北")</f><v>${n}</v></c></row>`:
      [n,n+50,5].map((v,i)=>`<row r="${i+2}"><c r="A${i+2}" t="str"><v>${i===1?'南':'北'}</v></c><c r="B${i+2}"><v>${v}</v></c></row>`).join('')}
      </sheetData></worksheet>`
  };
  if(report){
    files['xl/externalLinks/externalLink1.xml']=`<externalLink xmlns="${sheetNS}" xmlns:r="${rel}"><externalBook r:id="p">
      <sheetNames><sheetName val="明细"/></sheetNames>${cached?`<sheetDataSet><sheetData sheetId="0"><row r="2"><cell r="B2"><v>${n}</v></cell></row></sheetData></sheetDataSet>`:''}
      </externalBook></externalLink>`;
    files['xl/externalLinks/_rels/externalLink1.xml.rels']=`<Relationships xmlns="${packageRel}"><Relationship Id="p" Type="${rel}/externalLinkPath" TargetMode="External" Target="file:///private/forbidden/报价.xlsx"/></Relationships>`;
  }
  return officeZip(files);
}

test('Late workbook matches cached external links, traces spill cells, and isolates changed inputs across versions',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-linked-'));
  let app;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    app=await startLocal({dataDir:join(root,'active')});
    const a=await session(app),q='《结算.xlsx》汇总!B2';
    const first=linkedWorkbook(true,10),second=linkedWorkbook(true,20);
    const low=linkedWorkbook(false,10),high=linkedWorkbook(false,20);
    const r=await a.upload('结算.xlsx',first,[]);
    const missing=await a.chat(q+'怎么算的？');
    assert.match(missing.reply,/待补关联表《报价.xlsx》/u);
    const l=await a.upload('报价.xlsx',low,[]);
    const trace=await a.chat(q+'怎么算的？');
    assert.match(trace.reply,/本机复算 30/u);
    assert.match(trace.reply,/关联缓存匹配/u);
    assert.doesNotMatch(trace.reply,/forbidden/u);
    const proof=await a.json('/api/source/'+r.id);
    assert.equal(proof.originalFile.cells.find(c=>c.ref==='B2').calc.result,'30');
    assert.match((await a.chat('《结算.xlsx》汇总!C3 怎么算的？')).reply,/数组输出来自 C2.*复算 5/u);
    const h=await a.upload('报价.xlsx',high,[]);
    const trial=await a.chat(q+'为什么变了？');
    assert.match(trial.reply,/关联表试算.*v1/u);
    assert.match(trial.reply,/只把此输入换回旧值，结果由 50 变为 30/u);
    assert.match((await a.chat(q+'怎么算的？')).reply,/本机复算 30/u);
    const s=await a.upload('结算.xlsx',second,[]);
    assert.match((await a.chat(q+'怎么算的？')).reply,/本机复算 50/u);
    const why=await a.chat('这个数字为什么变了？');
    assert.match(why.reply,/数字变化 · v1 → v2/u);
    assert.match(why.reply,/明细!B2.*只把此输入换回旧值，结果由 50 变为 30/u);
    assert.doesNotMatch(why.reply,/明细!B3/u);
    for(const [id,bytes] of [[l.id,low],[h.id,high],[r.id,first],[s.id,second]]){
      assert.ok(why.sources.some(p=>p.id===id),why.reply);
      assert.deepEqual((await a.call('/api/original-file/'+id+'/download')).bytes,bytes);
    }
    const diff=await a.json('/api/version-diff?from='+r.id+'&to='+s.id);
    assert.equal(diff.counts.modified,2);
    const backup=join(root,'copy.twin-backup');
    writeFileSync(backup,(await a.call('/api/backup/full')).bytes,{mode:0o600});
    await app.close();app=null;
    app=await startLocal({dataDir:join(root,'restored'),backup});
    const b=await session(app);
    assert.equal((await b.json('/api/source/'+why.id)).dialogue.reply,why.reply);
    assert.equal((await b.chat(q+'为什么变了？')).reply,why.reply);
  }finally{await app?.close();rmSync(root,{recursive:true,force:true});}
});

test('Same filenames respect projects, conflicting or undated late revisions stay unresolved, and formula edits are checked independently',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-link-scope-'));
  let app;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    app=await startLocal({dataDir:join(root,'active')});
    const a=await session(app),q='《结算.xlsx》汇总!B2 怎么算的？';
    await a.upload('结算.xlsx',linkedWorkbook(true,10),[]);
    await a.upload('待核.xlsx',linkedWorkbook(true,10,false),[]);
    await a.upload('报价.xlsx',linkedWorkbook(false,10,true,'南湖'),[]);
    assert.match((await a.chat(q)).reply,/项目不一致/u);
    await a.upload('报价.xlsx',linkedWorkbook(false,20),[]);
    assert.match((await a.chat(q)).reply,/与当时的缓存不符/u);
    assert.match((await a.chat('《待核.xlsx》汇总!B2 怎么算的？')).reply,/后补同名表试算/u);
    await a.upload('报价.xlsx',linkedWorkbook(false,10),[]);
    assert.match((await a.chat('《待核.xlsx》汇总!B2 怎么算的？')).reply,/历史版本不明确/u);
    const resolved=await a.chat(q);
    assert.match(resolved.reply,/《报价.xlsx》v2（关联缓存匹配）/u);
    await a.upload('结算.xlsx',linkedWorkbook(true,10,true,'北辰',3),[]);
    const why=await a.chat('这个数字为什么变了？');
    assert.match(why.reply,/只换回旧公式，结果由 45 变为 30/u);
    assert.doesNotMatch(why.reply,/输入有变化/u);
    assert.match((await a.chat('《结算.xlsx》汇总!B2 引用了哪些单元格？')).reply,/明细!B2/u);
    await a.chat('《结算.xlsx》这版跟上版改了什么？');
    assert.match((await a.chat('这个数字为什么变了？')).reply,/只换回旧公式，结果由 45 变为 30/u);
  }finally{await app?.close();rmSync(root,{recursive:true,force:true});}
});

test('Embedded external arrays use the earlier file timestamp even for out-of-order arrivals',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-embedded-refs-'));
  let app;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    app=await startLocal({dataDir:join(root,'active')});
    const a=await session(app),ns=ooxml+'presentationml/2006/main';
    const day=n=>Date.UTC(2026,1,n);
    const embedded=officeZip({
      'ppt/presentation.xml':`<p:presentation xmlns:p="${ns}" xmlns:r="${rel}"><p:sldIdLst><p:sldId r:id="r"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels':`<Relationships xmlns="${packageRel}"><Relationship Id="r" Type="${rel}/slide" Target="slides/a.xml"/></Relationships>`,
      'ppt/slides/a.xml':`<p:sld xmlns:p="${ns}" xmlns:r="${rel}"><p:spTree><p:oleObj r:id="x"/></p:spTree></p:sld>`,
      'ppt/slides/_rels/a.xml.rels':`<Relationships xmlns="${packageRel}"><Relationship Id="x" Type="${rel}/package" Target="../embeddings/x.xlsx"/></Relationships>`,
      'ppt/embeddings/x.xlsx':linkedWorkbook(true,10,false)
    });
    await a.upload('报告.pptx',embedded,[],undefined,201,day(10));
    const low=linkedWorkbook(false,10);
    const expected=await a.upload('报价.xlsx',low,[],undefined,201,day(9));
    await a.upload('报价.xlsx',linkedWorkbook(false,20),[],undefined,201,day(11));
    await a.upload('报价.xlsx',linkedWorkbook(false,1),[],undefined,201,day(2));
    const q='《报告.pptx》第 1 页嵌入对象 1 内表「汇总」的 B2';
    const reply=await a.chat(q+'是多少？');
    assert.match(reply.reply,/本机复算 30.*按文件修改时间推定/u);
    assert.ok(reply.sources.some(p=>p.id===expected.id),reply.reply);
    const trace=await a.chat('这个数字怎么算出来的？');
    assert.match(trace.reply,/明细!B2.*直接记录值 10/u);
    assert.doesNotMatch(trace.reply,/直接记录值 20/u);
    assert.deepEqual((await a.call('/api/original-file/'+trace.sources[0].id+'/download')).bytes,embedded);
    assert.deepEqual((await a.call('/api/original-file/'+expected.id+'/download')).bytes,low);
  }finally{await app?.close();rmSync(root,{recursive:true,force:true});}
});

test('A range gaining and losing its last value past the normal trace limit cites only the version with a real row',async()=>{
  const root=mkdtempSync(join(tmpdir(),'twin-range-'));
  let app;
  try{
    execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',root]);
    const {startLocal}=await import(pathToFileURL(join(root,'start.mjs')).href);
    app=await startLocal({dataDir:join(root,'active')});
    const a=await session(app);
    for(const [month,size] of [80,81,80].entries()){
      const file=officeZip({
        'xl/workbook.xml':`<workbook xmlns="${sheetNS}" xmlns:r="${rel}"><sheets><sheet name="月报" r:id="s"/></sheets></workbook>`,
        'xl/_rels/workbook.xml.rels':`<Relationships xmlns="${packageRel}"><Relationship Id="s" Type="${rel}/worksheet" Target="worksheets/tab.xml"/></Relationships>`,
        'xl/worksheets/tab.xml':`<worksheet xmlns="${sheetNS}"><sheetData>
          <row r="1"><c r="A1" t="str"><v>第${month+1}月</v></c><c r="B1"><f>SUM(A2:A82)</f><v>${size}</v></c></row>
          ${Array.from({length:size},(_,i)=>`<row r="${i+2}"><c r="A${i+2}"><v>1</v></c></row>`).join('')}
          </sheetData></worksheet>`
      });
      const v=await a.upload('合计.xlsx',file,[]);
      if(v.version===1)continue;
      const why=await a.chat('《合计.xlsx》月报!B1 为什么变了？');
      assert.match(why.reply,/依据 · v2 .*月报!A82 .*留空，结果由 81 变为 80/u);
      assert.match(why.reply,size===81?/旧版未见此格/u:/新版未见此格/u);
    }
    assert.equal((await a.json('/api/original-file/1/versions')).versions.length,3);
  }finally{await app?.close();rmSync(root,{recursive:true,force:true});}
});
