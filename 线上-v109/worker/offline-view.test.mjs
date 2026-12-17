import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {toNotes,parseExport} from '../web/archive.js';
import {openOfflineBackup} from '../web/offline/model.mjs';
import app from '../dist/server/index.js';

class Element{
  constructor(tag){this.tag=tag;this.children=[];this.listeners={};this.textContent='';this.value='';}
  setAttribute(){}
  replaceChildren(...items){this.children=items;}
  append(...items){this.children.push(...items);}
  addEventListener(type,fn){this.listeners[type]=fn;}
  fire(type){return this.listeners[type]?.({preventDefault(){}});}
  find(pred){if(pred(this))return this;for(const child of this.children){const hit=child.find(pred);if(hit)return hit;}return null;}
}
const sha=s=>createHash('sha256').update(s).digest('base64');
test('The private offline download renders a genuine synthetic backup under inert, cutoff network policy',async()=>{
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const DB={prepare(q){return{bind(...a){return{first:async()=>sql.prepare(q).get(...a),
      all:async()=>({results:sql.prepare(q).all(...a)}),run:async()=>({meta:{changes:sql.prepare(q).run(...a).changes}})};}};}};
    async function request(path,p,owner='alice'){
      return app.fetch(new Request('https://offline.test'+path,{method:p?'POST':'GET',
        headers:{...(owner?{'oai-authenticated-user-id':owner}:{}),'content-type':'application/json','x-twin-request':'1'},
        body:p?JSON.stringify(p):undefined}),{DB});
    }
    const raw='我确认：容器方案：脚本启动。；我偏好：示例标签：<img src="https://never.invalid/pixel">。';
    const {id}=await (await request('/api/agent/chat',{id:crypto.randomUUID(),message:raw})).json();
    const {choices}=await (await request('/api/twin/propose',{source:id})).json();
    const c=choices[1];
    const confirmed=await (await request('/api/twin/confirm',{source:id,line:c.line,span:c.span,topic:c.label,expected:0,confirm:true})).json();
    assert.ok(confirmed.saved);
    const exported=await (await request('/api/export')).json(), file=new File([JSON.stringify(exported)],'invented.json');
    const data=await openOfflineBackup(file);
    const hit=data.search('容器方案').items[0];
    assert.equal(hit.id,id);assert.equal(hit.line,2);
    const edge=data.graph('示例标签').edges[0];
    assert.equal(edge.authority,'approved');assert.deepEqual(edge.span,c.span);
    assert.equal(data.source(edge.source,edge.line,edge.span).spanQuote,c.quote);
    const privateRoute='/backup/twin-backup-reader.html';
    assert.equal((await request(privateRoute,null,null)).status,401);
    const response=await request(privateRoute),html=await response.text();
    assert.match(response.headers.get('content-disposition'),/attachment/u);
    assert.match(response.headers.get('content-security-policy'),/connect-src 'none'/u);
    const script=/<script>([\s\S]*?)<\/script>/u.exec(html)[1], css=/<style>([\s\S]*?)<\/style>/u.exec(html)[1];
    assert.ok(html.includes('sha256-'+sha(script)));assert.ok(html.includes('sha256-'+sha(css)));
    assert.match(html,/connect-src 'none'; img-src 'none'; worker-src 'none'/u);
    assert.doesNotMatch(html,/never\.invalid|<script src=|<link rel=/u);
    const nodes=new Map(), get=id=>nodes.get(id)??(nodes.set(id,new Element(id)),nodes.get(id));
    const blocked=()=>{throw Error('Offline reader tried network or browser storage');};
    runInNewContext(script,{document:{getElementById:get,createElement:t=>new Element(t),createElementNS:(_,t)=>new Element(t)},
      fetch:blocked,XMLHttpRequest:blocked,WebSocket:blocked,DecompressionStream,localStorage:new Proxy({},{get:blocked}),TextDecoder,TextEncoder,crypto});
    get('offline-file').files=[file];
    await get('offline-file').fire('change');
    assert.match(get('offline-status').textContent,/校验通过/u);
    get('offline-query').value='示例标签';get('offline-mode').value='graph';get('offline-search').fire('submit');
    assert.ok(get('offline-results').find(x=>x.tag==='svg'));
    const click=get('offline-results').find(x=>x.tag==='button'&&x.textContent==='核对原文');click.fire('click');
    assert.equal(get('offline-source').find(x=>x.tag==='mark').textContent,c.quote);
    assert.equal(get('offline-source').find(x=>x.tag==='img'),null);
    const chats=[invent('ui-archive','合成聊天原文')];
    get('offline-archives').files=[new File([JSON.stringify(chats)],'conversations.json')];
    await get('offline-reconcile').fire('click');
    assert.ok(get('offline-coverage').find(x=>/没有找到对应来源：1 段/u.test(x.textContent)));
    assert.equal(get('offline-coverage').find(x=>/合成聊天原文|ui-archive/u.test(x.textContent)),null);
    get('offline-archives').fire('change');
    assert.equal(get('offline-coverage').children.length,0);
    const tampered=structuredClone(exported);
    tampered.records.find(x=>x.source_key.startsWith('~dialogue-')).title='modified title';
    get('offline-file').files=[new File([JSON.stringify(tampered)],'tampered.json')];
    await get('offline-file').fire('change');
    assert.match(get('offline-status').textContent,/校验码不匹配/u);
    assert.deepEqual(get('offline-source').children,[]);
    assert.equal(get('offline-data').hidden,true);
    get('offline-clear').fire('click');
    assert.match(get('offline-status').textContent,/尚未读取/u);
    const legacy=await openOfflineBackup(new File([JSON.stringify({version:1,records:exported.records})],'older.json'));
    assert.equal(legacy.summary.checksum,'legacy');
  }finally{sql.close();}
});

const invent=(id,text,archived=true)=>({id,title:'合成私有标题_'+id,is_archived:archived,create_time:1600000000,current_node:'a',
  mapping:{a:{message:{author:{role:'user'},content:{parts:[text]},create_time:1600000010}}}});
const packing=async convo=>toNotes(parseExport([convo])[0]);

test('Offline archive-to-snapshot reconciliation distinguishes exact current, historical, partial, conflict, missing and unknown',async()=>{
  const tmp=mkdtempSync(join(tmpdir(),'twin-reconcile-'));
  const sql=new DatabaseSync(':memory:');
  try{
    sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const DB={prepare(q){return{bind(...a){return{first:async()=>sql.prepare(q).get(...a),
      all:async()=>({results:sql.prepare(q).all(...a)}),run:async()=>({meta:{changes:sql.prepare(q).run(...a).changes}})};}};}};
    const req=(path,p)=>app.fetch(new Request('https://offline.test'+path,{method:p?'POST':'GET',
      headers:{'oai-authenticated-user-id':'synthetic','content-type':'application/json','x-twin-request':'1'},
      body:p?JSON.stringify(p):undefined}),{DB});
    async function add(part){assert.equal((await req('/api/import',part)).status,201);}
    const exact=invent('exact','  这条原话精确匹配。 \r\n尾部保留空白。 ');
    const history=invent('history','旧版保持可核对');
    const partial=invent('partial','😀 假设种子。'.repeat(3500),false);
    const missing=invent('missing','只有节选备份不应该算有原件');
    const conflict=invent('conflict','导出版本不同');
    const extra=invent('extra','之前导入超过一卷。'.repeat(2300));
    const branch={...invent('branch','分支不明确'),current_node:'unknown'};
    const noID=invent('','无编号，不能按标题猜');
    const dupA=invent('dups-conflict','不同输入 A'),dupB=invent('dups-conflict','不同输入 B');
    const empty=invent('empty','');
    for(const item of [exact,history,branch,noID])for(const part of await packing(item))await add(part);
    for(const part of await packing(invent('history','新版不替代旧导出')))await add(part);
    const parting=await packing(partial);assert.ok(parting.length>1);
    await add(parting[0]);
    for(const part of await packing(invent('conflict','快照里的另一版')))await add(part);
    const legacy=await packing(extra);assert.ok(legacy.length>1);
    for(const part of legacy)await add(part);
    const short=invent('extra','现在的版本只有一卷');
    for(const part of await packing(short))await add(part);
    assert.equal((await req('/api/archive/copy',{confirm:true,copy:{provider:'ChatGPT',entries:[{role:'user',text:'只有节选备份不应该算有原件',time:'2020-09-13T12:26:50.000Z'}],
      totalMessages:2,archived:true}})).status,201);
    const snapshot=await (await req('/api/export')).json();
    const opened=await openOfflineBackup(new File([JSON.stringify(snapshot)],'private-snapshot.json'));
    const archive=join(tmp,'batch.zip');
    const entries={
      'conversations-001.json':JSON.stringify([exact,history,partial,conflict,dupA,{},empty]),
      'conversations-002.json':JSON.stringify([exact,missing,branch,noID,short,dupB]),
      'conversations-003.json':'{broken',
      'account.json':'IGNORED_PRIVATE_NONCHAT'
    };
    assert.equal(spawnSync('python3',['-c','import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:\n for name,s in json.load(sys.stdin).items(): z.writestr(name,s)',archive],{input:JSON.stringify(entries)}).status,0);
    const result=await opened.compareArchive([new File([readFileSync(archive)],'synthetic.zip'),new File(['no directory'],'bad.zip')]);
    assert.deepEqual(result.totals,{current:1,historical:1,partial:2,missing:1,mismatch:1,unknownBranch:1,noIdentity:1,unreadable:0});
    assert.deepEqual(result.archived,{...result.totals,partial:1});
    assert.equal(result.parts.snapshotExtra,legacy.length-1);
    assert.deepEqual([result.parts.current,result.parts.historical,result.parts.missing,result.parts.mismatch],
      [3,1,parting.length,1]); // partial missing tails plus the one original absent from a copy-only snapshot
    assert.deepEqual(result.input,{files:2,readParts:2,failedFiles:1,failedParts:1,conflicting:1,duplicates:1,unreadable:1,empty:1,attachmentReferences:0});
    assert.doesNotMatch(JSON.stringify(result),/合成私有标题|快照里的另一版|IGNORED_PRIVATE_NONCHAT|dups-conflict|archive-[0-9a-f]|synthetic.zip/u);
  }finally{sql.close();rmSync(tmp,{recursive:true,force:true});}
});
