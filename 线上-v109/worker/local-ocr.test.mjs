import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {inspectMaterial} from '../web/materials.mjs';
import app from '../dist/server/index.js';

test('Private OCR helper runs real local Tesseract on invented raster PDF and PNG, preserving absolute page numbers',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'test-twin-ocr-'));
  try{
    const raster=join(dir,'synthetic-scan.png'),pdf=join(dir,'synthetic-panels.pdf'),download=join(dir,'tool.mjs');
    const create=spawnSync('python3',['-c',`from PIL import Image, ImageDraw, ImageFont
import sys
font=ImageFont.load_default(size=67)
def page(text):
 im=Image.new("RGB",(1350,640),"white")
 if text: ImageDraw.Draw(im).text((82,160), text, fill="black",font=font)
 return im
first=page("FIRST TEST PAGE")
first.save(sys.argv[1])
first.save(sys.argv[2], "PDF", save_all=True, append_images=[page(None),page("THIRD TEST PAGE")])
`,raster,pdf],{encoding:'utf8'});
    assert.equal(create.status,0,create.stderr);
    const fetchAsset=owner=>app.fetch(new Request('https://example.invalid/ocr/twin-scan-local.mjs',{
      headers:owner?{'oai-authenticated-user-id':'synthetic'}:{}}),{});
    assert.equal((await fetchAsset(false)).status,401);
    const tool=await fetchAsset(true);
    assert.match(tool.headers.get('content-disposition'),/attachment/u);
    writeFileSync(download,await tool.text());
    const result=join(dir,'generated.twin-scan.json');
    const imgResult=join(dir,'image.twin-scan.json');
    const run=(...args)=>spawnSync(process.execPath,[download,...args],{encoding:'utf8',timeout:100000});
    const done=run(pdf,result,'--pages=2-3');assert.equal(done.status,0,done.stderr);
    assert.match(done.stdout,/未上传/u);
    const raw=JSON.parse(readFileSync(result,'utf8'));
    assert.equal(raw.pageCount,3);assert.deepEqual(raw.pages.map(p=>p.page),[2,3]);
    assert.equal(raw.pages[0].text.trim(),'');assert.match(raw.pages[1].text,/THIRD TEST PAGE/u);
    const found=await inspectMaterial(new File([readFileSync(result)],'generated.twin-scan.json'));
    assert.equal(found.name,'synthetic-panels.pdf');
    assert.deepEqual([found.ocr.total,found.ocr.requested,found.ocr.skipped,found.ocr.language],[3,[2,3],[2],'eng']);
    assert.deepEqual(found.ocr.pages.map(x=>x.page),[3]);
    assert.equal(found.parts.length,1);assert.match(found.parts[0].source,/-p003-001$/u);
    assert.match(found.parts[0].title,/OCR 待核对 · 第 3 页/u);
    assert.equal(found.parts[0].body,raw.pages[1].text);
    assert.equal(found.parts[0].raw_only,true);
    assert.equal(run(pdf,result,'--pages=2-3').status,1);
    const img=run(raster,imgResult);assert.equal(img.status,0,img.stderr);
    assert.match(JSON.parse(readFileSync(imgResult,'utf8')).pages[0].text,/FIRST TEST PAGE/u);
    const invalid=join(dir,'bad.twin-scan.json');
    assert.equal(run(pdf,invalid,'--pages=9-10').status,1);
    assert.equal(existsSync(invalid),false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('Untrusted OCR packs cannot spoof page numbers and use existing private-text selection checks',async()=>{
  const raw={format:'twin-scan-text-v1',method:'local-tesseract',sourceName:'/private/Scan.png',pageCount:3,
    pages:[{page:2,text:'  password: NOT_A_REAL_SECRET_99  \r\n尾行。  '}]};
  const establish=value=>inspectMaterial(new File([JSON.stringify(value)],'anonymized.twin-scan.json'));
  const data=await establish(raw);
  assert.equal(data.name,'Scan.png');assert.ok(data.hints.codes.includes('password'));
  assert.equal(data.parts[0].body,raw.pages[0].text);
  assert.doesNotMatch(data.parts[0].title,/private|NOT_A_REAL_SECRET/u);
  await assert.rejects(establish({...raw,pages:[...raw.pages,...raw.pages]}),/页码无效/u);
  await assert.rejects(establish({...raw,pages:[{page:4,text:'bad'}]}),/页码无效/u);
  await assert.rejects(establish({...raw,method:'cloud'}),/本机扫描文字包/u);
  await assert.rejects(establish({...raw,pages:[{page:2,text:' '}]}),/没有可核对文字/u);
});

test('OCR v2 preserves page identity across batches and reports low confidence without mixing page selections',async()=>{
  const input={format:'twin-scan-text-v2',method:'local-tesseract',language:'chi_sim',
    originalSha256:'a'.repeat(64),sourceName:'模拟扫描.pdf',pageCount:3};
  const p2={page:2,text:'  潜在错字\r\n第二行。  ',confidence:{mean:52,weak:2,words:3}};
  const p3={page:3,text:'合成测试第三页\n',confidence:{mean:96,weak:0,words:4}};
  const load=async pages=>inspectMaterial(new File([JSON.stringify({...input,pages})],'local.twin-scan.json'));
  const a=await load([p2,p3]),b=await load([p3]);
  assert.deepEqual(a.ocr.pages.map(q=>[q.page,q.quality]),[[2,'low'],[3,'check']]);
  const selected=a.ocr.pages.find(q=>q.page===3).parts;
  assert.deepEqual(selected,b.parts);
  assert.deepEqual(selected.map(p=>p.body),[p3.text]);
  assert.deepEqual(a.ocr.pages[0].parts.map(p=>p.body),[p2.text]);
  assert.ok(selected[0].source.endsWith('-p003-001'));
  assert.notEqual(a.ocr.pages[0].parts[0].source,selected[0].source);
  await assert.rejects(load([{...p3,confidence:{mean:900,words:1,weak:0}}]),/提示无效/u);
});

test('Actual simplified Chinese Tesseract run on invented raster pages preserves blank and proper page number',async t=>{
  const langDir=process.env.TWIN_TEST_CHINESE_DATA;
  if(!langDir){t.skip('set TWIN_TEST_CHINESE_DATA to a verified local chi_sim tessdata directory');return;}
  const dir=mkdtempSync(join(tmpdir(),'test-twin-cn-ocr-'));
  try{
    const png=join(dir,'cn.png'),pdf=join(dir,'cn-scan.pdf'),download=join(dir,'tool.mjs');
    const make=spawnSync('python3',['-c',`from PIL import Image, ImageDraw, ImageFont
import sys
font=ImageFont.truetype("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 75, index=2)
def sheet(text):
 im=Image.new("RGB",(1460,840),"white")
 if text: ImageDraw.Draw(im).text((100,140),text,fill="black",font=font,spacing=22)
 return im
p1=sheet("数字分身扫描测试\\n本机识别原始文字")
p3=sheet("知识图谱保留原文\\n第三页需要核对")
p3.save(sys.argv[1])
p1.save(sys.argv[2],"PDF",save_all=True,append_images=[sheet(None),p3])
`,png,pdf],{encoding:'utf8'});
    assert.equal(make.status,0,make.stderr);
    const tool=await app.fetch(new Request('https://example.invalid/ocr/twin-scan-local.mjs',{headers:{'oai-authenticated-user-id':'synthetic'}}),{});
    writeFileSync(download,await tool.text());
    const run=(...args)=>spawnSync(process.execPath,[download,...args,'--lang=chi_sim','--tessdata-dir='+langDir],{encoding:'utf8',timeout:100000});
    assert.equal(run('--check').status,0);
    const out=join(dir,'cn-scan.twin-scan.json'),image=join(dir,'cn-image.twin-scan.json');
    const scan=run(pdf,out,'--pages=2-3');assert.equal(scan.status,0,scan.stderr);
    const single=run(png,image);assert.equal(single.status,0,single.stderr);
    const generated=JSON.parse(readFileSync(out,'utf8'));
    const pic=JSON.parse(readFileSync(image,'utf8'));
    assert.deepEqual(generated.pages.map(p=>p.page),[2,3]);
    assert.equal(generated.pages[0].text.trim(),'');assert.equal(generated.pages[0].confidence,null);
    const compact=generated.pages[1].text.replace(/\s+/gu,'');
    assert.match(compact,/第三页需要核对/u);
    const first=Array.from(compact.slice(0,8)),target=Array.from('知识图谱保留原文');
    assert.ok(first.length===target.length&&first.filter((c,i)=>c===target[i]).length>=7);
    // The exact recognizer output, including any typos, remains visible for review.
    assert.ok(generated.pages[1].confidence.words>0);
    assert.match(pic.pages[0].text.replace(/\s+/gu,''),/第三页需要核对/u);
    const found=await inspectMaterial(new File([readFileSync(out)],'cn-scan.twin-scan.json'));
    assert.deepEqual(found.ocr.skipped,[2]);assert.equal(found.ocr.pages[0].page,3);
    assert.equal(found.ocr.pages[0].parts[0].body,generated.pages[1].text);
    assert.equal(found.ocr.language,'chi_sim');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
