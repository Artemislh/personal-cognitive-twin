import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import worker,{originalFileProjects} from '../dist/server/index.js';
import {createOriginalFileStore} from '../standalone/original-files.mjs';
import {fixturePDF} from './test-fixtures/invented-pdf.mjs';

function preview(pages,{name='项目文件.pdf',bytes=fixturePDF(),owner='local',origin='https://fixture.invalid',scope='1'}={}){
  const form=new FormData();
  form.set('file',new File([bytes],name));
  form.set('document',JSON.stringify({pages}));
  return new Request('https://fixture.invalid/api/documents/ocr',{method:'POST',headers:{
    'X-Twin-Request':scope,Origin:origin,'oai-authenticated-user-id':owner
  },body:form});
}

test('OCR previews require a local authenticated request, exact ordered page numbers and supported image bytes',async()=>{
  let calls=0;
  const env={TWIN_PERSONAL_MODE:true,TWIN_ORIGINAL_FILES:{},TWIN_LOCAL_OCR:async(bytes,ext,pages)=>{
    calls++;
    assert.deepEqual(bytes,fixturePDF());
    assert.equal(ext,'pdf');
    assert.deepEqual(pages,[2]);
    return {engine:'test',pages:[{page:2,text:'第二页',review:true}]};
  }};
  for(const [req,code] of [[preview([2],{owner:''}),401],[preview([2],{origin:'https://other.invalid'}),403],
    [preview([2],{scope:'0'}),403],[preview([2,2]),400],[preview([2,1]),400],[preview([0]),400],
    [preview([81]),400],[preview([1],{name:'照片.jpg'}),400],[preview([2],{name:'照片.png'}),400]]){
    assert.equal((await worker.fetch(req,env)).status,code);
  }
  assert.equal(calls,0);
  const result=await worker.fetch(preview([2]),env);
  assert.equal(result.status,200);
  assert.equal((await result.json()).pages[0].text,'第二页');
  assert.equal(calls,1);
  env.TWIN_LOCAL_OCR=async()=>({pages:[{page:1,text:'错页',review:false}]});
  assert.equal((await worker.fetch(preview([2]),env)).status,502);
  env.TWIN_LOCAL_OCR=async()=>{throw Error('never expose process output');};
  const failed=await worker.fetch(preview([2]),env);
  assert.equal(failed.status,503);
  assert.doesNotMatch(await failed.text(),/never expose/u);
});

test('Rescanning the same original fills missing pages without overwriting earlier quotes or creating duplicate versions',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const store=createOriginalFileStore(db,originalFileProjects);
  const bytes=fixturePDF(),owner='local',name='图文纪要.pdf';
  const save=parts=>store.save(owner,{name,bytes,parts,requestId:crypto.randomUUID()});
  const original={page:1,title:'[PDF 第 1 页] '+name,body:'First invented evidence'};
  const found={page:2,title:'[本机 OCR · 第 2 页] '+name,body:'北辰项目\n负责人：小李',recognized:true};
  const old=save([original]);
  const next=save([{...original,body:'不应改写首版文字'},found]);
  assert.equal(next.version,2);
  assert.deepEqual(next.projects,['北辰']);
  assert.equal(store.info(owner,next.sources[1]).page,2);
  assert.equal(store.info(owner,old.id).current,false);
  assert.equal(db.prepare('SELECT body FROM note_versions WHERE id=?').get(next.id).body,original.body);
  assert.deepEqual(store.download(owner,old.id).bytes,bytes);
  assert.deepEqual(store.download(owner,next.sources[1]).bytes,bytes);
  assert.equal(save([original,found]).unchanged,true);
  assert.equal(save([original,{...found,body:'北辰项目\n未经核对的变动'}]).unchanged,true);
  assert.equal(db.prepare('SELECT count(*) n FROM original_file_blobs').get().n,1);
  assert.deepEqual(store.versions(owner,next.id).versions.map(v=>v.version),[2,1]);
  const edit={...found,corrected:true,body:'北辰项目\n负责人：小林'};
  const revised=save([original,edit]);
  assert.equal(revised.version,3);
  assert.equal(save([original,edit]).unchanged,true);
  assert.equal(db.prepare('SELECT body FROM note_versions WHERE id=?').get(next.sources[1]).body,found.body);
  assert.equal(db.prepare('SELECT body FROM note_versions WHERE id=?').get(revised.sources[1]).body,edit.body);
  assert.equal(store.info('someone-else',next.id),null);
});

test('Native Mac OCR reads synthesized phone photos and retains sparse original PDF page numbers',async t=>{
  if(process.platform!=='darwin'||process.env.TWIN_OCR_LANG){t.skip('Apple Vision is not selected');return;}
  const {execFileSync}=await import('node:child_process');
  const {scanLocalPages}=await import('../standalone/auto-ocr.mjs');
  const fixture=String.raw`from PIL import Image, ImageDraw, ImageFont
import sys, io
im = Image.new('RGB', (4032,3024), 'white')
font = ImageFont.truetype('/System/Library/Fonts/STHeiti Medium.ttc',145)
ImageDraw.Draw(im).text((300,600),'北辰项目\n网关最大重试次数为 3 次。\nRELEASE ORBIT', fill='black',font=font,spacing=70)
if sys.argv[1]=='jpg':
 im.save(sys.stdout.buffer,'JPEG')
else:
 blank=Image.new('RGB',(600,800),'white')
 im=im.resize((1344,1008))
 out=io.BytesIO()
 im.save(out,'PDF',save_all=True,append_images=[blank,im])
 sys.stdout.buffer.write(out.getvalue())`;
  for(const ext of ['jpg','pdf']){
    const bytes=execFileSync('python3',['-c',fixture,ext],{maxBuffer:8*1024*1024});
    const pages=ext==='jpg'?[1]:[2,3];
    const result=await scanLocalPages(bytes,ext,pages);
    assert.equal(result.engine,'Apple Vision');
    assert.deepEqual(result.pages.map(p=>p.page),pages);
    if(ext==='pdf')assert.equal(result.pages[0].text.trim(),'');
    const content=result.pages.at(-1).text.replace(/\s+/gu,'');
    assert.match(content,/北辰项目/u);
    assert.match(content,/最大重试次数为3次/u);
    assert.match(content,/RELEASEORBIT/u);
  }
});
