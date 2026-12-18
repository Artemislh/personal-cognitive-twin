import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {originalNeeds,originalFileProjects,personalSensitive,foldProjectChanges} from '../dist/server/index.js';
import {createFileLinks} from '../standalone/file-links.mjs';
import {createOriginalFileStore} from '../standalone/original-files.mjs';
import {toNotes,parseExport} from '../web/archive.js';
import {archiveRecords} from '../web/archive-format.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');
function setup(t){
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  t.after(()=>db.close());
  const owner='synthetic',files=createOriginalFileStore(db,originalFileProjects);
  const make=()=>createFileLinks(db,owner,{describe:originalNeeds,projects:originalFileProjects,sensitive:personalSensitive,fold:foldProjectChanges});
  const note=(source,title,body,rev=1)=>db.prepare("INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev) VALUES (?,?,?,?,'[]',?,?,?) RETURNING id")
    .get(owner,source,title,body,digest(body),new Date().toISOString(),rev).id;
  const upload=(name,body,user=owner)=>files.save(user,{name,bytes:Buffer.from(body),requestId:crypto.randomUUID(),
    parts:[{title:name,body,page:null}]});
  const archive=async(messages,title='历史记录')=>{
    const [record]=await toNotes({id:crypto.randomUUID(),provider:'Dot',title,messages:messages.map(m=>({
      role:'user',branch:false,attachmentCount:1,...m
    }))});
    return note(record.source,record.title,record.body);
  };
  return {db,owner,upload,archive,note,links:make(),make};
}

test('No automatic guess for count-only, mismatched checksums, other branches, owners or ambiguous names',async t=>{
  const {archive,upload,links}=setup(t);
  const name='联调核对单.txt';
  const north=upload(name,'北辰项目\n负责人：小李');
  upload(name,'云帆项目\n负责人：小周');
  upload('私密材料.txt','敏感信息','other');
  const id=await archive([
    {text:'无文件名'},{text:'见附件',attachments:[{name}]},{text:'北辰项目，附件：《联调核对单.txt》'},
    {text:'见附件',attachments:[{name,sha256:'0'.repeat(64)}]},
    {text:'附件：《私密材料.txt》'},{text:'其他分支',branch:true,attachments:[{name}]}
  ]);
  assert.equal(links.status().missing,4);
  assert.equal(links.status().total,5);
  const attached=links.status(true).items;
  assert.equal(attached.length,1);
  assert.equal(attached[0].target,north.id);
  assert.equal(attached[0].source,id);
  assert.equal(links.related(north.id).length,1);
});

test('Named references obey project aliases, while two competing projects cannot claim an unlabelled file',async t=>{
  const {archive,upload,links,db,owner,note}=setup(t);
  const name='验收核对单.txt';
  await archive([{text:'北辰项目，附件：《验收核对单.txt》'},{text:'云帆项目，附件：《验收核对单.txt》'}]);
  upload(name,'无项目线索');
  assert.equal(links.status().linked,0);
  const source=upload(name,'星河项目\n负责人：小赵');
  const turn=note('~dialogue-'+crypto.randomUUID(),'聊天','用户原话');
  db.prepare("INSERT INTO personal_project_changes(owner,turn,kind,prior,label) VALUES (?,?,'rename','北辰','星河')").run(owner,turn);
  links.reconsider();
  assert.equal(links.status().linked,1);
  assert.equal(links.status(true).items[0].target,source.id);
});

test('Existing supplementary text can identify a count-only attachment, with no change to the original message',async t=>{
  const {archive,upload,links,note,db,make}=setup(t);
  const source=await archive([{text:'这里是表格。'}]);
  const {body,content_hash}=db.prepare('SELECT body,content_hash FROM note_versions WHERE id=?').get(source);
  const line=archiveRecords(body)[0].line;
  const text='网关最大重试次数为3次。';
  const old=upload('旧网关.txt',text);
  assert.equal(links.status().linked,0);
  note('document-sup-'+source+'-'+(line-1)+'-'+content_hash.slice(0,16)+'-'+'a'.repeat(40),'[手动补档 · 非原附件核验] 旧网关.txt',text);
  assert.equal(links.status(true).items[0].target,old.id);
  assert.deepEqual(make().status(true),links.status(true));
  assert.equal(db.prepare('SELECT body FROM note_versions WHERE id=?').get(source).body,body);
});

test('Old extracted text with a renamed original requires exact substantial text and user access must be enabled',t=>{
  const {upload,note,links}=setup(t);
  const text='这是一份早期提取的文件，完整记录了如何将网关回退到稳定版本。';
  const source=note('document-'+'f'.repeat(40)+'-001','[TXT 原文] 旧名称.txt',text);
  upload('旧名称.txt',text+'不同。','other');
  const first=upload('修订后的名称.txt',text);
  note('~governance-policy','设置','{"enabled":false}');
  assert.deepEqual(links.status(),{paused:true});
  assert.deepEqual(links.related(source),[]);
  note('~governance-policy','设置','{"enabled":true}',2);
  assert.equal(links.related(source)[0].target,first.id);
  assert.equal(links.related(source)[0].method,'text');
});

test('Structured hints retain only allowed fields and preserve v2 text offsets',async()=>{
  const chat=parseExport({format:'dot-chat-text-v1',id:'hints',messages:[
    {role:'user',text:'见附件',attachments:[{name:'folder/文档.pdf',size_bytes:80,sha256:'A'.repeat(64),url:'https://invalid.test/no'}]},
    {role:'user',text:'原话第二行',attachments:[{name:'https://secret.invalid/name.pdf',id:'private'}]}
  ]})[0];
  const [note]=await toNotes(chat);
  assert.doesNotMatch(note.body,/folder|private|https|invalid/u);
  const [one,two]=archiveRecords(note.body);
  assert.deepEqual(one.attachments,[{name:'文档.pdf',size:80,sha256:'a'.repeat(64)}]);
  assert.deepEqual(two.attachments,[]);
  assert.equal(note.body.split('\n')[two.line-1],two.text);
});


test('Ordinary Office attachments stay binary-only in the personal importer',async()=>{
  const {inspectMaterial}=await import('../web/materials.mjs');
  for(const ext of ['doc','xls','xlsx','ppt','pptx']){
    const file=new File(['fixture'],'归档.'+ext);
    const parsed=await inspectMaterial(file,{keepWithoutText:true,readOCR:()=>assert.fail('no image OCR on Office containers')});
    assert.equal(parsed.rawOnly,true);
    assert.equal(parsed.parts.length,0);
    await assert.rejects(inspectMaterial(file),/暂不支持/u);
  }
});
