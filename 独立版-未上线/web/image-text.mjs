import {SaxesParser} from 'saxes';
import {docxMedia} from './archive.js';

// Match whole lines and wrapped lines within one page. Never normalize digits,
// signs, decimal points or case away, or put normalized words into a citation.
function key(line){
  return line.normalize('NFKC').replace(/\s+/gu,'').replace(/[。.]$/u,'');
}
export function supplement(native,reading){
  const recognized=reading.text,uncertain=new Set(reading.uncertain);
  let review=false;
  const original=native.split(/\r\n?|\n/u).map(key).filter(Boolean);
  const joined=new Set(original);
  for(let i=0;i<original.length;i++){
    let group=original[i];
    for(let j=i+1;j<Math.min(i+4,original.length)&&group.length<512;j++){
      group+=original[j];
      joined.add(group);
    }
  }
  const lines=recognized.split(/\r\n?|\n/u),keys=lines.map(key),seen=new Set(),output=[];
  for(let i=0;i<lines.length;i++){
    const word=keys[i];
    if(!word)continue;
    let end=i-1,group='';
    for(let j=i;j<Math.min(i+4,lines.length)&&group.length<512;j++){
      group+=keys[j];
      if(joined.has(group))end=j;
    }
    if(end>=i){i=end;continue;}
    if(!seen.has(word))output.push(lines[i]);
    if(uncertain.has(i))review=true;
    seen.add(word);
  }
  return {text:output.join('\n'),review:reading.uncertain?review:reading.review};
}

export async function scanPdf(file,pdf,readOCR){
  const native=new Map(pdf.pages.map(p=>[p.page,p.text]));
  const requested=[...pdf.skipped,...pdf.pages.filter(p=>p.supplement).map(p=>p.page)].sort((a,b)=>a-b);
  if(!requested.length)return null;
  let result;
  try{result=await readOCR(file,requested);}
  catch(error){return {error:error.message||'本机识别未完成。',review:[],pages:[]};}
  if(!Array.isArray(result?.pages)||result.pages.length!==requested.length||
    result.pages.some((p,i)=>p?.page!==requested[i]||typeof p.text!=='string'||typeof p.review!=='boolean'||
      p.text.includes('\0')))throw Error('扫描页与原文件不匹配。');
  const found=[];
  for(const p of result.pages){
    const {text,review}=native.has(p.page)?supplement(native.get(p.page),p):p;
    if(text.trim())found.push({page:p.page,text,review,recognized:true});
  }
  const recovered=new Set(found.map(p=>p.page));
  pdf.pages=[...pdf.pages,...found].sort((a,b)=>a.page-b.page);
  pdf.skipped=pdf.skipped.filter(page=>!recovered.has(page));
  return {engine:result.engine,pages:found.map(p=>p.page),review:found.filter(p=>p.review).map(p=>p.page)};
}

const officeRel=new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships']);
const drawing=new Set(['http://schemas.openxmlformats.org/drawingml/2006/main','http://purl.oclc.org/ooxml/drawingml/main']);
const attr=(tag,local,check)=>Object.values(tag.attributes).find(a=>a.local===local&&check(a.uri))?.value;

// Track the location of displayed images only. Reflowable Word files may have
// no page map. In that case anchor to the figure, never invent a page number.
export function wordLocations(wordNamespaces){
  const refs=[],breaks=[];
  let omit=0,picture=0,page=1;
  const hidden=new Set(['del','moveFrom','object','instrText']);
  function start(tag,offset){
    if(wordNamespaces.has(tag.uri)){
      if(hidden.has(tag.local))omit++;
      if(omit)return;
      if(tag.local==='drawing'||tag.local==='pict')picture++;
      const before=tag.local==='pageBreakBefore'&&offset>0&&
        !['0','false','off'].includes(attr(tag,'val',u=>wordNamespaces.has(u)));
      const manual=tag.local==='br'&&attr(tag,'type',u=>wordNamespaces.has(u))==='page';
      if(tag.local==='lastRenderedPageBreak'||before||manual){
        if(breaks.length&&offset-breaks.at(-1)<=1&&tag.local==='lastRenderedPageBreak')return;
        breaks.push(offset);page++;
      }
    }
    if(omit||!picture)return;
    const field=tag.local==='blip'&&drawing.has(tag.uri)?'embed':
      tag.local==='imagedata'&&tag.uri==='urn:schemas-microsoft-com:vml'?'id':null;
    const id=field&&attr(tag,field,u=>officeRel.has(u));
    if(id)refs.push({page,id,index:refs.length+1});
  }
  function end(tag){
    if(!wordNamespaces.has(tag.uri))return;
    if(!omit&&(tag.local==='drawing'||tag.local==='pict'))picture--;
    if(hidden.has(tag.local))omit--;
  }
  return {start,end,refs,breaks};
}

function relationships(xml,refs){
  if(/<!\s*(?:DOCTYPE|ENTITY)/iu.test(xml))throw Error();
  const parser=new SaxesParser({xmlns:true});
  const paths=new Map(),wanted=new Set(refs.map(r=>r.id));
  parser.on('opentag',tag=>{
    if(tag.local!=='Relationship'||!['http://schemas.openxmlformats.org/package/2006/relationships',
      'http://purl.oclc.org/ooxml/package/relationships'].includes(tag.uri))return;
    const {Id,Target,Type,TargetMode}=tag.attributes;
    if(!wanted.has(Id?.value)||TargetMode&&TargetMode.value!=='Internal'||
       ![...officeRel].some(ns=>Type?.value===ns+'/image'))return;
    const path=Target?.value.replace(/^\/word\//u,'');
    if(!/^media\/[^/\\?#:%\p{Cc}]+\.(?:png|jpe?g)$/iu.test(path??''))return;
    if(paths.has(Id.value))throw Error();
    paths.set(Id.value,'word/'+path);
  });
  parser.write(xml).close();
  return paths;
}

async function referencedImages(file,refs){
  let paths;
  const media=await docxMedia(file,xml=>{
    paths=relationships(xml,refs);
    return new Set(paths.values());
  });
  return {paths,media};
}

export async function wordImage(file,ref){
  const {paths,media}=await referencedImages(file,[ref]);
  return media.get(paths.get(ref.id)).bytes();
}

export async function scanWord(file,text,locations,readOCR,coveredFigures){
  const {refs,breaks}=locations;
  const recognition={word:true,review:[],pages:[]},images=[];
  const failed=()=>{recognition.error='部分 Word 插图未能安全读取或识别。';};
  try{
    if(refs.length>80)throw Error();
    const {paths,media}=await referencedImages(file,refs);
    const cache=new Map(),seen=new Map(),covered=new Set();
    for(const {page,id,index} of refs){
      if(coveredFigures?.has(index)&&paths.has(id))covered.add(page+'|'+paths.get(id));
    }
    let length=0;
    for(const {page,id,index} of refs){
      if(coveredFigures?.has(index)||covered.has(page+'|'+paths.get(id)))continue;
      const path=paths.get(id),entry=media.get(path);
      if(!entry){failed();continue;}
      if(!cache.has(path)){
        if(cache.size>=24)throw Error();
        cache.set(path,null);
        try{
          const bytes=await entry.bytes();
          const image=new File([bytes],'figure.'+path.split('.').at(-1));
          const result=await readOCR(image,[1]),p=result?.pages?.[0];
          if(result.pages.length!==1||p?.page!==1||typeof p.text!=='string'||typeof p.review!=='boolean'||p.text.includes('\0'))throw Error();
          recognition.engine=result.engine;
          cache.set(path,p);
        }catch{recognition.retry=true;failed();continue;}
      }
      const p=cache.get(path);
      if(!p?.text.trim())continue;
      const native=seen.get(page)??text.slice(breaks[page-2]??0,breaks[page-1]??text.length);
      const {text:extra,review}=supplement(native,p);
      if(!extra)continue;
      if((length+=extra.length)>700000)throw Error();
      seen.set(page,native+'\n'+extra);
      images.push({text:extra,figure:index,page:breaks.length&&page<=3000?page:null,review});
      recognition.pages.push(index);
      if(review)recognition.review.push(index);
    }
  }catch{failed();}
  return {recognition,images};
}
