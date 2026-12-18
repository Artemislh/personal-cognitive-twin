import {xml,attr,drawNS,relation} from './office-text.mjs';
import {zipEntries} from './archive.js';

export const cxNS='http://schemas.microsoft.com/office/drawing/2014/chartex';
export const svgNS='http://schemas.microsoft.com/office/drawing/2016/SVG/main';
export const diagramNS=new Set(['http://schemas.openxmlformats.org/drawingml/2006/diagram','http://purl.oclc.org/ooxml/drawingml/diagram']);
const invalid=()=>{throw Error('绘图或嵌入对象无法安全读取');};
const clean=s=>s.replace(/\s+/gu,' ').trim();
export async function packageType(file){
  const roots=await zipEntries(file,{document:true,entryMax:4194304,totalMax:4194304,
    accept:n=>['word/document.xml','xl/workbook.xml','ppt/presentation.xml'].includes(n)});
  if(roots.length!==1)invalid();
  return ({word:'docx',xl:'xlsx',ppt:'pptx'})[roots[0].name.split('/')[0]];
}

// Decode text records, never interpret drawing commands as code. In particular
// glyph indices are font-dependent and must go through the raster path.
function metafileText(bytes,type){
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const u16=i=>v.getUint16(i,true),u32=i=>v.getUint32(i,true);
  const lines=[],fonts=new Map(),wmf=type==='wmf';
  let i=wmf?(u32(0)===0x9ac6cdd7?40:18):0,charset=0,records=0,raster=false;
  const encodings={0:'windows-1252',1:'windows-1252',128:'shift_jis',129:'euc-kr',134:'gbk',136:'big5',204:'windows-1251'};
  function decode(offset,length,wide=false,cs=charset){
    if(!length)return;
    const name=wide?'utf-16le':encodings[cs];
    if(!name){raster=true;return;}
    try{
      const value=clean(new TextDecoder(name,{fatal:true}).decode(bytes.subarray(offset,offset+length)));
      if(value&&!/[\p{Cc}\uFFFD]/u.test(value))lines.push(value);
      else raster=true;
    }catch{raster=true;}
  }
  let free=0;
  while(i<bytes.length){
    const size=wmf?u32(i)*2:u32(i+4),k=wmf?u16(i+4):u32(i);
    if(size<(wmf?6:8)||i+size>bytes.length||++records>120000)invalid();
    if(wmf){
      if([0x2fa,0x2fb,0x2fc,0x6ff,0xf7,0x142,0x1f9].includes(k)){
        while(fonts.has(free))free++;
        fonts.set(free,k===0x2fb&&size>=20?bytes[i+19]:null);
      }else if(k===0x1f0&&size>=8){
        fonts.delete(u16(i+6));free=Math.min(free,u16(i+6));
      }else if(k===0x12d&&size>=8)charset=fonts.get(u16(i+6))??charset;
      else if(k===0x521||k===0xa32){
        const flags=k===0x521?0:u16(i+12),length=u16(i+(k===0x521?6:10));
        const start=k===0x521?8:flags&6?22:14;
        if(start+length>size)invalid();
        if(flags&16)raster=true;else decode(i+start,length);
      }else if([0xf43,0xb41,0x940].includes(k))raster=true;
    }else{
      if(k===82&&size>=36)fonts.set(u32(i+8),bytes[i+35]);
      else if(k===37&&size>=12)charset=fonts.get(u32(i+8))??charset;
      else if(k===40&&size>=12)fonts.delete(u32(i+8));
      else if(k===84||k===83){
        if(size<76)invalid();
        const length=u32(i+44)*(k===84?2:1),start=u32(i+48);
        if(length&&(start<76||start+length>size))invalid();
        if(u32(i+52)&16)raster=true;else decode(i+start,length,k===84);
      }else if([62,63,76,77,80,81,96,97,108,114].includes(k))raster=true;
    }
    if(lines.length>4000)invalid();
    i+=size;
    if(k===(wmf?0:14))break;
  }
  return {type,text:lines.join('\n'),raster:raster||!lines.length};
}


// Record the textual SVG layer but send only passive self-contained artwork
// to the rasterizer. In particular no DTD, external font, script or URL.
export function vectorInfo(bytes,extension){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(['wmf','emf'].includes(extension)&&bytes.length>=88&&view.getUint32(0,true)===1&&view.getUint32(40,true)===0x464d4520)
    return metafileText(bytes,'emf');
  if(['wmf','emf'].includes(extension)&&bytes.length>=18&&(view.getUint32(0,true)===0x9ac6cdd7||
    [1,2].includes(view.getUint16(0,true))&&view.getUint16(2,true)===9))
    return metafileText(bytes,'wmf');
  if(extension!=='svg')invalid();
  const input=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if(/<\?(?!xml\s)|@import|@font-face|url\s*\(/iu.test(input.replace(/url\(\s*['"]?#[\w.:-]+['"]?\s*\)/giu,'')))invalid();
  const stack=[],lines=[];
  let line='',capture=0,raster=false,nodes=0,root=false;
  xml(input,t=>{
    const k=t.local.toLowerCase();
    if(++nodes>100000||stack.length>100||!root&&k!=='svg'||t.uri!=='http://www.w3.org/2000/svg'||
      ['script','foreignobject','iframe','audio','video','animate','set','image','object','embed'].includes(k))invalid();
    root=true;
    for(const a of Object.values(t.attributes)){
      if(/url\s*\(/iu.test(a.value.replace(/url\(\s*['"]?#[\w.:-]+['"]?\s*\)/giu,''))||/^on/iu.test(a.local)||a.local==='base'||/^(?:href|src)$/iu.test(a.local)&&!/^#[\w.:-]+$/u.test(a.value)||
        a.local==='style'&&/[\\@]/u.test(a.value))invalid();
    }
    const hidden=stack.at(-1)||['defs','metadata','symbol','clippath','mask','title','desc','style'].includes(k)||
      /^(?:none|hidden)$/u.test(attr(t,'display')??attr(t,'visibility'))||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(attr(t,'style')??'');
    stack.push(hidden);
    if(hidden)return;
    if(k==='text'){line='';capture++;}
    if(['path','use','polygon','polyline'].includes(k))raster=true;
  },t=>{
    if(stack.pop())return;
    if(t.local==='text'){if(clean(line))lines.push(clean(line));capture--;}
  },s=>{if(capture&&!stack.at(-1))line+=s;});
  return {type:'svg',text:lines.join('\n'),raster:raster||!lines.length};
}

// SmartArt keeps its labels in the data part, even when the slide contains
// only a reference to the diagram. Chart annotations use DrawingML as well.
export function drawingText(input){
  let line='',capture=false,hidden=0;
  const lines=[],stack=[];
  xml(input,t=>{
    const skip=hidden>0||['del','moveFrom','Fallback'].includes(t.local)||
      diagramNS.has(t.uri)&&t.local==='pt'&&attr(t,'type')==='pres';
    stack.push(skip);
    if(skip){hidden++;return;}
    if(!drawNS.has(t.uri))return;
    if(t.local==='p')line='';
    if(t.local==='t')capture=true;
    if(t.local==='br')line+=' ';
  },t=>{
    if(stack.pop()){hidden--;return;}
    if(!drawNS.has(t.uri))return;
    if(t.local==='t')capture=false;
    if(t.local==='p'&&clean(line))lines.push(clean(line));
  },s=>{if(capture&&!hidden)line+=s;});
  return lines.join('\n');
}

export function chartExtras(input){
  const links=[],labels=[];
  let capture=false,text='',dimension=null,point=null,series=null,level=null;
  const data=new Map(),groups=[];
  const labelNS='http://schemas.microsoft.com/office/drawing/2012/chart';
  xml(input,t=>{
    const k=t.local;
    if(['externalData','userShapes'].includes(k)&&relation(t))links.push({type:k,id:relation(t)});
    if(t.uri===labelNS&&k==='v'){text='';capture=true;}
    if(t.uri!==cxNS)return;
    if(k==='data'){series=[];data.set(attr(t,'id'),series);}
    if(k==='strDim'||k==='numDim'){dimension=[];series?.push(dimension);}
    if(k==='lvl'){level=[];dimension?.push(level);}
    if(k==='pt')point=Number(attr(t,'idx'));
    if(k==='dataId')groups.push(attr(t,'val'));
    if(k==='pt'||k==='v'){text='';capture=true;}
  },t=>{
    if(t.uri===labelNS&&t.local==='v'){
      if(clean(text))labels.push(clean(text));
      capture=false;
    }
    if(t.uri!==cxNS)return;
    if(t.local==='pt'||t.local==='v'){
      if(point!==null&&level){
        if(!Number.isInteger(point)||point<0||point>=4000)invalid();
        level[point]=clean(text);
      }else if(clean(text))labels.push(clean(text));
      capture=false;
    }
    if(t.local==='pt')point=null;
    if(t.local==='lvl')level=null;
    if(t.local==='data')series=null;
  },s=>{if(capture)text+=s;});
  let work=0;
  for(const key of new Set(groups.length?groups:data.keys())){
    const dims=data.get(key)?.flat()??[];
    const size=dims.reduce((n,d)=>Math.max(n,d.length),0);
    if((work+=size*dims.length)>60000)invalid();
    for(let i=0;i<size;i++){
      const label=dims.map(d=>d[i]).filter(Boolean).join('：');
      if(label)labels.push(label);
    }
  }
  return {links,labels};
}
