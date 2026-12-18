import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readOfficeXml,wordBodyPages,officeFigures,findOfficeImage} from '../web/materials.mjs';
import {compareRevisionText} from '../dist/server/index.js';

const base='http://schemas.openxmlformats.org/',rel=base+'officeDocument/2006/relationships';
const draw=base+'drawingml/2006/main',chart=base+'drawingml/2006/chart';
const ns=`xmlns:r="${rel}" xmlns:a="${draw}" xmlns:c="${chart}"`;
const links=(...entries)=>`<Relationships xmlns="${base}package/2006/relationships">${entries.map(([id,kind,path,extra=''])=>
  `<Relationship Id="${id}" Type="${rel}/${kind}" Target="${path}" ${extra}/>`).join('')}</Relationships>`;
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
function file(name,entries){
  const data=Object.entries(entries).map(([k,value])=>[k,Buffer.from(value).toString('base64')]);
  const bytes=execFileSync('python3',['-c',[
    'import zipfile,json,sys,io,base64','out=io.BytesIO()',
    'with zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as z:',
    ' for key,data in json.load(sys.stdin): z.writestr(key,base64.b64decode(data))',
    'sys.stdout.buffer.write(out.getvalue())'
  ].join('\n')],{input:JSON.stringify(data)});
  return new File([bytes],name);
}
const image='<a:blip r:embed="i"/>';
const title=t=>`<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`;
const graph=`<c:chartSpace ${ns}><c:chart><c:title>${title('本月交付')}</c:title><c:ser>
  <c:tx><c:v>数量</c:v></c:tx><c:cat><c:strRef><c:f>'进度'!$A$2</c:f></c:strRef></c:cat>
  <c:val><c:numRef><c:f>'进度'!$B$2</c:f></c:numRef></c:val></c:ser></c:chart></c:chartSpace>`;
const anchor=(row,content)=>`<oneCellAnchor><from><col>3</col><row>${row}</row></from>${content}</oneCellAnchor>`;

test('Excel visual text is scoped, anchored and deduplicated without scanning external or unreferenced images',async()=>{
  const sheet=base+'spreadsheetml/2006/main';
  const input=file('计划.xlsx',{
    'xl/workbook.xml':`<workbook xmlns="${sheet}" ${ns}><sheets><sheet name="进度" r:id="s"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':links(['s','worksheet','worksheets/sheet1.xml']),
    'xl/worksheets/sheet1.xml':`<worksheet xmlns="${sheet}" ${ns}><sheetData>
      <row r="1"><c t="inlineStr"><is><t>项目：北辰</t></is></c></row>
      <row r="2"><c t="inlineStr"><is><t>五月</t></is></c><c><v>17</v></c></row>
      <row r="9" hidden="1"/></sheetData><drawing r:id="d"/></worksheet>`,
    'xl/worksheets/_rels/sheet1.xml.rels':links(['d','drawing','../drawings/drawing1.xml']),
    'xl/drawings/drawing1.xml':`<wsDr xmlns="${base}drawingml/2006/spreadsheetDrawing" ${ns}>
      ${anchor(3,image)}${anchor(5,image)}${anchor(6,'<c:chart r:id="c"/>')}
      ${anchor(8,'<sp>'+title('隐藏资料')+'</sp>')}${anchor(10,'<sp>'+title('里程碑')+'</sp>')}
      ${anchor(12,'<a:blip r:embed="external"/>')}</wsDr>`,
    'xl/drawings/_rels/drawing1.xml.rels':links(['i','image','/xl/media/a.png'],['c','chart','../charts/c.xml'],
      ['external','image','../media/no.png','TargetMode="External"']),
    'xl/charts/c.xml':graph,'xl/media/a.png':png,'xl/media/no.png':Buffer.concat([png,Buffer.from('x')])
  });
  const targets=[],native=await readOfficeXml(input,true,targets);
  let calls=0;
  const result=await officeFigures(input,targets,native,async()=>{calls++;return {text:'项目: 北辰\n负责人：小陈\n负责人：小陈',review:false};});
  assert.equal(calls,1);
  assert.equal(result.state,'review');
  assert.deepEqual(result.parts.map(p=>[p.visual.kind,p.visual.sheet,p.visual.anchor,p.body]),[
    ['image','进度','D4','负责人：小陈'],['chart','进度','D7','本月交付\n数量\n数量 · 五月：17'],['shape','进度','D11','里程碑']
  ]);
  assert.deepEqual(Buffer.from(await findOfficeImage(input,result.parts[0].visual.digest)),png);
  assert.equal(await findOfficeImage(input,'bad'),null);
});

test('PPT picture reuse keeps separate slide positions, suppresses hidden content and quarantines uncertain readings',async()=>{
  const ppt=base+'presentationml/2006/main';
  const slide=hidden=>`<sld xmlns="${ppt}" ${ns} show="${hidden?0:1}"><spTree><pic>${image}</pic></spTree></sld>`;
  const files={
    'ppt/presentation.xml':`<presentation xmlns="${ppt}" ${ns}><sldIdLst><sldId r:id="a"/><sldId r:id="b"/><sldId r:id="c"/></sldIdLst></presentation>`,
    'ppt/_rels/presentation.xml.rels':links(...['a','b','c'].map(id=>[id,'slide','slides/'+id+'.xml'])),
    'ppt/media/a.png':png
  };
  for(const id of ['a','b','c']){
    files['ppt/slides/'+id+'.xml']=slide(id==='b');
    files['ppt/slides/_rels/'+id+'.xml.rels']=links(['i','image','../media/a.png']);
  }
  const input=file('汇报.pptx',files),targets=[],native=await readOfficeXml(input,false,targets);
  let calls=0;
  const result=await officeFigures(input,targets,native,async()=>{calls++;return {text:'凭证核对',review:false};});
  assert.equal(calls,1);assert.deepEqual(result.parts.map(p=>p.page),[1,3]);
  assert.deepEqual(await officeFigures(input,targets,native,async()=>({text:'可疑',review:true})),{state:'review',parts:[]});
  assert.deepEqual(await officeFigures(input,targets,native,async()=>{throw Error();}),{state:'retry',parts:[]});
});

test('Word image is mapped to the verified page, never to a guessed page',async()=>{
  const input=file('旧资料.doc',{
    'word/document.xml':`<w:document xmlns:w="${base}wordprocessingml/2006/main" ${ns}><w:body><w:p><w:r>
      <w:t>首页</w:t><w:br w:type="page"/><w:t>末页</w:t><w:drawing>${image}</w:drawing></w:r></w:p></w:body></w:document>`,
    'word/_rels/document.xml.rels':links(['i','image','media/a.png']),'word/media/a.png':png
  });
  const targets=[],word=await wordBodyPages(input,targets);
  const scan=()=>officeFigures(input,targets,[],async()=>({text:'图片文字',review:false}));
  assert.equal((await scan()).parts[0].page,null);
  targets[0].sections=word;
  assert.equal((await scan()).parts[0].page,2);
});

test('Mixed diffs keep worksheet values and separate images and charts, without inventing a deletion during an OCR retry',()=>{
  const cells={id:1,sheet:'交付',cells:[{ref:'B2',value:'3'}]};
  const part=(id,body,kind,index=1)=>({id,body,page:null,visual:{sheet:'交付',kind,index}});
  const a=[cells,part(2,'重试 3 次','image'),part(3,'五月：3','chart'),part(4,'旧图','image',2)];
  const b=[{...cells,id:5,cells:[{ref:'B2',value:'5'}]},part(6,'五月：4','chart'),part(7,'重试 5 次','image')];
  const diff=compareRevisionText(a,b);
  assert.deepEqual(diff.counts,{added:0,removed:1,modified:3});
  assert.deepEqual(diff.changes.map(c=>[c.old.id,c.next?.id]),[[1,5],[2,7],[3,6],[4,undefined]]);
  assert.equal(compareRevisionText(a,b,true).counts.removed,0);
});


test('Passive SVG paths use raster OCR and retain the exact image reference. Active or external content is never rendered',async()=>{
  const {vectorInfo}=await import('../web/office-art.mjs');
  const svg=content=>Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${content}</svg>`);
  for(const content of ['<script/>','<image href="file:///tmp/input"/>','<use href="https://example.invalid/a"/>','<g onload="run()"/>','<style>@import "x"</style>'])
    assert.throws(()=>vectorInfo(svg(content),'svg'));
  const input=file('图示.docx',{
    'word/document.xml':`<w:document xmlns:w="${base}wordprocessingml/2006/main" ${ns}><w:body><w:p><w:r>
      <w:t>项目：北辰</w:t><w:drawing>${image}${image}</w:drawing></w:r></w:p></w:body></w:document>`,
    'word/_rels/document.xml.rels':links(['i','image','media/a.svg']),
    'word/media/a.svg':svg('<defs><text>不可引用</text></defs><text>项目：北辰</text><path d="M0 0L20 20"/>')
  });
  const targets=[],pages=await wordBodyPages(input,targets);
  targets[0].sections=pages;
  let renders=0;
  const render=async()=>{renders++;return png;};
  const result=await officeFigures(input,targets,[{body:pages[0],page:1}],async()=>({text:'负责人：小林',review:false}),{render});
  assert.equal(renders,1);
  assert.equal(result.parts.length,1);
  assert.equal(result.parts[0].body,'负责人：小林');
  assert.equal(result.parts[0].visual.label,'第 1 页 · 矢量图 1');
  assert.deepEqual(await findOfficeImage(input,result.parts[0].visual.digest,render),png);
});

test('EMF text and WMF records are bounded, glyph indices are not characters',async()=>{
  const {vectorInfo}=await import('../web/office-art.mjs');
  const str=Buffer.from('旧版交付','utf16le'),emf=Buffer.alloc(88+76+str.length);
  emf.writeUInt32LE(1);emf.writeUInt32LE(88,4);emf.writeUInt32LE(0x464d4520,40);
  emf.writeUInt32LE(84,88);emf.writeUInt32LE(76+str.length,92);
  emf.writeUInt32LE(str.length/2,132);emf.writeUInt32LE(76,136);str.copy(emf,164);
  assert.equal(vectorInfo(emf,'emf').text,'旧版交付');
  emf.writeUInt32LE(16,140);
  assert.deepEqual(vectorInfo(emf,'emf'),{type:'emf',text:'',raster:true});
  emf.writeUInt32LE(0xffffffff,136);
  assert.throws(()=>vectorInfo(emf,'emf'));
  const wmf=Buffer.alloc(34);
  wmf.writeUInt16LE(1);wmf.writeUInt16LE(9,2);wmf.writeUInt32LE(8,18);
  wmf.writeUInt16LE(0x521,22);wmf.writeUInt16LE(4,24);wmf.write('TEST',26);
  assert.equal(vectorInfo(wmf,'wmf').text,'TEST');
  wmf.writeUInt32LE(0,18);assert.throws(()=>vectorInfo(wmf,'wmf'));
});

test('SmartArt, modern charts, hierarchy and chart labels come only from referenced parts',async()=>{
  const cx='http://schemas.microsoft.com/office/drawing/2014/chartex',dgm=base+'drawingml/2006/diagram';
  const input=file('关系.docx',{
    'word/document.xml':`<w:document xmlns:w="${base}wordprocessingml/2006/main" ${ns} xmlns:d="${dgm}" xmlns:cx="${cx}"><w:body>
      <w:p><w:r><w:drawing><d:relIds r:dm="model"/><cx:chart r:id="new"/><c:chart r:id="normal"/></w:drawing></w:r></w:p></w:body></w:document>`,
    'word/_rels/document.xml.rels':links(['model','diagramData','diagrams/data.xml'],['new','chartEx','charts/new.xml'],['normal','chart','charts/a.xml'])
      .replace(rel+'/chartEx','http://schemas.microsoft.com/office/2014/relationships/chartEx'),
    'word/diagrams/data.xml':`<d:dataModel xmlns:d="${dgm}" ${ns}><d:pt>${title('阶段：验收')}</d:pt></d:dataModel>`,
    'word/charts/new.xml':`<cx:chartSpace xmlns:cx="${cx}"><cx:data id="1"><cx:strDim><cx:lvl><cx:pt idx="0">一月</cx:pt></cx:lvl></cx:strDim>
      <cx:numDim><cx:lvl><cx:pt idx="0">17</cx:pt></cx:lvl></cx:numDim></cx:data><cx:dataId val="1"/></cx:chartSpace>`,
    'word/charts/a.xml':`<c:chartSpace ${ns}><c:ser><c:cat><c:multiLvlStrCache>
      <c:lvl><c:pt idx="0"><c:v>三月</c:v></c:pt><c:pt idx="1"><c:v>四月</c:v></c:pt></c:lvl>
      <c:lvl><c:pt idx="0"><c:v>北区</c:v></c:pt></c:lvl></c:multiLvlStrCache></c:cat>
      <c:val><c:pt idx="1"><c:v>56</c:v></c:pt></c:val></c:ser><c:userShapes r:id="labels"/></c:chartSpace>`,
    'word/charts/_rels/a.xml.rels':links(['labels','chartUserShapes','../drawings/extra.xml']),
    'word/drawings/extra.xml':`<root ${ns}>${title('单位：万元')}</root>`,
    'word/diagrams/extra.xml':`<root ${ns}>${title('无关对象')}</root>`
  });
  const targets=[];await wordBodyPages(input,targets);
  const {state,parts}=await officeFigures(input,targets,[]);
  assert.equal(state,'complete');
  assert.deepEqual(parts.map(p=>p.body),['阶段：验收','一月：17','北区 / 三月\n北区 / 四月：56\n单位：万元']);
});

test('Compound Package root stream is decoded without activation and refuses loops or unsupported objects',async()=>{
  const {embeddedPayload}=await import('../standalone/embedded.mjs');
  const cfb=Buffer.alloc(512*5);
  Buffer.from('d0cf11e0a1b11ae1','hex').copy(cfb);
  cfb.writeUInt16LE(65534,28);cfb.writeUInt16LE(9,30);cfb.writeUInt16LE(6,32);
  cfb.writeUInt32LE(1,44);cfb.writeUInt32LE(1,48);cfb.writeUInt32LE(4096,56);
  cfb.writeUInt32LE(2,60);cfb.writeUInt32LE(1,64);cfb.writeUInt32LE(0,76);
  cfb.fill(255,512,1024);
  for(let i=1;i<4;i++)cfb.writeUInt32LE(0xfffffffe,512+4*i);
  const root=1024,stream=root+128;
  cfb[root+66]=5;cfb.writeUInt32LE(1,root+76);cfb.writeUInt32LE(3,root+116);cfb.writeUInt32LE(64,root+120);
  cfb.write('Package',stream,'utf16le');cfb.writeUInt16LE(16,stream+64);cfb[stream+66]=2;
  cfb.fill(255,stream+68,stream+76);cfb.writeUInt32LE(0,stream+116);cfb.writeUInt32LE(8,stream+120);
  cfb.writeUInt32LE(0xfffffffe,1536);cfb.write('%PDF-1.7',2048);
  assert.equal(embeddedPayload(cfb).type,'pdf');
  cfb.writeUInt32LE(0,1536);
  assert.throws(()=>embeddedPayload(cfb));
  assert.throws(()=>embeddedPayload(Buffer.from('unsupported payload')));
});

test('Nested workbook cells stay individually addressable and missing chart cache uses only referenced cells',async()=>{
  const input=file('交付.docx',{
    'word/document.xml':`<w:document xmlns:w="${base}wordprocessingml/2006/main" ${ns}><w:body><w:p><w:r>
      <w:object><o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" Type="Embed" r:id="o"/></w:object>
      <w:drawing><c:chart r:id="c"/></w:drawing></w:r></w:p></w:body></w:document>`,
    'word/_rels/document.xml.rels':links(['o','oleObject','embeddings/object.bin'],['c','chart','charts/a.xml']),
    'word/charts/a.xml':graph.replace('</c:chartSpace>','<c:externalData r:id="x"/></c:chartSpace>'),
    'word/charts/_rels/a.xml.rels':links(['x','package','../embeddings/stats.xlsx']),
    'word/embeddings/stats.xlsx':'data','word/embeddings/object.bin':'object'
  });
  const targets=[];await wordBodyPages(input,targets);
  async function parse(val){
    return (await officeFigures(input,targets,[],null,{embed:async bytes=>Buffer.from(bytes).toString()==='object'?
      [{sheet:'表格',body:'旧值\n'+val,cells:[{ref:'A2'},{ref:'B2'}]}]:
      [{sheet:'进度',cells:[{ref:'A2',value:'六月'},{ref:'B2',value:'28'},{ref:'C3',value:'未被引用'}]}]})).parts;
  }
  const a=await parse('旧值'),b=await parse('新值');
  assert.equal(a[1].body,'本月交付\n数量\n数量 · 六月：28');
  const diff=compareRevisionText(a,b);
  assert.deepEqual(diff.counts,{added:0,removed:0,modified:1});
  assert.match(diff.changes[0].next.visual.label,/嵌入对象 1 · 内表「表格」 · B2/u);
});


test('A dedicated Excel chart sheet keeps its sheet location and custom data labels',async()=>{
  const sheet=base+'spreadsheetml/2006/main';
  const x=file('趋势.xlsx',{
    'xl/workbook.xml':`<workbook xmlns="${sheet}" ${ns}><sheets><sheet name="结算走势" r:id="s"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':links(['s','chartsheet','chartsheets/sheet1.xml']),
    'xl/chartsheets/sheet1.xml':`<chartsheet xmlns="${sheet}" ${ns}><drawing r:id="d"/></chartsheet>`,
    'xl/chartsheets/_rels/sheet1.xml.rels':links(['d','drawing','../drawings/a.xml']),
    'xl/drawings/a.xml':`<wsDr xmlns="${base}drawingml/2006/spreadsheetDrawing" ${ns}><absoluteAnchor><c:chart r:id="chart"/></absoluteAnchor></wsDr>`,
    'xl/drawings/_rels/a.xml.rels':links(['chart','chart','../charts/a.xml']),
    'xl/charts/a.xml':`<c:chartSpace ${ns} xmlns:c15="http://schemas.microsoft.com/office/drawing/2012/chart"><c15:dlblRangeCache>
      <c15:v>异常值待复核</c15:v></c15:dlblRangeCache></c:chartSpace>`
  });
  const targets=[],native=await readOfficeXml(x,true,targets);
  const result=await officeFigures(x,targets,native);
  assert.equal(result.parts[0].visual.label,'结算走势 · 图表 1');
  assert.equal(result.parts[0].body,'异常值待复核');
});

test('Incremental chart upgrade appends only new lines to the original revision and rejects stale replays',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {readFileSync}=await import('node:fs');
  const {createOriginalFileStore}=await import('../standalone/original-files.mjs');
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
    const store=createOriginalFileStore(db),owner='local-owner';
    const name='日报.pptx',bytes=Buffer.from('sample'),old={title:name,page:3,body:'阶段：验收',
      visual:{kind:'chart',index:1,label:'第 3 页 · 图表 1'}};
    const entry=store.save(owner,{name,bytes,requestId:crypto.randomUUID(),parts:[old]});
    store.markChecked(owner,entry.id);
    db.exec("UPDATE original_file_checks SET generation='office-images-1-vision'");
    const job=store.nextCheck(owner);
    const parts=[{...old,body:'阶段: 验收\n预算：100'}];
    const result=store.finishCheck(owner,job,{state:'complete',parts});
    assert.equal(result.id,entry.id);
    assert.deepEqual(db.prepare('SELECT body FROM note_versions ORDER BY id').all().map(r=>r.body),['阶段：验收','预算：100']);
    assert.equal(store.finishCheck(owner,job,{state:'complete',parts}),null);
    assert.equal(store.save(owner,{name,bytes,requestId:crypto.randomUUID(),parts}).unchanged,true);
    assert.equal(store.versions(owner,entry.id).versions.length,1);
    assert.equal(store.info(owner,result.sources[1]).page,3);
    assert.equal(store.nextCheck(owner),null);
  }finally{db.close();}
});
