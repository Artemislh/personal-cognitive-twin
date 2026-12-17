import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import worker from '../dist/server/index.js';
import {localArchivePreview,uploadSelectedArchive,archiveSensitiveHints,previewArchiveCopy,selectedArchiveCopy} from '../web/archive.js';

class Element {
  constructor(tag){this.tag=tag;this.children=[];this.listeners={};this.value='';this.checked=false;this.classList={toggle(){}};}
  append(...nodes){for(const n of nodes){if(n.tag==='#fragment')this.append(...n.children);else this.children.push(n);}}
  prepend(...nodes){this.children.unshift(...nodes);}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  setAttribute(){}
  contains(n){return this===n||this.children.some(c=>c.contains(n));}
  addEventListener(evt,fn){this.listeners[evt]=fn;}
  async fire(evt){return this.listeners[evt]?.({target:this});}
  querySelectorAll(sel){
    const match=n=>n.tag==='input'&&(sel==='input'||n.checked&&sel==='input:checked');
    return this.children.flatMap(n=>[...(match(n)?[n]:[]),...n.querySelectorAll(sel)]);
  }
}
test('ZIP preview requests nothing; unchecked conversation never leaves UI or reaches storage',async ()=>{
  const tmp=mkdtempSync(join(tmpdir(),'cog-selection-'));
  const sql=new DatabaseSync(':memory:');
  try{
    const path=join(tmp,'export.zip'), marker='TEST_ONLY_NOT_A_REAL_SECRET_73A', raw='  我会记得这一句。😀  \n尾行  ';
    const chat=(id,title,body,is_archived)=>({id,title,is_archived,current_node:'a',mapping:{a:{message:{author:{role:'user'},create_time:1600000010,content:{parts:[body]}}}}});
    const create='import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z: z.writestr("conversations.json",sys.stdin.read())';
    const withImage=chat('a','普通对话',raw,false);
    withImage.mapping.a.message.content.parts.push({content_type:'image_asset_pointer',asset_pointer:'synthetic-file://never-upload'});
    const flagged=chat('b','password: '+marker,'连接设置\npassword: '+marker,true);
    flagged.current_node='b';
    flagged.mapping.b={parent:'a',message:{author:{role:'assistant'},create_time:1600000012,content:{parts:['仅此条可以保留。']}}};
    assert.equal(spawnSync('python3',['-c',create,path],{input:JSON.stringify([withImage,flagged])}).status,0);
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const DB={prepare(q){return {bind(...args){return {first:async()=>sql.prepare(q).get(...args),all:async()=>({results:sql.prepare(q).all(...args)})};}};}};
    const requests=[], elements=new Map();
    const $=id=>{if(!elements.has(id))elements.set(id,new Element('div'));return elements.get(id);};
    const document={getElementById:$,createElement:t=>new Element(t),createElementNS:(_,t)=>new Element(t),createDocumentFragment:()=>new Element('#fragment')};
    async function request(route,init){
      assert.match(route,/^\/api\/(graph|import|archive\/(copy|preflight)|search\?|export|agent\/(state|chat)|twin\/propose)/u);
      assert.ok(!init?.body?.includes(marker),'excluded text must not be in request payloads');
      if(route==='/api/archive/preflight'){
        const data=JSON.parse(init.body);assert.deepEqual(Object.keys(data),['parts']);assert.equal(data.parts.length,1);
        const [p]=data.parts;assert.deepEqual(Object.keys(p),['key','digest']);
        assert.match(p.key,/^archive-[0-9a-f]{40}-1$/u);assert.match(p.digest,/^[0-9a-f]{64}$/u);
        assert.ok(!init.body.includes(raw));assert.ok(!init.body.includes('普通对话'));
      }
      requests.push({route,method:init?.method??'GET'});
      return worker.fetch(new Request('https://preview.test'+route,{...init,headers:{...init?.headers,'oai-authenticated-user-id':'synthetic'}}),{DB});
    }
    const noLogging=new Proxy({},{get(){throw Error('No console logging expected during archive import');}});
    vm.runInNewContext(readFileSync('web/ui.js','utf8').replace(/^import[^\n]*\n/u,''),{document,fetch:request,console:noLogging,localArchivePreview,uploadSelectedArchive,archiveSensitiveHints,previewArchiveCopy,selectedArchiveCopy,window:{confirm:()=>true,addEventListener(){}},crypto:webcrypto});
    await new Promise(resolve=>setImmediate(resolve));
    requests.length=0;
    $('import-files').files=[new File([readFileSync(path)],'export.zip')];
    await $('import-files').fire('change');
    await $('inspect-archive').fire('click');
    assert.deepEqual(requests,[]);assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM note_versions').get().n,0);
    assert.equal($('start-archive').disabled,true);
    assert.match($('import-status').textContent,/1 段标注已归档/u);
    assert.equal($('archive-selection').hidden,false);
    const boxes=$('archive-list').querySelectorAll('input');
    assert.equal(boxes.length,2);
    assert.match($('archive-list').children[0].children[0].children[1].children[1].textContent,/1 条有非文本引用/u);
    assert.match($('archive-list').children[1].children[0].children[1].children[1].textContent,/附件覆盖未知/u);
    assert.equal(boxes[1].disabled,true);
    assert.equal($('archive-sensitive-choice').hidden,false);
    assert.match($('archive-count').textContent,/1 段疑似/u);
    assert.match($('archive-list').children[1].children[0].children[1].children[0].textContent,/标题疑似/u);
    assert.doesNotMatch($('archive-list').children[1].children[0].children[1].children[0].textContent,new RegExp(marker));
    boxes[1].checked=true;await $('archive-list').fire('change');
    assert.equal($('start-archive').disabled,true); // An accidentally checked locked box still cannot upload.
    $('archive-allow-sensitive').checked=true;await $('archive-allow-sensitive').fire('change');
    assert.equal(boxes[1].disabled,false);
    await $('archive-all').fire('click');assert.equal($('archive-list').querySelectorAll('input:checked').length,1);
    assert.equal(boxes[1].checked,false);assert.equal($('start-archive').disabled,false);
    $('archive-allow-sensitive').checked=false;await $('archive-allow-sensitive').fire('change');
    assert.equal(boxes[1].disabled,true);assert.deepEqual(requests,[]);
    await $('start-archive').fire('click');
    assert.deepEqual(requests,[{route:'/api/archive/preflight',method:'POST'},{route:'/api/import',method:'POST'},{route:'/api/graph',method:'GET'}]);
    assert.match($('import-status').textContent,/新保存 1 个分块/u);
    const [record]=sql.prepare('SELECT body,facts FROM note_versions').all();
    assert.ok(record.body.includes(raw));assert.ok(!record.body.includes(marker));
    assert.match(record.body,/附有 1 个非文本内容/u);assert.doesNotMatch(record.body,/synthetic-file/u);
    assert.equal(record.facts,'[]');
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM note_versions').get().n,1);
    assert.deepEqual((await (await request('/api/search?q='+marker)).json()).matches,[]);
    assert.deepEqual((await (await request('/api/graph')).json()).facts,[]);
    requests.length=0;
    await $('start-archive').fire('click');
    assert.match($('import-status').textContent,/当前 1、历史 0/u);
    assert.deepEqual(requests,[{route:'/api/archive/preflight',method:'POST'},{route:'/api/graph',method:'GET'}]);
    await $('archive-none').fire('click');assert.equal($('start-archive').disabled,true);
    requests.length=0;
    const selectCopy=$('archive-list').children[1].children[1];
    await selectCopy.fire('click');
    const copy=$('archive-copy-preview').children[0], pick=copy.querySelectorAll('input')[0];
    assert.deepEqual(requests,[]);
    assert.equal(copy.querySelectorAll('input').length,1);
    assert.equal(copy.children.at(-1).disabled,true);
    pick.checked=true;await pick.fire('change');await copy.children.at(-1).fire('click');
    assert.deepEqual(requests,[{route:'/api/archive/copy',method:'POST'},{route:'/api/graph',method:'GET'}]);
    const storedCopy=sql.prepare("SELECT body FROM note_versions WHERE source_key LIKE 'archive-copy-%'").get().body;
    assert.match(storedCopy,/仅此条可以保留/u);assert.doesNotMatch(storedCopy,new RegExp(marker));
    $('agent-message').value='我已决定：测试计划：每周复习两次。';
    await $('agent-form').listeners.submit({preventDefault(){}});
    assert.match($('agent-status').textContent,/发现 1 条候选/u);
    assert.match($('agent-model').textContent,/证据模式/u);
    assert.equal($('agent-options').hidden,true);
    const [question,answer]=$('agent-turns').children[0].children;
    assert.equal(question.children[0].textContent,'你');
    assert.equal(question.children[1].textContent,'我已决定：测试计划：每周复习两次。');
    assert.equal(answer.children[0].textContent,'分身');
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE source_key LIKE '~memory-%'").get().n,0);
  }finally{sql.close();rmSync(tmp,{recursive:true,force:true});}
});

test('A damaged split export stays explicitly partial on import, interruption, and a fresh session using the same ZIP',async()=>{
  const {restoreLocal}=await import('../scripts/restore-local.mjs');
  const root=mkdtempSync(join(tmpdir(),'cog-partial-archive-')), original=new DatabaseSync(':memory:');
  let restored;
  try{
    const chat=(id,title,body,archived)=>({id,title,is_archived:archived,current_node:'a',mapping:{
      root:{parent:null},a:{parent:'root',message:{author:{role:'user'},create_time:1700000001,content:{parts:[body]}}}
    }});
    const prior=chat('prior','已归档的模拟聊天','当前版的原话。',true);
    prior.mapping.other={parent:'root',message:{author:{role:'user'},create_time:1700000000,content:{parts:['编辑前的分支。']}}};
    const next=chat('next','另一个可读对话','新增选中正文。',false);
    const never=chat('never','UNSELECTED_TITLE','UNSELECTED_BODY',false);
    const zip=join(root,'synthetic.zip');
    const files=[
      ['folder/conversations-001.json',JSON.stringify([prior])],
      ['SECRET_FOLDER/conversations-002.json','{ broken PRIVATE_UNREADABLE_FRAGMENT'],
      ['folder/conversations-003.json',JSON.stringify([prior,next])],
      ['conversations-004.json',JSON.stringify([never])],
    ];
    const zipScript='import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:\n for name,body in json.load(sys.stdin): z.writestr(name,body)';
    assert.equal(spawnSync('python3',['-c',zipScript,zip],{input:JSON.stringify(files)}).status,0);
    const file=()=>new File([readFileSync(zip)],'PRIVATE_ZIP_NAME.zip');
    await assert.rejects(localArchivePreview([file()]),/未开启导入/u);
    original.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const db=sql=>({prepare(q){return {bind(...args){return {first:async()=>sql.prepare(q).get(...args),
      all:async()=>({results:sql.prepare(q).all(...args)}),run:async()=>({meta:sql.prepare(q).run(...args)})};}};}});
    const env=DB=>({DB}), owner='local-owner';
    const call=(storage,route,init={})=>worker.fetch(new Request('https://partial.invalid'+route,{
      ...init,headers:{...init.headers,'oai-authenticated-user-id':owner}}),env(db(storage)));
    const note=await call(original,'/api/import',{method:'POST',headers:{'x-twin-request':'1','content-type':'application/json'},
      body:JSON.stringify({source:'restored-test-note',title:'本机恢复资料',raw_only:true,body:'已存在的虚构恢复材料。'})});
    assert.equal(note.status,201);
    const snapshot=await (await call(original,'/api/export')).json(), dbfile=join(root,'restored.sqlite');
    const unchanged=original.prepare('SELECT * FROM note_versions ORDER BY id').all();
    restoreLocal(snapshot,dbfile);restored=new DatabaseSync(dbfile);
    const forbidden=/SECRET_FOLDER|PRIVATE_UNREADABLE_FRAGMENT|PRIVATE_ZIP_NAME|UNSELECTED_TITLE|UNSELECTED_BODY/u;
    async function page(interrupt=false){
      const elements=new Map(), requests=[];
      const $=id=>{if(!elements.has(id))elements.set(id,new Element('div'));return elements.get(id);};
      const document={getElementById:$,createElement:t=>new Element(t),createElementNS:(_,t)=>new Element(t),createDocumentFragment:()=>new Element('#fragment')};
      const fetch=async(route,init)=>{
        const body=init?.body??'';
        assert.doesNotMatch(body,forbidden);
        if(route==='/api/archive/preflight')for(const part of JSON.parse(body).parts)assert.deepEqual(Object.keys(part),['key','digest']);
        requests.push(route);
        const response=await call(restored,route,init);
        if(interrupt&&route==='/api/import')await $('stop-archive').fire('click');
        return response;
      };
      vm.runInNewContext(readFileSync('web/ui.js','utf8').replace(/^import[^\n]*\n/u,''),{document,fetch,
        console,localArchivePreview,uploadSelectedArchive,archiveSensitiveHints,previewArchiveCopy,selectedArchiveCopy,
        window:{confirm:()=>true,addEventListener(){}},crypto:webcrypto});
      await new Promise(resolve=>setImmediate(resolve));requests.length=0;
      $('import-files').files=[file()];await $('import-files').fire('change');await $('inspect-archive').fire('click');
      assert.deepEqual(requests,[]);
      assert.equal($('archive-partial-choice').hidden,false);assert.equal($('archive-partial-ack').checked,false);
      assert.equal($('archive-selection').disabled,true);assert.equal($('start-archive').disabled,true);
      assert.equal($('archive-list').querySelectorAll('input').length,3);
      const receipt=()=>$('archive-receipt').children.map(x=>x.textContent).join('\n');
      const status=()=>$('import-status').textContent;
      assert.match(receipt(),/有已知缺口/u);assert.match(receipt(),/3 个 · 1 个聊天 JSON 未读通/u);
      assert.match(receipt(),/重复条目 1/u);assert.match(receipt(),/其他分支 1/u);
      assert.doesNotMatch(receipt(),forbidden);
      await $('start-archive').fire('click');
      assert.deepEqual(requests,[]);
      $('archive-partial-ack').checked=true;await $('archive-partial-ack').fire('change');
      assert.equal($('archive-selection').disabled,false);
      const [a,b]=$('archive-list').querySelectorAll('input');a.checked=b.checked=true;
      await $('archive-list').fire('change');await $('start-archive').fire('click');
      assert.match(receipt(),/有已知缺口/u);assert.doesNotMatch(receipt(),forbidden);
      return {$,requests,status,receipt};
    }
    const interrupted=await page(true);
    assert.match(interrupted.status(),/已停止/u);assert.match(interrupted.receipt(),/对话 1 \/ 2/u);
    assert.deepEqual(interrupted.requests,['/api/archive/preflight','/api/import','/api/graph']);
    assert.equal(restored.prepare("SELECT COUNT(*) n FROM note_versions WHERE source_key LIKE 'archive-%'").get().n,1);
    const resumed=await page();
    assert.match(resumed.status(),/所选可读对话已处理；本次导出仍有已知缺口/u);
    assert.match(resumed.status(),/当前 1、历史 0/u);assert.match(resumed.receipt(),/对话 2 \/ 2/u);
    assert.deepEqual(resumed.requests,['/api/archive/preflight','/api/archive/preflight','/api/import','/api/graph']);
    await resumed.$('workflow-coverage').fire('click');
    const coverage=resumed.$('workflow-coverage-result').children.map(r=>r.textContent).join('\n');
    assert.match(coverage,/不是 ChatGPT 或 Dot 账号的完整清单/u);
    assert.match(coverage,/聊天档案分块 2 个.*标注归档 1/u);assert.doesNotMatch(coverage,forbidden);
    const rows=restored.prepare('SELECT body FROM note_versions ORDER BY id').all();
    assert.equal(rows.length,3);assert.match(rows[1].body,/编辑前的分支/u);assert.doesNotMatch(JSON.stringify(rows),forbidden);
    assert.deepEqual(original.prepare('SELECT * FROM note_versions ORDER BY id').all(),unchanged);
  }finally{restored?.close();original.close();rmSync(root,{recursive:true,force:true});}
});
