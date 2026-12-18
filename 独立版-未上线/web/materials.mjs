import {scanPdf,wordLocations,scanWord,wordImage} from './image-text.mjs';
import {parse} from 'parse5';
import {SaxesParser} from 'saxes';
import {archiveSensitiveHints,readDocxBody,zipEntries} from './archive.js';

const BLOCKS=new Set(['article','aside','main','header','footer','section','figure','div','p','h1','h2','h3','h4','h5','h6','li','tr','blockquote','pre','hr','br']);
const OMIT=new Set(['head','script','style','template','iframe','embed','object','audio','video','img','svg','canvas','noscript','input','textarea','select','button','form','link','meta','base']);
const SPACE=/[\t\n\r\f ]+/gu;
const utf8=()=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const ENCODER=new TextEncoder();

export function readSavedHtml(input){
  // parse5 uses a plain JS tree, not live DOM/DOMParser, and cannot fetch subresources.
  const root=parse(input,{scriptingEnabled:false}), pieces=[];
  const stack=[{node:root}];
  while(stack.length){
    const {node,end,pre}=stack.pop(), tag=node.tagName;
    if(end){pieces.push(tag==='td'||tag==='th'?'\t':'\n');continue;}
    if(OMIT.has(tag)||node.attrs?.some(a=>a.name==='hidden'||(a.name==='aria-hidden'&&a.value==='true')))continue;
    if(node.nodeName==='#text'){pieces.push(pre?node.value:node.value.replace(SPACE,' '));continue;}
    const line=BLOCKS.has(tag)||tag==='td'||tag==='th';
    if(line){if(tag!=='td'&&tag!=='th')pieces.push('\n');stack.push({node,end:true});}
    for(let i=(node.childNodes?.length??0)-1;i>=0;i--)stack.push({node:node.childNodes[i],pre:pre||tag==='pre'});
  }
  return pieces.join('').replace(/[ \t]+\n/gu,'\n').replace(/\n[ \t]+/gu,'\n').replace(/\n{3,}/gu,'\n\n').trim();
}

const wordNamespaces=new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main'
]);
const docxOmit=new Set(['del','moveFrom','drawing','pict','object','instrText']);
export function readDocxXml(input,locations){
  if(/<!\s*(?:DOCTYPE|ENTITY)/iu.test(input))throw Error('DOCX 正文包含不支持的 XML 声明。');
  const parser=new SaxesParser({xmlns:true});
  const parts=[];let hidden=0,inBody=0,text=0,root=false,chars=0;
  function add(value){
    chars+=value.length;if(chars>1000000)throw Error('DOCX 提取文字超过单文件上限。');
    parts.push(value);
  }
  parser.on('opentag',tag=>{
    if(inBody)locations?.start(tag,chars);
    if(!wordNamespaces.has(tag.uri))return;
    if(tag.local==='document')root=true;
    if(tag.local==='body')inBody++;
    if(docxOmit.has(tag.local))hidden++;
    if(inBody&&!hidden){
      if(tag.local==='t')text++;
      else if(tag.local==='tab')add('\t');
      else if(tag.local==='br'||tag.local==='cr')add('\n');
    }
  });
  parser.on('text',value=>{if(inBody&&!hidden&&text)add(value);});
  parser.on('closetag',tag=>{
    if(inBody)locations?.end(tag);
    if(!wordNamespaces.has(tag.uri))return;
    if(docxOmit.has(tag.local))hidden--;
    if(inBody&&!hidden){if(tag.local==='p')add('\n');else if(tag.local==='t')text--;}
    if(tag.local==='body')inBody--;
  });
  parser.on('error',()=>{throw Error('DOCX 正文格式无效。');});
  parser.write(input).close();
  if(!root)throw Error('未找到 Word 正文。');
  return parts.join('').trimEnd();
}

export async function previewOriginalImage(file,figure){
  let bytes;
  if(figure){
    const locations=wordLocations(wordNamespaces);
    readDocxXml(await readDocxBody(file),locations);
    bytes=await wordImage(file,locations.refs[figure-1]);
  }else bytes=new Uint8Array(await file.arrayBuffer());
  const png=[137,80,78,71,13,10,26,10].every((v,i)=>v===bytes[i]);
  if(!png&&!(bytes[0]===255&&bytes[1]===216&&bytes[2]===255))throw Error();
  const bitmap=await createImageBitmap(new Blob([bytes],{type:png?'image/png':'image/jpeg'}));
  try{
    const canvas=document.createElement('canvas');
    const scale=Math.min(1,1800/Math.max(bitmap.width,bitmap.height));
    canvas.width=Math.ceil(bitmap.width*scale);
    canvas.height=Math.ceil(bitmap.height*scale);
    canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
    return canvas;
  }finally{bitmap.close();}
}

function splitExact(text,size=14000){
  const out=[];
  for(let i=0;i<text.length;){
    let cut=Math.min(i+size,text.length);
    if(cut<text.length&&/[\uD800-\uDBFF]/u.test(text[cut-1]))cut--;
    if(cut<text.length&&text[cut-1]==='\r'&&text[cut]==='\n')cut--;
    const boundary=Math.max(text.lastIndexOf('\n',cut-1),text.lastIndexOf('\r',cut-1));
    if(boundary>=i+Math.floor(size/2)&&cut<text.length){
      cut=boundary+1;if(text[boundary]==='\r'&&text[cut]==='\n')cut++;
    }
    out.push(text.slice(i,cut));i=cut;
  }
  return out;
}

const formats={txt:'TXT 原文',text:'TXT 原文',md:'Markdown 原文',markdown:'Markdown 原文',log:'日志原文',csv:'CSV 原文',
  json:'JSON 原文',java:'Java 源码',js:'JS 源码',ts:'TS 源码',py:'Python 源码',sql:'SQL 原文',html:'离线网页文字',htm:'离线网页文字',docx:'Word 正文文字',pdf:'PDF 文字层'};
export function materialLimit(file,images=false){
  const ext=String(file.name??'').toLowerCase().split('.').pop();
  if(images&&/^(?:doc|xlsx?|pptx?)$/u.test(ext))return {ext,max:8*1024*1024,office:true};
  if(images&&/^(?:png|jpe?g)$/u.test(ext))return {ext,max:8*1024*1024,image:true};
  if(!Object.hasOwn(formats,ext))throw Error('暂不支持这个文件格式。');
  return {ext,max:ext==='pdf'?8*1024*1024:ext==='docx'?4*1024*1024:1024*1024};
}
const scanSuffix=/\.twin-scan\.json$/iu;
function parseLocalScan(raw){
  let scan;try{scan=JSON.parse(raw);}catch{throw Error('扫描文字包不是有效的 JSON。');}
  const v2=scan?.format==='twin-scan-text-v2';
  if(![1,2].some(n=>scan?.format==='twin-scan-text-v'+n)||scan.method!=='local-tesseract'||typeof scan.sourceName!=='string'||
      !Number.isSafeInteger(scan.pageCount)||scan.pageCount<1||scan.pageCount>80||!Array.isArray(scan.pages)||scan.pages.length<1||scan.pages.length>12)
    throw Error('格式不是受支持的本机扫描文字包。');
  if(v2&&(typeof scan.language!=='string'||!/^[a-z_]{2,16}(?:\+[a-z_]{2,16}){0,2}$/u.test(scan.language)||
    typeof scan.originalSha256!=='string'||!/^[0-9a-f]{64}$/u.test(scan.originalSha256)))throw Error('扫描文字包的语言或原件编号无效。');
  const read=new Set(),pages=[],blank=[];
  let length=0;
  for(const item of scan.pages){
    if(!Number.isSafeInteger(item?.page)||item.page<1||item.page>scan.pageCount||read.has(item.page)||
      typeof item.text!=='string'||item.text.includes('\0')||(length+=item.text.length)>700000)
      throw Error('扫描文字或原始页码无效。');
    read.add(item.page);
    const score=v2?item.confidence:null;
    if(score!=null&&(!Number.isInteger(score.mean)||score.mean<0||score.mean>100||!Number.isInteger(score.words)||
      score.words<1||score.words>100000||!Number.isInteger(score.weak)||score.weak<0||score.weak>score.words))throw Error('OCR 核对提示无效。');
    if(item.text.trim())pages.push({page:item.page,text:item.text,confidence:score??null});else blank.push(item.page);
  }
  if(!pages.length)throw Error('这个识别结果没有可核对文字。');
  return {total:scan.pageCount,pages:pages.sort((a,b)=>a.page-b.page),skipped:blank,
    language:v2?scan.language:null, originalSha256:v2?scan.originalSha256:null, sourceName:scan.sourceName.split(/[\\/]/u).at(-1),requested:[...read].sort((a,b)=>a-b)};
}
// Plain DOCX keeps its existing per-image review workflow. Route packages
// containing advanced drawings through the same local decoder as legacy DOC.
export async function complexWord(file){
  const entries=await zipEntries(file,{document:true,entryMax:4194304,totalMax:8388608,
    accept:n=>n==='word/document.xml'||n==='word/_rels/document.xml.rels'});
  for(const e of entries){
    const xml=await e.text();
    if(e.name.endsWith('.rels')?/\.(svg|wmf|emf)["']|\/(?:chartEx|oleObject|diagramData|chart|package)["']/iu.test(xml):
      /<(?:\w+:)?(?:OLEObject|svgBlip|relIds|chart)\b/u.test(xml))return true;
  }
  return false;
}

export async function inspectMaterial(file,{readPDF,readOCR,readOffice,keepWithoutText=false,coveredFigures}={}){
  const {ext,max,image,office}=materialLimit(file,keepWithoutText&&!!(readOCR||readOffice));
  if(!Number.isFinite(file.size)||file.size<1||file.size>max)throw Error('文件为空或超过单文件 '+max/(1024*1024)+' MB 上限。');
  let text,wordText,images=[],pdf=null,scan=null,recognition=null;
  if(office||ext==='docx'&&keepWithoutText&&readOffice&&await complexWord(file)){
    const result=await readOffice?.(file);
    if(result?.parts?.length){
      const parts=result.parts,text=parts.map(p=>p.body).join('\n');
      const messages=parts.map(p=>({text:[p.sheet,p.visual?.label,p.body,...(p.cells??[]).flatMap(c=>[c.formula,c.calc?.result,...Object.values(c.calc?.names??{})])].filter(Boolean).join('\n')}));
      return {name:file.name,office:true,label:'Office 正文',parts,officeState:result.state,
        visuals:parts.filter(p=>p.visual).length,
        length:text.length,head:text.slice(0,700),hints:archiveSensitiveHints({title:file.name,messages})};
    }
    return {name:file.name,office:true,label:result?.state==='retry'?'仅保存原件 · 本机解析器暂不可用，后台会重试':'Office 附件 · 仅保存原件',hints:archiveSensitiveHints({title:file.name,messages:[]}),
      length:0,head:'',parts:[],rawOnly:true};
  }
  if(ext==='pdf'||image){
    if(!image&&typeof readPDF!=='function')throw Error('没有准备 PDF 文字解析器。');
    pdf=image?{total:1,pages:[],skipped:[1]}:{...await readPDF(file)};
    if(keepWithoutText&&readOCR)recognition=await scanPdf(file,pdf,readOCR);
    text=pdf.pages.map(p=>p.text).join('\n\n');
    if(!text&&!keepWithoutText)throw Error('这份 PDF 没有可提取文字；扫描页未做 OCR。');
  }else if(ext==='docx'){
    const locations=keepWithoutText&&readOCR?wordLocations(wordNamespaces):null;
    wordText=text=readDocxXml(await readDocxBody(file),locations);
    if(locations?.refs.length){
      ({recognition,images}=await scanWord(file,text,locations,readOCR,coveredFigures));
      text=[wordText,...images.map(p=>p.text)].filter(Boolean).join('\n');
    }
  }else{
    let input;try{input=utf8().decode(await file.arrayBuffer());}catch{throw Error('文本不是有效的 UTF-8。');}
    if(input.includes('\0'))throw Error('文件不是可读取的文本。');
    if(scanSuffix.test(String(file.name))){
      scan=parseLocalScan(input);
      text=scan.pages.map(p=>p.text).join('\n\n');
    }else text=ext==='html'||ext==='htm'?readSavedHtml(input):input;
  }
  const rawOnly=!text.trim()&&keepWithoutText&&(image||ext==='pdf'||ext==='docx');
  if(!text.trim()&&!rawOnly)throw Error('没有提取到正文；图片、扫描件和附件不属于正文文字。');
  if(text.length>1000000)throw Error('提取文字超过单文件上限。');
  const name=String(scan?.sourceName??file.name).replace(/[\u0000-\u001F\u007F]/gu,' ').trim().slice(0,80)||'未命名资料';
  const label=scan?'扫描件 OCR（待核对）':image?'图片':images.length?'Word 含识别文字':recognition?.pages.length?'PDF 含识别文字':formats[ext];
  const hints=archiveSensitiveHints({title:name,messages:[{text}]});
  const paged=pdf??scan;
  const identity=paged?JSON.stringify([paged.total,paged.pages]):text;
  const hashFor=async input=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',ENCODER.encode(input))),
    x=>x.toString(16).padStart(2,'0')).join('').slice(0,40);
  const hash=await hashFor(label+'\0'+name+'\0'+identity);
  let parts,ocrPages;
  if(paged){
    const groups=await Promise.all(paged.pages.map(async({page,text:words,confidence,recognized,review})=>{
      const chunks=splitExact(words);
      const pageHash=scan?.originalSha256?await hashFor(JSON.stringify(['scan-v2',scan.originalSha256,page,words])):hash;
      const group=chunks.map((body,i)=>({source:'document-'+pageHash+(recognized?'-ocr':'')+'-p'+String(page).padStart(3,'0')+'-'+String(i+1).padStart(3,'0'),
        ...(recognized?{ocrPage:page,review}:{}),
        title:(scan?'[OCR 待核对 · 第 ':recognized?'[本机 OCR · 第 ':'[PDF 第 ')+page+' 页] '+name+(chunks.length===1?'':' '+(i+1)+'/'+chunks.length),body,raw_only:true}));
      return {page,parts:group,quality:confidence?(confidence.mean<75||confidence.weak/confidence.words>=0.25?'low':'check'):'unknown'};
    }));
    if(scan)ocrPages=groups;
    parts=groups.flatMap(g=>g.parts);
  }else{
    const chunks=splitExact(wordText??text);
    parts=chunks.map((body,i)=>({source:'document-'+hash+'-'+String(i+1).padStart(3,'0'),
      title:'['+label+'] '+name+(chunks.length===1?'':' '+(i+1)+'/'+chunks.length),body,raw_only:true}));
  }
  for(const {figure,page,text:words,review} of images){
    const chunks=splitExact(words);
    const title='[本机 OCR · Word 图 '+figure+(page?' · 第 '+page+' 页':'')+'] '+name;
    chunks.forEach((body,i)=>parts.push({source:'document-'+hash+'-f'+figure+'-'+(i+1),ocrPage:figure,wordPage:page,review,
      title:title+(chunks.length===1?'':' '+(i+1)+'/'+chunks.length),body,raw_only:true}));
  }
  return {name,label,hints,length:text.length,head:text.slice(0,700),parts,...(rawOnly?{rawOnly:true}:{}),
    ...(pdf&&!image?{pdf:{total:pdf.total,skipped:pdf.skipped}}:{}),
    ...(recognition?{recognition}:{}),
    ...(scan?{ocr:{total:scan.total,requested:scan.requested,skipped:scan.skipped,language:scan.language,pages:ocrPages}}:{})};
}

export async function wordBodyPages(file,targets){
  const loc=wordLocations(wordNamespaces);
  const input=await readDocxBody(file);
  const offsets=[];
  const text=readDocxXml(input,{end:loc.end,start(tag,offset){
    loc.start(tag,offset);
    if(['blip','chart','imagedata','svgBlip','relIds','OLEObject','oleObject'].includes(tag.local))offsets.push({offset,page:loc.breaks.length+1,wordIndex:loc.refs.length});
  }});
  targets?.push({path:'word/document.xml',input,text,offsets,breaks:loc.breaks});
  const start=[0,...loc.breaks];
  return start.map((offset,i)=>text.slice(offset,start[i+1]).trim());
}

export {packageType} from './office-art.mjs';
export {officeFigures,findOfficeImage} from './office-figures.mjs';
export {readOfficeXml,officeSegments,wordLayout} from './office-text.mjs';
