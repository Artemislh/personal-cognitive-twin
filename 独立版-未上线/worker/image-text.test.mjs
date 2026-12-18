import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {readPdfText} from '../web/pdf-extract.mjs';
import {inspectMaterial} from '../web/materials.mjs';
import {originalFileProjects,compareRevisionText} from '../dist/server/index.js';
import {createOriginalFileStore} from '../standalone/original-files.mjs';

test('Page numbers, marginal text, blank pages and dense pages with pictures are selected; ordinary prose is skipped',async()=>{
  const prose='A normal paragraph covering a whole line of a full text page in the document. More content with a long text layer.';
  const pages=['1',prose,'',prose,prose,prose];
  const document={numPages:pages.length,getPage:async number=>({
    number,view:[0,0,600,800],cleanup(){},
    streamTextContent:()=>new ReadableStream({start(controller){
      controller.enqueue({items:[{str:pages[number-1],transform:[1,0,0,1,30,number===2?755:400]}]});
      controller.close();
    }})
  })};
  const input=await readPdfText(document,async page=>{
    if(page.number===6)throw Error('Image probe failure');
    return page.number===4;
  });
  const file=new File(['fixture'],'图文.pdf');
  const result=await inspectMaterial(file,{readPDF:async()=>input,keepWithoutText:true,readOCR:async(f,p)=>{
    assert.equal(f,file);
    assert.deepEqual(p,[1,2,3,4,6]);
    return {engine:'fixture',pages:p.map(page=>({page,text:pages[page-1]+(page===3?'':'\n北辰项目'),review:false}))};
  }});
  assert.equal(result.recognition.error,undefined);
  assert.deepEqual(result.pdf.skipped,[3]);
  assert.deepEqual(result.recognition.pages,[1,2,4,6]);
  assert.deepEqual(result.parts.filter(p=>p.ocrPage).map(x=>x.body),Array(4).fill('北辰项目'));
  assert.equal(result.parts.filter(p=>p.body===prose).length,4);
});

test('Only new lines enter review, preserving numeric differences and per-page provenance even when native text wraps',async()=>{
  const file=new File(['fixture'],'混排.pdf');
  const native='协议  V2\n网关最大重试次数为 3 次。\n缓存有效期\n为 30 秒。';
  const readPDF=async()=>({total:3,skipped:[],pages:[1,2,3].map(page=>({page,text:native,supplement:true}))});
  const result=await inspectMaterial(file,{readPDF,keepWithoutText:true,readOCR:async()=>({engine:'test',pages:[
    {page:1,text:'协议Ｖ２\n网关最大重试次数\n为3次。\n缓存有效期为30秒。\n风险：超时\n风险：超时',review:true,uncertain:[0]},
    {page:2,text:'协议 V2\n网关最大重试次数为5次。',review:true,uncertain:[1]},
    {page:3,text:native,review:true}
  ]})});
  assert.deepEqual(result.recognition.review,[2]);
  assert.deepEqual(result.parts.map(p=>p.body),[native,'风险：超时',native,'网关最大重试次数为5次。',native]);
  assert.match(result.parts[3].source,/-p002-001$/u);
  assert.notEqual(result.parts[3].source,result.parts[2].source);
  const failed=await inspectMaterial(file,{readPDF,keepWithoutText:true,readOCR:async()=>{throw Error('unavailable');}});
  assert.equal(failed.parts.length,3);
  assert.ok(failed.recognition.error);
});

function wordFile({page=true,external=false}={}){
  const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const drawing=id=>'<w:drawing><a:blip r:embed="'+id+'"/></w:drawing>';
  const body='<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="'+rel+
    '" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body><w:p><w:r><w:t>纪要</w:t>'+
    (page?'<w:br w:type="page"/><w:lastRenderedPageBreak/>':'<w:br/>')+'<w:t>已有的正文</w:t><w:del>'+drawing('deleted')+'</w:del>'+
    drawing('one')+drawing('one')+'</w:r></w:p></w:body></w:document>';
  const relationships='<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
    '<Relationship Id="one" Type="'+rel+'/image" '+(external?'TargetMode="External" Target="https://example.invalid/image.png"':'Target="media/a.png"')+'/>'+
    '<Relationship Id="deleted" Type="'+rel+'/image" Target="media/b.png"/></Relationships>';
  const bytes=execFileSync('python3',['-c',[
    'import zipfile,sys,io,json','out=io.BytesIO()','xml,rel=json.load(sys.stdin)',
    'with zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as z:',
    ' z.writestr("word/document.xml",xml)',' z.writestr("word/_rels/document.xml.rels",rel)',
    ' z.writestr("word/media/a.png",bytes([137,80,78,71,13,10,26,10]))',' z.writestr("word/media/b.png","hidden")',
    'sys.stdout.buffer.write(out.getvalue())'
  ].join('\n')],{input:JSON.stringify([body,relationships])});
  return new File([bytes],'会议.docx');
}

test('Word scans only referenced internal figures, caches repeated images and distinguishes explicit page breaks from flowing text',async()=>{
  let calls=0;
  const readOCR=async(file,pages)=>{
    calls++;
    assert.deepEqual(pages,[1]);
    assert.equal(file.size,8);
    return {engine:'test',pages:[{page:1,text:'已有的正文\n北辰项目\n负责人：小李',review:false}]};
  };
  for(const page of [true,false]){
    const result=await inspectMaterial(wordFile({page}),{keepWithoutText:true,readOCR});
    assert.deepEqual(result.recognition.pages,[1]);
    assert.equal(result.parts[1].wordPage,page?2:null);
    assert.equal(result.parts[1].body,'北辰项目\n负责人：小李');
    assert.match(result.parts[1].title,/Word 图 1/u);
    assert.equal(result.parts.length,2);
  }
  const remote=await inspectMaterial(wordFile({external:true}),{keepWithoutText:true,readOCR});
  assert.ok(remote.recognition.error);
  assert.equal(remote.parts.length,1);
  assert.equal((await inspectMaterial(wordFile(),{readOCR})).parts.length,1);
  assert.equal(calls,2);
});

test('Same bytes gain missing image text on a nonempty page once; edits preserve native text, original project chain and version pins',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
  const store=createOriginalFileStore(db,originalFileProjects);
  const owner='local';
  for(const [name,location,page] of [['混合.pdf','第 2 页',2],['插图.docx','Word 图 1',null]]){
    const save=(parts,bytes=Buffer.from('first'))=>store.save(owner,{name,bytes,parts,requestId:crypto.randomUUID()});
    const native={page,title:name,body:'RELEASE ORBIT'};
    const addition={page,title:'[本机 OCR · '+location+'] '+name,body:'北辰项目\n负责人：小李',recognized:true};
    const one=save([native]);
    const two=save([native,addition]);
    assert.equal(two.version,2);
    assert.deepEqual(two.projects,['北辰']);
    const edit={...addition,body:'北辰项目\n负责人：小陈',corrected:true};
    const three=save([native,edit]);
    assert.equal(three.version,3);
    assert.equal(save([native,addition]).unchanged,true);
    const four=save([native,{...addition,body:'北辰项目\n负责人：小周'}],Buffer.from('next'));
    assert.equal(four.version,4);
    assert.equal(store.versions(owner,one.id).versions.length,4);
    const rows=receipt=>receipt.sources.map(id=>({...db.prepare('SELECT id,title,body FROM note_versions WHERE id=?').get(id),page}));
    const {changes}=compareRevisionText(rows(two),rows(four));
    assert.equal(changes.length,1);
    assert.equal(changes[0].old.text,'负责人：小李');
    assert.equal(changes[0].old.id,two.sources[1]);
    assert.equal(changes[0].next.page,page);
    assert.equal(Buffer.from(store.download(owner,changes[0].old.id).bytes).toString(),'first');
    assert.equal(Buffer.from(store.download(owner,changes[0].next.id).bytes).toString(),'next');
  }
});
