import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {inputFiles,parseExport,toNotes,archiveSensitiveHints} from '../web/archive.js';
const msg=(role,text,create_time,extra={})=>({author:{role},content:{parts:[text]},create_time,...extra});
const sample={id:'stable-id',title:'旧笔记',is_archived:true,create_time:1600000000,current_node:'b',
  mapping:{
    a:{message:msg('user','  保留空白。  ',1600000010)},
    b:{parent:'a',message:msg('assistant','确认。',1600000020)},
    c:{parent:'a',message:msg('assistant','另一版。',1600000021)},
    d:{parent:'a',message:msg('assistant','隐藏',1600000022,{metadata:{is_visually_hidden_from_conversation:true}})},
    e:{parent:'a',message:msg('tool','工具内容',1600000023)},
  }};
test('archived text, alternative branches and stable raw-only IDs',async()=>{
  const [chat]=parseExport([sample]);
  assert.equal(chat.archived,true);assert.equal(chat.messages.length,3);assert.equal(chat.messages[2].branch,true);
  const [one]=await toNotes(chat);assert.match(one.body,/已归档/u);assert.match(one.body,/  保留空白。  /u);assert.match(one.body,/其他分支/u);
  assert.doesNotMatch(one.body,/隐藏|工具内容/u);assert.equal(one.raw_only,true);
  assert.equal((await toNotes(parseExport([sample])[0]))[0].source,one.source);
});
test('long message splits safely and stable on repeat',async()=>{
  const long='😀'.repeat(12000);
  const part=await toNotes(parseExport({format:'dot-chat-text-v1',id:'local',messages:[{role:'user',text:long}]})[0]);
  assert.ok(part.length>1);
  for(const m of part){assert.ok(m.body.length<=14000);assert.doesNotMatch(m.body,/[\uD800-\uDFFF]/u);}
  assert.equal(part.map(p=>(p.body.match(/😀/gu)||[]).length).reduce((a,b)=>a+b),12000);
});
test('ZIP only extracts conversation JSON',async()=>{
  const tmp=mkdtempSync(join(tmpdir(),'cog-archive-test-'));
  try{
    const path=join(tmp,'export.zip');
    const code='import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:\n z.writestr("export/conversations-001.json",sys.stdin.read())\n z.writestr("user.json","private non-chat account data")';
    const res=spawnSync('python3',['-c',code,path],{input:JSON.stringify([sample])});assert.equal(res.status,0);
    const [entry,...rest]=await inputFiles([new File([readFileSync(path)],'export.zip')]);
    assert.equal(rest.length,0);assert.equal(parseExport(JSON.parse(await entry.text()))[0].archived,true);
    await assert.rejects(inputFiles([new File(['invalid ZIP'],'broken.zip')]),/ZIP/u);
  }finally{rmSync(tmp,{recursive:true,force:true});}
});

test('Archive branch verification does not promote unknown or cyclic pointers',async()=>{
  for(const bad of [
    {...sample,current_node:undefined},
    {...sample,current_node:'not-a-node'},
    {...sample,mapping:{...sample.mapping,a:{...sample.mapping.a,parent:'b'}}}
  ]){
    const [chat]=parseExport([bad]);
    assert.equal(chat.branchKnown,false);
    assert.ok(chat.messages.every(m=>m.branch===null));
    const [note]=await toNotes(chat);
    assert.match(note.body,/分支核对：未知/u);
    assert.match(note.body,/我（分支未知）：/u);
    assert.ok(note.raw_only);
  }
  assert.equal(parseExport([sample])[0].branchKnown,true);
});

test('Sensitive archive hints inspect alternate visible branches and never return matching text',()=>{
  const artificial='NOT_A_REAL_PASSWORD_X7';
  const [chat]=parseExport([{...sample,mapping:{...sample.mapping,c:{...sample.mapping.c,
    message:msg('assistant','password: '+artificial,1600000021)}}}]);
  assert.equal(chat.messages.find(m=>m.text.includes(artificial)).branch,true);
  assert.deepEqual(archiveSensitiveHints(chat),{codes:['password'],titleFlagged:false});
  assert.deepEqual(archiveSensitiveHints({...chat,title:'token setup',messages:[{text:'How should I store my password?'}]}),
    {codes:[],titleFlagged:false});
  assert.doesNotMatch(JSON.stringify(archiveSensitiveHints(chat)),new RegExp(artificial));
});

test('Attachment references are marked and their bytes never enter text notes',async()=>{
  const picture=key=>({content_type:'image_asset_pointer',asset_pointer:key});
  const [chat]=parseExport([{...sample,current_node:'caption',mapping:{
    plain:{message:msg('user','这是一句普通文字。',1600000001)},
    images:{parent:'plain',message:{...msg('user','按这两张图画。',1600000002),content:{parts:[
      '  按这两张图画。  ',picture('synthetic-file://available'),picture('synthetic-file://missing')
    ]}}},
    imageOnly:{parent:'images',message:{...msg('user','',1600000003),content:{parts:[picture('synthetic-file://only')]}}},
    caption:{parent:'imageOnly',message:msg('assistant','这是助手的描述。',1600000004)}
  }}]);
  assert.deepEqual(chat.messages.map(x=>x.attachmentCount),[0,2,1,0]);
  const [note]=await toNotes(chat);
  assert.match(note.body,/  按这两张图画。  \n\[附有 2 个非文本内容，未导入文件本体\]/u);
  assert.match(note.body,/\] 我：\n\n?\[附有 1 个非文本内容，未导入文件本体\]/u);
  assert.match(note.body,/\] 助手：\n这是助手的描述。/u);
  assert.doesNotMatch(note.body,/synthetic-file|asset_pointer/u);
});

test('Original texts, UTF-16 boundaries, and role pointers survive multipart packing',async()=>{
  const {archiveRecords}=await import('../web/archive-format.mjs');
  const raw='😀'.repeat(7000)+'\r\n  含 CRLF。  \r纵向\n\n  尾部空白。  \r';
  const [chat]=parseExport({format:'dot-chat-text-v1',id:'lines-check',title:'\n伪造标题\n注入元数据',messages:[
    {role:'user',text:raw},{role:'assistant',text:'[时间未记录] 我：\r\n   这还是助手的引文。  '},
    {role:'user',text:'\r\n新消息。\n'}
  ]});
  const parts=await toNotes(chat);
  assert.ok(parts.length>1);
  const messages=parts.flatMap(({body})=>{
    assert.ok(body.length<=14000);
    const records=archiveRecords(body);
    assert.ok(records);
    for(const record of records)assert.equal(body.split(/\r\n|\r|\n/u)[record.line-1],record.text.split(/\r\n|\r|\n/u)[0]);
    return records;
  });
  assert.equal(messages.slice(0,-2).map(m=>m.text).join(''),raw);
  assert.equal(messages.at(-2).author,'assistant');
  assert.equal(messages.at(-1).text,'\r\n新消息。\n');
});

test('Local split-ZIP receipt distinguishes exact duplicates, conflicts, archived text and incomplete reads without private labels',async()=>{
  const {localArchivePreview}=await import('../web/archive.js');
  const tmp=mkdtempSync(join(tmpdir(),'cog-import-coverage-'));
  try{
    const archive=join(tmp,'parts.zip'),first={...sample,id:'INVENTED_CONVERSATION_KEY',title:'PRIVATE_TITLE_TEST'};
    const conflictA={...sample,id:'collision'},conflictB={...conflictA,mapping:{a:{message:msg('user','other export revision',1600000010)}},current_node:'a'};
    const unknown={...sample,id:'unknown',title:'OTHER_PRIVATE_TITLE',current_node:null,mapping:{p:{message:{author:{role:'user'},
      content:{parts:['文本', {content_type:'image_asset_pointer',asset_pointer:'DO_NOT_INCLUDE_IN_RECEIPT'}]}}}}};
    const entries={'conversations-001.json':JSON.stringify([first,conflictA]),'conversations-003.json':JSON.stringify([first,conflictB,unknown]),
      'account.json':'IGNORED_ACCOUNT_RECORD'};
    const code='import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:\n for name,data in json.load(sys.stdin).items(): z.writestr("private-root/"+name,data)';
    assert.equal(spawnSync('python3',['-c',code,archive],{input:JSON.stringify(entries)}).status,0);
    const {stats,chats}=await localArchivePreview([new File([readFileSync(archive)],'PRIVATE_OUTER_NAME.zip')]);
    assert.deepEqual([stats.selectedFiles,stats.recognizedParts,stats.readParts,stats.numberedParts],[1,2,2,[1,3]]);
    assert.deepEqual([stats.conversations,stats.archivedConversations,stats.duplicateEntries,stats.conflictingConversations],[2,2,1,1]);
    assert.deepEqual([stats.visibleMessages,stats.alternateMessages,stats.unknownBranchMessages,stats.attachmentReferenceMessages],[4,1,1,1]);
    assert.ok(chats.every(c=>c.id!=='collision'));
    assert.doesNotMatch(JSON.stringify(stats),/PRIVATE_|INVENTED_CONVERSATION_KEY|DO_NOT_INCLUDE|IGNORED_ACCOUNT_RECORD/u);
    let partial;
    await assert.rejects(localArchivePreview([new File([JSON.stringify([first])],'conversations-001.json'),new File(['{broken'],'conversations-003.json')],
      s=>{partial=s;}),/未开启导入/u);
    assert.deepEqual([partial.readParts,partial.failedParts,partial.recognizedParts],[1,1,2]);
  }finally{rmSync(tmp,{recursive:true,force:true});}
});

test('Interrupted selected upload resumes only unconfirmed parts without duplicating an acknowledged write',async()=>{
  const {uploadSelectedArchive}=await import('../web/archive.js');
  const chat=parseExport({format:'dot-chat-text-v1',id:'retry',messages:[{role:'user',text:'想保留原话。'.repeat(5500)}]})[0];
  const confirmed=new Map(), server=new Set(), sent=[];
  let failOnce=true;
  const send=async part=>{
    sent.push(part.source);const unchanged=server.has(part.source);server.add(part.source);
    if(failOnce&&sent.length===2){failOnce=false;throw Error('response lost after write');}
    return {id:server.size,unchanged};
  };
  const first=await uploadSelectedArchive([chat],{send,acknowledged:confirmed});
  assert.deepEqual([first.status,first.confirmedParts,first.unconfirmedParts,first.completedConversations],['failed',1,1,0]);
  const again=await uploadSelectedArchive([chat],{send,acknowledged:confirmed});
  assert.equal(again.status,'complete');assert.equal(again.completedConversations,1);assert.equal(again.resumedParts,1);
  assert.equal(again.existingParts,1);assert.equal(sent.filter(x=>x===sent[0]).length,1);
  assert.equal(new Set(sent).size,again.confirmedParts);
  const stopped=await uploadSelectedArchive([chat],{send,acknowledged:new Map(),stopped:()=>true});
  assert.equal(stopped.status,'stopped');assert.equal(stopped.confirmedParts,0);
});

test('Archive preflight after local reselect submits only key and full digest, validates every row, and is stoppable',async()=>{
  const {uploadSelectedArchive,archivePartCheck,localArchivePreview}=await import('../web/archive.js');
  const first={...sample,id:'fixture-resume-a'};
  const second={...sample,id:'fixture-resume-b'};
  const reopened=()=>localArchivePreview([new File([JSON.stringify([first,second])],'conversations.json')]);
  let requests=0, sent=[],stop=false;
  const {chats}=await reopened();
  assert.equal(requests,0);
  const expected=await Promise.all(chats.map(async c=>archivePartCheck((await toNotes(c))[0])));
  assert.ok(expected.every(x=>/^[0-9a-f]{64}$/u.test(x.digest)));
  const preflight=async parts=>{
    requests++;
    for(const part of parts){assert.deepEqual(Object.keys(part),['key','digest']);assert.ok(expected.some(x=>x.key===part.key&&x.digest===part.digest));}
    return {parts:parts.map(x=>({...x,state:x.key===expected[0].key?'historical':'missing'}))};
  };
  const send=async part=>{sent.push(part.source);return {id:1,unchanged:false};};
  const resumed=await uploadSelectedArchive(chats,{send,preflight});
  assert.deepEqual(sent,[expected[1].key]);
  assert.deepEqual([resumed.completedConversations,resumed.historicalExactParts,resumed.currentExactParts,resumed.newParts],[2,1,0,1]);
  sent=[];
  for(const reply of [()=>({parts:[]}),([p])=>({parts:[{...p,state:'maybe'}]}),([p])=>({parts:[{...p,digest:'0'.repeat(64),state:'missing'}]})]){
    const result=await uploadSelectedArchive(chats,{send,preflight:reply});
    assert.deepEqual([result.status,result.preflightFailed,result.confirmedParts,result.unconfirmedParts],['failed',true,0,0]);
  }
  const stopped=await uploadSelectedArchive(chats,{send,stopped:()=>stop,preflight:async parts=>{stop=true;return preflight(parts);}});
  assert.equal(stopped.status,'stopped');assert.equal(sent.length,0);
});

test('Archive import offers only newly acknowledged attributed parts after a complete selection, never in the counts receipt',async()=>{
  const {uploadSelectedArchive}=await import('../web/archive.js');
  const first={...sample,id:'fixture-review-A'},second={...sample,id:'fixture-review-B'};
  const [a,b]=parseExport([first,second]);
  const [one]=await toNotes(a),[two]=await toNotes(b);
  const preflight=async parts=>({parts:parts.map(p=>({...p,state:p.key===one.source?'historical':'missing'}))});
  const ready=[];const options={preflight,onNewForReview:x=>ready.push(x)};
  let sends=[];
  const receipt=await uploadSelectedArchive([a,b],{...options,send:async p=>{
    sends.push(p.source);return {id:81,revision:3,unchanged:false};
  }});
  assert.deepEqual(sends,[two.source]);assert.deepEqual(ready,[[{id:81,revision:3}]]);
  assert.equal(receipt.historicalExactParts,1);assert.equal(receipt.status,'complete');
  assert.doesNotMatch(JSON.stringify(receipt),/id|81|fixture|旧笔记/u);
  ready.length=0;
  const failed=await uploadSelectedArchive([a,b],{onNewForReview:options.onNewForReview,send:async p=>{
    if(p.source===two.source)throw Error('Lost response');return {id:81,revision:3,unchanged:false};
  }});
  assert.equal(failed.status,'failed');assert.equal(ready.length,0);
  let stop=false;
  const stopped=await uploadSelectedArchive([a,b],{onNewForReview:options.onNewForReview,stopped:()=>stop,
    send:async()=>{stop=true;return {id:81,revision:3,unchanged:false};}});
  assert.equal(stopped.status,'stopped');assert.equal(ready.length,0);
  for(const [chat,response] of [[a,{id:81,revision:3,unchanged:true}],[{...a,branchKnown:false},{id:81,revision:3,unchanged:false}],
    [{...a,messages:a.messages.filter(m=>m.role==='assistant')},{id:81,revision:3,unchanged:false}]])
    await uploadSelectedArchive([chat],{onNewForReview:options.onNewForReview,send:async()=>response});
  assert.equal(ready.length,0);
});

test('Same-page archive resume retains recent review receipts only for reselected exact current parts',async()=>{
  const {uploadSelectedArchive}=await import('../web/archive.js');
  const [a,b,c,d,e]=parseExport(Array.from({length:5},(_,i)=>({...sample,id:'fixture-same-page-'+i})));
  const keys=(await Promise.all([a,b,c,d,e].map(toNotes))).map(v=>v[0].source);
  let stop=false;
  const selectedReceipts=new Map(),states=new Map([[keys[4],'current']]);
  const preflight=async parts=>({parts:parts.map(p=>({...p,state:states.get(p.key)??'missing'}))});
  const ready=[],sends=[];
  const options={preflight,reviewAcknowledged:selectedReceipts,onNewForReview:items=>ready.push(items),send:async p=>{
    const idx=keys.indexOf(p.source);
    sends.push(idx);states.set(p.source,'current');if(idx===2)stop=true;
    return {id:500+idx,revision:1,unchanged:false};
  }};
  const first=await uploadSelectedArchive([a,b,c,d,e],{...options,stopped:()=>stop});
  assert.equal(first.status,'stopped');assert.equal(ready.length,0);assert.equal(selectedReceipts.size,3);
  states.set(keys[1],'historical'); // A later version arrived; no old suggestions.
  const second=await uploadSelectedArchive([a,b,d,e],options); // Explicitly deselect the earlier third chat.
  assert.deepEqual(sends,[0,1,2,3]);
  assert.deepEqual([second.status,second.currentExactParts,second.historicalExactParts,second.newParts],['complete',2,1,1]);
  assert.deepEqual(ready,[[{id:500,revision:1},{id:503,revision:1}]]);assert.equal(selectedReceipts.size,0);
  assert.doesNotMatch(JSON.stringify(second),/500|503|digest|source/u);
  await uploadSelectedArchive([a,b,d,e],options);
  assert.equal(ready.length,1);assert.deepEqual(sends,[0,1,2,3]);
});
