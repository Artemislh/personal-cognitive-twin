import {analyzeWorkbook,shiftShared,prepareArrayCells,linkFingerprint} from './sheet-formulas.mjs';
import {SaxesParser} from 'saxes';
import {zipEntries} from './archive.js';

const sheetNS=new Set(['http://schemas.openxmlformats.org/spreadsheetml/2006/main','http://purl.oclc.org/ooxml/spreadsheetml/main']);
const slideNS=new Set(['http://schemas.openxmlformats.org/presentationml/2006/main','http://purl.oclc.org/ooxml/presentationml/main']);
const drawNS=new Set(['http://schemas.openxmlformats.org/drawingml/2006/main','http://purl.oclc.org/ooxml/drawingml/main']);
const relNS=new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships','http://purl.oclc.org/ooxml/officeDocument/relationships']);
const attr=(t,k)=>t.attributes[k]?.value;
const relation=t=>Object.values(t.attributes).find(a=>a.local==='id'&&relNS.has(a.uri))?.value;
const clean=s=>s.replace(/[\r\n\t]+/gu,' ').trim();
const limit=()=>{throw Error('Office 内容超出单份处理范围或格式不完整。');};

function xml(input,open,close=()=>{},text=()=>{}){
  if(!input||/<!\s*(?:DOCTYPE|ENTITY)/iu.test(input))limit();
  const parser=new SaxesParser({xmlns:true});
  parser.on('opentag',open);
  parser.on('closetag',close);
  parser.on('text',text);
  parser.on('cdata',text);
  parser.write(input).close();
}

// External link relationships are inert metadata. Retain a basename and
// a fingerprint of cached cells, never a URL, directory or remote fetch.
async function externalBook(read,path){
  if(!/^externalLinks\/[\w.-]+\.xml$/u.test(path??''))return null;
  const [part,rels]=await Promise.all([read(path),read(path.replace('/','/_rels/')+'.rels')]);
  const names=[],sample=[];
  let id,tab,ref,value='',capture=false;
  xml(part,t=>{
    if(!sheetNS.has(t.uri))return;
    if(t.local==='externalBook')id=relation(t);
    if(t.local==='sheetName')names.push(attr(t,'val'));
    if(t.local==='sheetData')tab=names[Number(attr(t,'sheetId'))];
    if(t.local==='cell')ref=attr(t,'r');
    if(t.local==='v'){value='';capture=true;}
  },t=>{
    if(t.local==='v'){
      capture=false;
      if(sample.length<32&&tab&&tab.length<=31&&/^[A-Z]{1,3}\d{1,7}$/u.test(ref)&&value.trim()&&value.length<=256)
        sample.push([tab,ref,clean(value)]);
    }
  },s=>{if(capture&&value.length<=256)value+=s;});
  let name;
  xml(rels,t=>{
    if(!id||t.local!=='Relationship'||attr(t,'Id')!==id||attr(t,'TargetMode')!=='External'||
      ![...relNS].some(ns=>attr(t,'Type')===ns+'/externalLinkPath'))return;
    const target=attr(t,'Target');
    if(!target||name)limit();
    const file=decodeURIComponent(target.split(/[?#]/u)[0]).split(/[\\/]/u).at(-1).normalize('NFC');
    if(/^[^\\/:?#\[\]\p{Cc}\p{Cf}]{1,110}\.xlsx?$/iu.test(file))name=file;
  });
  if(!name)return null;
  if(!sample.length)return {name};
  return {name,sample:sample.map(([s,r])=>[s,r]),fingerprint:await linkFingerprint(sample.map(r=>r[2]))};
}


// Traverse the presentation/workbook relationship list, not ZIP entry order.
// Never resolve absolute paths, external relationships, embedded programs or URLs.
async function packageParts(file,excel){
  const root=excel?'xl':'ppt',book=excel?'workbook':'presentation',type=excel?'worksheet':'slide';
  const wanted=excel?/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|externalLinks\/(?:_rels\/[\w.-]+\.xml\.rels|[\w.-]+\.xml)|(?:worksheets|chartsheets)\/[^/]+\.xml)$/u:
    /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/[^/]+\.xml)$/u;
  const entries=await zipEntries(file,{document:true,accept:n=>wanted.test(n),entryMax:16*1024*1024,totalMax:36*1024*1024});
  const files=new Map(entries.map(e=>[e.name,e]));
  if(files.size!==entries.length||files.size>504)limit();
  const read=async key=>files.get(root+'/'+key)?.text();
  const paths=new Map(),items=[],used=new Set(),externalPaths=new Map(),order=[];
  xml(await read('_rels/'+book+'.xml.rels'),tag=>{
    if(tag.local!=='Relationship'||!['http://schemas.openxmlformats.org/package/2006/relationships',
      'http://purl.oclc.org/ooxml/package/relationships'].includes(tag.uri))return;
    if(excel&&[...relNS].some(ns=>attr(tag,'Type')===ns+'/externalLink')){
      if(attr(tag,'TargetMode')!=='External')externalPaths.set(attr(tag,'Id'),attr(tag,'Target')?.replace(/^\/xl\//u,''));
      return;
    }
    const kind=excel&&attr(tag,'Type')?.endsWith('/chartsheet')?'chartsheet':type;
    if(![...relNS].some(ns=>attr(tag,'Type')===ns+'/'+kind))return;
    const id=attr(tag,'Id'),path=attr(tag,'Target')?.replace(/^\/(?:xl|ppt)\//u,'');
    if(!id||paths.has(id)||!['Internal',undefined].includes(attr(tag,'TargetMode'))||
      !path?.startsWith(kind+'s/')||!/^[a-z]+\/[^/\\:?#%]+\.xml$/u.test(path))limit();
    paths.set(id,path);
  });
  let date1904=false,defined=null;
  const definitions=[];
  xml(await read(book+'.xml'),tag=>{
    if(!(excel?sheetNS:slideNS).has(tag.uri))return;
    if(excel&&tag.local==='externalReference'&&order.length<32)order.push(relation(tag));
    if(excel&&tag.local==='definedName'&&!/^(?:1|true)$/u.test(attr(tag,'hidden'))&&attr(tag,'name'))
      defined={name:attr(tag,'name'),local:attr(tag,'localSheetId'),formula:''};
    if(excel&&tag.local==='workbookPr')date1904=/^(?:1|true)$/u.test(attr(tag,'date1904'));
    if(tag.local!==(excel?'sheet':'sldId'))return;
    const path=paths.get(relation(tag));
    if(!path||used.has(path)||items.length>=500)limit();
    used.add(path);
    items.push({path,sheet:attr(tag,'name'),hidden:excel&&['hidden','veryHidden'].includes(attr(tag,'state'))});
  },tag=>{
    if(tag.local==='definedName'&&defined){
      if(definitions.length<4096&&defined.formula.length<8192)definitions.push(defined);
      defined=null;
    }
  },text=>{if(defined)defined.formula+=text;});
  for(const d of definitions)if(d.local!==undefined)d.sheet=items[+d.local]?.sheet;
  if(!items.length)limit();
  const external=await Promise.all(order.map(id=>externalBook(read,externalPaths.get(id)).catch(()=>null)));
  return {items,read,date1904,definitions,external};
}

function sharedText(input){
  const strings=[];
  if(!input)return strings;
  let value=null,capture=false,phonetic=false;
  xml(input,t=>{
    if(!sheetNS.has(t.uri))return;
    if(t.local==='si')value='';
    if(t.local==='rPh')phonetic=true;
    if(t.local==='t'&&!phonetic)capture=true;
  },t=>{
    if(!sheetNS.has(t.uri))return;
    if(t.local==='t')capture=false;
    if(t.local==='rPh')phonetic=false;
    if(t.local==='si'){if(strings.length>=150000)limit();strings.push(value);value=null;}
  },s=>{if(capture&&value!==null)value+=s;});
  return strings;
}

function cellFormats(input){
  const custom=new Map(),styles=[];
  if(!input)return styles;
  let active=false;
  xml(input,t=>{
    if(!sheetNS.has(t.uri))return;
    if(t.local==='numFmt')custom.set(+attr(t,'numFmtId'),attr(t,'formatCode')||'');
    if(t.local==='cellXfs')active=true;
    if(t.local==='xf'&&active){
      const id=+attr(t,'numFmtId'),code=(custom.get(id)||'').replace(/"[^"]*"|\\./gu,'');
      styles.push({date:id>=14&&id<=17||id===22||/[yd]/iu.test(code),
        time:id>=18&&id<=22||/[hs]/iu.test(code),percent:[9,10].includes(id)||code.includes('%')});
    }
  },t=>{if(t.local==='cellXfs')active=false;});
  return styles;
}

function cellValue(cell,{strings,styles,date1904}){
  const value=clean(cell.value);
  if(!value)return '';
  if(cell.type==='s'){
    if(!/^\d+$/u.test(value)||strings[+value]===undefined)limit();
    return clean(strings[+value]);
  }
  if(cell.type==='b')return value==='1'?'TRUE':'FALSE';
  const fmt=styles[cell.style];
  if(fmt&&(!cell.type||cell.type==='n')&&Number.isFinite(+value)){
    const n=+value;
    if(fmt.percent)return String(Number((n*100).toPrecision(12)))+'%';
    if((fmt.date||fmt.time)&&n>=0&&n<2958466){
      const zero=date1904?24107:n<60?25568:25569;
      const iso=new Date(Math.round((n-zero)*86400)*1000).toISOString();
      const day=!date1904&&Math.floor(n)===60?'1900-02-29':iso.slice(0,10);
      return [fmt.date?day:'',fmt.time?iso.slice(11,19):''].filter(Boolean).join(' ');
    }
  }
  return value;
}

function columnName(i){
  let result='';
  for(;i;i=Math.floor((i-1)/26))result=String.fromCharCode(65+(i-1)%26)+result;
  return result;
}
const field=/^(?:项目(?:名|名称)?|所属项目|负责人|进度|状态|风险|下一步|里程碑|待办|截止日期|上线时间|版本|更新日期|变更日期|变更时间|预算|金额|成本|数量|单价|.*重试次数|.*缓存有效期)$/u;
function readSheet(input,context,emit,sheet){
  let row=[],number=0,column=0,cell=null,mode='',hidden=false,phonetic=false;
  const headings=new Map(),used=new Set(),hiddenColumns=new Uint8Array(16385);
  const shared=new Map(),hiddenRows=new Set();
  context.hidden.set(sheet,{columns:hiddenColumns,rows:hiddenRows});
  function finishRow(){
    if(!row.length)return;
    // A heading row and a two-column field/value row have different evidence.
    const labels=row.filter(c=>field.test(c.value)).length;
    const header=labels>=2||labels===1&&row.length>=3&&row.every(c=>c.value.length<=40&&!c.formula);
    if(header)headings.clear();
    for(const c of row){
      const key=header?null:headings.get(c.col)??(row.length===2&&c===row[1]&&row[0].value.length<=40?row[0]:null);
      if(header&&c.value.length<=40)headings.set(c.col,c);
      const body=(key?key.value.replace(/[：:]$/u,'')+'：':'')+(c.value||'='+c.formula);
      emit(body,{ref:c.ref,value:c.value,...(key?{heading:key.ref}:{}),
        ...(c.number!==undefined?{number:c.number}:{}),...(c.type&&c.type!=='n'?{type:c.type}:{}),
        ...(c.percent?{percent:true}:{}),...(c.array?{array:true,arrayRef:c.arrayRef}:{}),...(c.dataTable?{dataTable:true}:{}),...(c.unresolved?{unresolved:true}:{}),
        ...(c.formula?{formula:c.formula}:{})});
    }
  }
  xml(input,t=>{
    if(!sheetNS.has(t.uri))return;
    if(t.local==='col'&&/^(?:true|1)$/u.test(attr(t,'hidden'))){
      const min=Number(attr(t,'min')),max=Number(attr(t,'max'));
      if(!Number.isInteger(min)||!Number.isInteger(max)||min<1||max<min||max>16384)limit();
      hiddenColumns.fill(1,min,max+1);
    }
    if(t.local==='row'){
      row=[];column=0;number=Number(attr(t,'r')??number+1);hidden=/^(?:true|1)$/u.test(attr(t,'hidden'));
      if(hidden)hiddenRows.add(number);
    }
    if(hidden)return;
    if(t.local==='c'){
      const ref=attr(t,'r')??columnName(column+1)+number;
      const match=/^([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(ref);
      if(!match||+match[2]!==number||number>1048576||used.has(ref)||used.size>=100000)limit();
      used.add(ref);
      column=[...match[1]].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
      if(column>16384)limit();
      cell={ref,col:column,type:attr(t,'t'),style:Number(attr(t,'s')??0),value:'',formula:''};
    }
    if(cell&&t.local==='f'){
      if(attr(t,'t')==='shared')cell.shared=attr(t,'si');
      cell.array=attr(t,'t')==='array';
      cell.dataTable=attr(t,'t')==='dataTable';
      if(cell.array)cell.arrayRef=attr(t,'ref');
    }
    if(t.local==='rPh')phonetic=true;
    if(cell&&!phonetic&&['t','v','f'].includes(t.local))mode=t.local;
  },t=>{
    if(!sheetNS.has(t.uri))return;
    if(t.local==='rPh')phonetic=false;
    if(t.local===mode)mode='';
    if(cell&&t.local==='c'){
      if((!cell.type||cell.type==='n')&&cell.value.trim()&&Number.isFinite(+cell.value))cell.number=+cell.value;
      cell.percent=context.styles[cell.style]?.percent;
      cell.value=cellValue(cell,context);
      cell.formula=clean(cell.formula);
      if(cell.shared!==undefined){
        if(cell.formula)shared.set(cell.shared,{formula:cell.formula,ref:cell.ref});
        else{
          const master=shared.get(cell.shared);
          cell.formula=master&&shiftShared(master.formula,master.ref,cell.ref);
          if(!cell.formula){cell.unresolved=true;cell.formula='[共享公式未解析]';}
        }
      }
      if(!hiddenColumns[cell.col]&&(cell.value||cell.formula))row.push(cell);
      cell=null;
    }
    if(t.local==='row'&&!hidden)finishRow();
  },s=>{if(mode&&cell)cell[mode==='f'?'formula':'value']+=s;});
}

function readSlide(input,emit){
  let hidden=false,inShape=false,line='',capture=false;
  xml(input,t=>{
    if(slideNS.has(t.uri)){
      if(t.local==='sld')hidden=/^(0|false)$/u.test(attr(t,'show'));
      if(t.local==='spTree')inShape=true;
    }
    if(!drawNS.has(t.uri)||hidden||!inShape)return;
    if(t.local==='p')line='';
    if(t.local==='t')capture=true;
    if(t.local==='br')line+='\n';
  },t=>{
    if(slideNS.has(t.uri)&&t.local==='spTree')inShape=false;
    if(!drawNS.has(t.uri)||hidden||!inShape)return;
    if(t.local==='t')capture=false;
    if(t.local==='p')for(const part of line.split(/[\r\n]+/u))if(part.trim())emit(part.trim());
  },s=>{if(capture)line+=s;});
}

// Preserve a one-to-one relationship between sheet text lines and cell pointers.
export function officeSegments(name,kind){
  const parts=[];
  let total=0;
  function section(page,sheet=null){
    let part=null;
    const location=sheet?'Excel · '+sheet:page===null?'Word · 页码未核实':kind+' · 第 '+page+' 页';
    return (body,cell)=>{
      if(!body.trim())return;
      if(body.includes('\0')||body.length>18000||(total+=body.length+1+(cell?.formula?.length??0))>1000000)limit();
      if(!part||part.body.length+1+body.length>18000||part.cells?.length>=1200){
        if(parts.length>=180)limit();
        const prefix='['+location+'] ';
        part={title:prefix+name.slice(0,119-prefix.length).replace(/[\uD800-\uDBFF]$/u,''),body:'',page,
          ...(sheet?{sheet,cells:[]}:{} )};
        parts.push(part);
      }
      part.body+=(part.body?'\n':'')+body;
      if(cell)part.cells.push(cell);
    };
  }
  return {parts,section};
}

// Writer may group PDF glyphs by font, reordering Chinese characters within
// a line. The DOCX export supplies the reading order. Accept layout boundaries
// only when every page accounts for all body glyphs, excluding header/footer
// lines. Otherwise keep the text with no inferred page numbers.
export function wordLayout(word,pdf){
  if(word.length===pdf.total)return word;
  const body=word.join('\n'),compact=s=>s.replace(/\s/gu,'');
  const plain=compact(body),pages=pdf.pages.map(({page,text})=>{
    const rows=text.split('\n').map(compact).filter(Boolean);
    return {page,rows};
  });
  if(!plain||!pages.length)return null;
  function matches(s,offset){
    const counts=new Map();
    for(const ch of s)counts.set(ch,(counts.get(ch)??0)+1);
    for(const ch of plain.slice(offset,offset+s.length)){
      const n=counts.get(ch);
      if(!n)return false;
      counts.set(ch,n-1);
    }
    return true;
  }
  for(let top=0;top<=3;top++)for(let bottom=0;bottom<=3;bottom++){
    const content=pages.map(p=>p.rows.slice(top,Math.max(top,p.rows.length-bottom)).join(''));
    if(content.reduce((n,s)=>n+s.length,0)!==plain.length)continue;
    let cursor=0,offset=0;
    const sections=Array(pdf.total).fill('');
    for(const [i,text] of content.entries()){
      if(!matches(text,offset))break;
      const start=cursor;
      offset+=text.length;
      let remaining=text.length;
      while(remaining&&cursor<body.length)if(!/\s/u.test(body[cursor++]))remaining--;
      sections[pages[i].page-1]=body.slice(start,cursor);
    }
    if(offset===plain.length)return sections;
  }
  return null;
}

export {xml,relNS,drawNS,slideNS,sheetNS,columnName,attr,relation};

export async function readOfficeXml(file,excel,targets){
  const {items,read,date1904,definitions,external}=await packageParts(file,excel);
  const output=officeSegments(file.name,excel?'Excel':'PowerPoint');
  const context=excel?{date1904,hidden:new Map(),strings:sharedText(await read('sharedStrings.xml')),styles:cellFormats(await read('styles.xml'))}:null;
  const names=new Set();
  for(const [index,{path,sheet,hidden}] of items.entries()){
    if(hidden)continue;
    const input=await read(path);
    targets?.push({path:(excel?'xl/':'ppt/')+path,input,sheet:excel?sheet:null,page:excel?null:index+1});
    if(excel){
      const key=sheet?.normalize('NFC').toLowerCase();
      if(!sheet||sheet.length>31||/[\p{Cc}\p{Cf}\[\]]/u.test(sheet)||names.has(key))limit();
      names.add(key);
      readSheet(input,context,output.section(null,sheet),sheet);
    }else readSlide(input,output.section(index+1));
  }
  if(excel&&output.parts.length){
    if(external.length)output.parts[0].cells[0].external=external;
    for(const [sheet,mask] of context.hidden){
      const part=output.parts.find(p=>p.sheet===sheet);
      if(!part)continue;
      const columns=[];
      mask.columns.forEach((hidden,i)=>{if(hidden)columns.push(i);});
      if(mask.rows.size||columns.length)part.cells[0].mask={rows:[...mask.rows],columns};
    }
    prepareArrayCells(output.parts,context.hidden,output);
    analyzeWorkbook(output.parts,definitions,context.hidden);
    for(const p of output.parts)for(const c of p.cells)if(c.calc)c.calc.engine=4;
  }
  return output.parts;
}
