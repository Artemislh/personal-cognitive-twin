import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
import {originalFileProjects,personalSensitive} from '../dist/server/index.js';
import {createOriginalFileStore} from '../standalone/original-files.mjs';
import {createFileChecks} from '../standalone/file-checks.mjs';

const owner='local';
const part={title:'[PDF 第 1 页] 报告.pdf',body:'REPORT',page:1};
const extra={title:'[本机 OCR · 第 1 页] 报告.pdf',body:'北辰项目\n负责人：小李',recognized:true,page:1};
function setup(t){
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  t.after(()=>db.close());
  const store=createOriginalFileStore(db,originalFileProjects);
  const save=(name='报告.pdf',text=name,parts=[part],user=owner)=>store.save(user,{
    name,parts,requestId:crypto.randomUUID(),bytes:Buffer.from(text),modifiedAt:'2026-01-02T00:00:00.000Z'
  });
  return {db,store,save};
}

test('Check commits use immutable head, owner and policy revision; stale results cannot restore a deleted or replaced file',t=>{
  const {db,store,save}=setup(t);
  save('其他.pdf','other',[part],'someone');
  save('笔记.txt');
  const original=save();
  const result={state:'complete',parts:[extra]};
  const first=store.nextCheck(owner);
  assert.equal(first.head,original.id);
  assert.equal(store.finishCheck('someone',first,result),null);
  const updated=save('报告.pdf','new');
  assert.equal(store.finishCheck(owner,first,result),null);
  const second=store.nextCheck(owner);
  assert.equal(second.head,updated.id);
  const policy=db.prepare("INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev) VALUES (?,'~governance-policy','policy',?,'[]','hash','2026-01-01',?)");
  policy.run(owner,'{"enabled":false}',1);
  assert.equal(store.nextCheck(owner),null);
  assert.deepEqual(store.checkStatus(owner),{paused:true});
  policy.run(owner,'{"enabled":true}',2);
  assert.equal(store.finishCheck(owner,second,result),null);
  const third=store.nextCheck(owner);
  db.prepare('DELETE FROM note_versions WHERE id=?').run(updated.id);
  assert.equal(store.finishCheck(owner,third,result),null);
  assert.equal(store.download(owner,updated.id),null);
  assert.equal(db.prepare('SELECT count(*) n FROM original_file_checks').get().n,0);
  assert.equal(store.nextCheck('someone').name,'其他.pdf');
});

test('Only absent OCR is appended, reviewed text is preserved and concurrent checks create at most one version',t=>{
  const {db,store,save}=setup(t);
  const original=save('报告.pdf','file',[part,extra]);
  const one=store.nextCheck(owner),two=store.nextCheck(owner);
  const reading={state:'complete',parts:[{...extra,corrected:true,body:'误识别'},{
    ...extra,page:3,title:'[本机 OCR · 第 3 页] 报告.pdf',body:'项目进度：已交付'
  }]};
  const next=store.finishCheck(owner,one,reading);
  assert.equal(next.version,2);
  assert.equal(store.finishCheck(owner,two,reading),null);
  assert.equal(store.nextCheck(owner),null);
  assert.equal(store.checkStatus(owner).updated,1);
  assert.equal(db.prepare('SELECT count(*) n FROM original_file_blobs').get().n,1);
  assert.equal(db.prepare('SELECT modified_at FROM original_file_times WHERE source=?').get(next.id).modified_at,'2026-01-02T00:00:00.000Z');
  assert.equal(db.prepare('SELECT body FROM note_versions WHERE id=?').get(next.sources[1]).body,extra.body);
  assert.equal(store.info(owner,next.sources[2]).page,3);
  assert.equal(store.info(owner,original.id).current,false);
  assert.equal(store.versions(owner,next.id).versions[0].enriched,1);
  assert.throws(()=>store.save(owner,{name:'报告.pdf',bytes:Buffer.from('file'),parts:[extra],
    requestId:crypto.randomUUID(),basedOn:original.id}),/更新/u);
});

test('Failures back off without blocking the next document, unchanged files do not gain versions',t=>{
  const {store,save}=setup(t);
  const bad=save('无效.pdf'),good=save('有效.pdf');
  store.finishCheck(owner,store.nextCheck(owner,10),{state:'retry'},10);
  assert.equal(store.nextCheck(owner,20).head,good.id);
  store.finishCheck(owner,store.nextCheck(owner,20),{state:'complete',parts:[part]},20);
  assert.equal(store.nextCheck(owner,30),null);
  assert.equal(store.nextCheck(owner,30010).head,bad.id);
  assert.equal(store.versions(owner,good.id).versions.length,1);
  assert.equal(store.checkStatus(owner).retry,1);
});

test('Background review skips stored secrets, withholds newly detected secrets and cancels in-flight processing',async t=>{
  const {store,save}=setup(t);
  save('existing.pdf','existing',[{...part,body:'password: TEST_ONLY_FAKE_HOST_PASSWORD'}]);
  save('new.pdf');
  const active=save('active.pdf');
  const seen=[];
  let began;
  const started=new Promise(resolve=>{began=resolve;});
  const checks=createFileChecks({owner,store,serialize:async task=>task(),busy:()=>false,sensitive:personalSensitive,
    refresh:()=>assert.fail('unapproved text'),inspect:async(job,signal)=>{
      seen.push(job.name);
      if(job.head===active.id){
        began();
        await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
        return {state:'complete',parts:[extra]};
      }
      return {state:'complete',parts:[{...extra,body:'password: TEST_ONLY_FAKE_HOST_PASSWORD'}]};
    }});
  try{
    checks.wake(0);
    await Promise.race([started,wait(3000,null,{ref:false}).then(()=>assert.fail('not started'))]);
    checks.policyChanged(false);
    await checks.close();
    assert.deepEqual(seen,['new.pdf','active.pdf']);
    assert.equal(store.checkStatus(owner).withheld,2);
    assert.equal(store.nextCheck(owner).head,active.id);
  }finally{await checks.close();}
});
