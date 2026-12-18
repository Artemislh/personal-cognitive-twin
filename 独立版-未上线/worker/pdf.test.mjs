import assert from 'node:assert/strict';
import test from 'node:test';
import {getDocument} from 'pdfjs-dist/legacy/build/pdf.mjs';
import {pdfTextOptions,readPdfText} from '../web/pdf-extract.mjs';
import {inspectMaterial} from '../web/materials.mjs';

import {fixturePDF} from './test-fixtures/invented-pdf.mjs';
test('real synthetic PDF text extraction preserves original page numbers and does not touch the blank page',async()=>{
  const file=new File([fixturePDF()],'invented.pdf');
  const result=await inspectMaterial(file,{readPDF:async input=>{
    const options=pdfTextOptions(new Uint8Array(await input.arrayBuffer()));
    assert.equal(options.useWorkerFetch,false);assert.equal(options.useWasm,false);assert.equal(options.isEvalSupported,false);
    assert.equal(options.enableXfa,false);assert.equal(Object.hasOwn(options,'url'),false);
    const task=getDocument(options);
    try{return await readPdfText(await task.promise);}
    finally{await task.destroy();}
  }});
  assert.deepEqual(result.pdf,{total:3,skipped:[2]});
  assert.deepEqual(result.parts.map(p=>p.body),['First invented evidence','Third invented evidence']);
  assert.match(result.parts[0].title,/PDF 第 1 页/u);
  assert.match(result.parts[1].title,/PDF 第 3 页/u);
  assert.match(result.parts[1].source,/p003-001$/u);
});
test('scan-like PDFs stop without OCR and page limit is enforced before extraction',async()=>{
  await assert.rejects(readPdfText({numPages:81,getPage:()=>assert.fail('must not read pages')}),/80 页/u);
  const fake=new File(['fake pdf'],'scan.pdf');
  await assert.rejects(inspectMaterial(fake,{readPDF:async()=>({pages:[],skipped:[1],total:1})}),/未做 OCR/u);
});

test('Personal preview requests only empty pages, interleaves OCR with original text and flags weak readings',async()=>{
  const file=new File([fixturePDF()],'北辰项目-混合.pdf');
  const readPDF=async()=>({total:5,pages:[{page:1,text:'文字页一'},{page:3,text:'文字页三'}],skipped:[2,4,5]});
  const result=await inspectMaterial(file,{keepWithoutText:true,readPDF,readOCR:async(original,pages)=>{
    assert.equal(original,file);
    assert.deepEqual(pages,[2,4,5]);
    return {engine:'test',pages:[{page:2,text:'扫描页二',review:false},{page:4,text:'扫描页四',review:true},
      {page:5,text:'',review:true}]};
  }});
  assert.deepEqual(result.parts.map(p=>p.body),['文字页一','扫描页二','文字页三','扫描页四']);
  assert.deepEqual(result.pdf.skipped,[5]);
  assert.deepEqual(result.recognition.review,[4]);
  assert.match(result.parts[3].title,/本机 OCR · 第 4 页/u);
  assert.match(result.parts[3].source,/-p004-001$/u);
  const off=await inspectMaterial(file,{readPDF,readOCR:()=>assert.fail('hosted preview cannot call local OCR')});
  assert.equal(off.parts.length,2);
  const unavailable=await inspectMaterial(file,{keepWithoutText:true,readPDF,readOCR:async()=>{throw Error('unavailable');}});
  assert.equal(unavailable.recognition.error,'unavailable');
  assert.deepEqual(unavailable.parts,off.parts);
  await assert.rejects(inspectMaterial(file,{keepWithoutText:true,readPDF,
    readOCR:async()=>({pages:[1,4,5].map(page=>({page,review:false,text:'wrong page'}))})}),/不匹配/u);
});

test('Image recognition respects size, credential warnings, empty images and standalone-only routing',async()=>{
  const fake=new File(['fixture'],'照片.JPEG');
  await assert.rejects(inspectMaterial(fake),/暂不支持/u);
  const readOCR=async(_file,pages)=>{
    assert.deepEqual(pages,[1]);
    return {engine:'test',pages:[{page:1,text:'password: NOT_A_REAL_SECRET_99',review:false}]};
  };
  const result=await inspectMaterial(fake,{keepWithoutText:true,readOCR});
  assert.ok(result.hints.codes.includes('password'));
  assert.equal(result.parts[0].ocrPage,1);
  const blank=await inspectMaterial(fake,{keepWithoutText:true,readOCR:async()=>({pages:[{page:1,text:'',review:true}]})});
  assert.ok(blank.rawOnly);
  assert.equal(blank.parts.length,0);
  await assert.rejects(inspectMaterial({name:'大图.png',size:8*1024*1024+1},{keepWithoutText:true,readOCR}),/8 MB/u);
});
