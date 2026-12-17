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
