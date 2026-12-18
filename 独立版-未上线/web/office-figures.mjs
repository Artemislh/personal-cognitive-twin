import {zipEntries} from './archive.js';
import {xml,attr,relation,relNS,drawNS,slideNS,sheetNS,columnName} from './office-text.mjs';
import {vectorInfo,chartExtras,drawingText,cxNS,diagramNS,svgNS} from './office-art.mjs';
import {supplement} from './image-text.mjs';

const chartNS=new Set(['http://schemas.openxmlformats.org/drawingml/2006/chart','http://purl.oclc.org/ooxml/drawingml/chart']);
const anchorNS=new Set(['http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing','http://purl.oclc.org/ooxml/drawingml/spreadsheetDrawing']);
const pkgNS=new Set(['http://schemas.openxmlformats.org/package/2006/relationships','http://purl.oclc.org/ooxml/package/relationships']);
const vector=/\.(?:svg|emf|wmf)$/iu;
const embedded=/^(?:word|xl|ppt)\/embeddings\/[^/\\?#:%\p{Cc}]+$/iu;
const media=/^(?:word|xl|ppt)\/media\/[^/\\?#:%\p{Cc}]+\.(?:png|jpe?g|svg|emf|wmf)$/iu;
const metadata=/^(?:word|xl|ppt)\/(?:(?:(?:worksheets|chartsheets|slides|drawings|charts|diagrams)\/)?_rels\/[^/]+\.xml\.rels|(?:drawings|charts|diagrams)\/[^/]+\.xml)$/u;
const tidy=s=>s.replace(/\s+/gu,' ').trim();
const limit=()=>{throw Error('Office 插图过多或不完整');};
const imageType=bytes=>[137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v)?'png':
  bytes[0]===255&&bytes[1]===216&&bytes[2]===255?'jpg':null;
async function digest(bytes){
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(n=>n.toString(16).padStart(2,'0')).join('');
}

// Only a digest recorded by the local parser for this source is eligible.
export async function findOfficeImage(file,expected,render){
  const entries=await zipEntries(file,{document:true,accept:n=>media.test(n),entryMax:8*1024*1024,totalMax:24*1024*1024});
  for(const entry of entries){
    const bytes=await entry.bytes();
    if(await digest(bytes)!==expected)continue;
    if(imageType(bytes))return bytes;
    if(vector.test(entry.name)&&render){
      const info=vectorInfo(bytes,entry.name.split('.').at(-1).toLowerCase());
      return render(bytes,info.type);
    }
  }
  return null;
}

// Resolve only internal package relationships of the expected type. A media
// directory by itself is never evidence (unused/removed objects can remain).
function links(input,source){
  const refs=new Map(),root=source.split('/')[0];
  if(!input)return refs;
  xml(input,t=>{
    if(t.local!=='Relationship'||!pkgNS.has(t.uri))return;
    const target=attr(t,'Target'),type=attr(t,'Type'),id=attr(t,'Id');
    if(!id||!target||!type||!['Internal',undefined].includes(attr(t,'TargetMode'))||/[\\?#:%\p{Cc}]/u.test(target))return;
    const extended=type==='http://schemas.microsoft.com/office/2014/relationships/chartEx';
    const raw=type.split('/').at(-1);
    if(!extended&&!relNS.has(type.slice(0,-raw.length-1)))return;
    const kind=extended?'chart':({oleObject:'object',package:'object',diagramData:'diagram',chartUserShapes:'drawing'})[raw]??raw;
    if(!['image','chart','drawing','object','diagram'].includes(kind))return;
    const path=target.startsWith('/')?[]:source.split('/').slice(0,-1);
    for(const p of target.split('/')){
      if(!p||p==='.')continue;
      if(p==='..'){if(path.length<2)return;path.pop();}else path.push(p);
    }
    const key=path.join('/');
    if(path[0]!==root||path.length!==3||path[1]!==({image:'media',chart:'charts',drawing:'drawings',object:'embeddings',diagram:'diagrams'})[kind])return;
    if(refs.has(id))limit();
    refs.set(id,{kind,path:key});
  });
  return refs;
}

function references(target){
  const {path,input,offsets,sections,breaks,text}=target;
  const list=[],draw=path.includes('/drawings/'),word=path.startsWith('word/');
  const stack=[],hiddenRows=new Set(),hiddenCols=new Uint8Array(16385);
  let skip=0,from=false,axis='',row='',col='',index=0,line='',capture=false,hidden=false,shape=null;
  const boundaries=[];
  if(word&&sections&&sections.length!==breaks.length+1){
    let n=0;
    for(const s of sections){n+=s.replace(/\s/gu,'').length;boundaries.push(n);}
  }
  function add(ref,position){
    if(list.length>=80)limit();
    if((draw||ref.kind==='object')&&/^\d+$/u.test(col)&&/^\d+$/u.test(row)&&+col<16384&&+row<1048576){
      if(hiddenCols[+col+1]||hiddenRows.has(+row+1))return;
      ref.anchor=columnName(+col+1)+(+row+1);
    }
    if(word&&position?.wordIndex&&ref.kind==='image')ref.wordIndex=position.wordIndex;
    if(word&&sections&&position){
      if(!boundaries.length)ref.page=position.page;
      else{
        const at=text.slice(0,position.offset).replace(/\s/gu,'').length;
        const page=boundaries.findIndex(n=>n>at);
        // An object sitting exactly between two rendered pages is ambiguous.
        if(page>=0&&!boundaries.includes(at))ref.page=page+1;
      }
    }
    list.push(ref);
  }
  xml(input,t=>{
    const k=t.local;
    const pos=word&&['blip','chart','imagedata','svgBlip','relIds','OLEObject','oleObject'].includes(k)?offsets[index++]:null;
    const omit=skip>0||['del','moveFrom','instrText','Fallback'].includes(k);
    stack.push(omit);if(omit){skip++;return;}
    if(slideNS.has(t.uri)&&k==='sld'&&/^(?:false|0)$/u.test(attr(t,'show')))hidden=true;
    if(hidden)return;
    if(sheetNS.has(t.uri)){
      if(k==='drawing')add({kind:'drawing',id:relation(t)});
      if(/^(?:1|true)$/u.test(attr(t,'hidden'))){
        if(k==='row')hiddenRows.add(+attr(t,'r'));
        if(k==='col')hiddenCols.fill(1,+attr(t,'min'),+attr(t,'max')+1);
      }
    }
    if(anchorNS.has(t.uri)){
      if(k.endsWith('Anchor'))row=col='';
      if(k==='from')from=true;
      if(from&&['row','col'].includes(k))axis=k;
      if(k==='sp')shape=[];
    }
    if((anchorNS.has(t.uri)||slideNS.has(t.uri))&&k==='cNvPr'&&/^(?:1|true)$/u.test(attr(t,'hidden'))){
      const parent=stack.length-3;
      if(parent>=0){
        stack[parent]=true;skip++;
        shape=null;capture=false;
      }
    }
    if(slideNS.has(t.uri)&&k==='oleObj'||sheetNS.has(t.uri)&&k==='oleObject'||
       t.uri==='urn:schemas-microsoft-com:office:office'&&k==='OLEObject'){
      if(!attr(t,'link')&&attr(t,'Type')!=='Link'&&relation(t))add({kind:'object',id:relation(t)},pos);
      // A generic application icon is not the object's document preview.
      if(slideNS.has(t.uri)&&/^(?:1|true)$/u.test(attr(t,'showAsIcon'))){
        stack[stack.length-1]=true;skip++;
      }
    }
    if(sheetNS.has(t.uri)&&k==='from'&&list.at(-1)?.kind==='object'){from=true;row=col='';}
    if(from&&['row','col'].includes(k))axis=k;
    if(diagramNS.has(t.uri)&&k==='relIds'){
      const id=Object.values(t.attributes).find(a=>a.local==='dm'&&relNS.has(a.uri))?.value;
      if(id)add({kind:'diagram',id},pos);
    }
    if((drawNS.has(t.uri)&&k==='blip')||(t.uri===svgNS&&k==='svgBlip')){
      const id=Object.values(t.attributes).find(a=>a.local==='embed'&&relNS.has(a.uri))?.value;
      if(id)add({kind:'image',id},pos);
    }
    if(word&&k==='imagedata'&&t.uri==='urn:schemas-microsoft-com:vml')add({kind:'image',id:relation(t)},pos);
    if((chartNS.has(t.uri)||t.uri===cxNS)&&k==='chart')add({kind:'chart',id:relation(t)},pos);
    if(shape&&drawNS.has(t.uri)){
      if(k==='p')line='';
      if(k==='t')capture=true;
    }
  },t=>{
    if(stack.pop()){skip--;return;}
    const k=t.local;
    if(k===axis)axis='';
    if(k==='from'){
      if(sheetNS.has(t.uri)&&list.at(-1)?.kind==='object'&&/^\d+$/u.test(col)&&/^\d+$/u.test(row)&&+col<16384&&+row<1048576)
        list.at(-1).anchor=columnName(+col+1)+(+row+1);
      from=false;
    }
    if(shape&&drawNS.has(t.uri)){
      if(k==='t')capture=false;
      if(k==='p'&&tidy(line))shape.push(tidy(line));
    }
    if(k==='sp'&&shape){
      if(shape.length)add({kind:'shape',text:shape.join('\n')});
      shape=null;
    }
  },s=>{if(axis==='row')row+=s;if(axis==='col')col+=s;if(capture)line+=s;});
  return {list:list.filter(ref=>{
    if(!ref.anchor)return true;
    const m=/^([A-Z]+)(\d+)$/u.exec(ref.anchor);
    const column=[...m[1]].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
    return !hiddenCols[column]&&!hiddenRows[+m[2]];
  }),hiddenRows,hiddenCols};
}

// Read only simple vertical/horizontal chart ranges from already visible
// cells. Never evaluate workbook formulas or follow an external data source.
function chartRange(formula,values){
  const m=/^(?:'((?:[^']|'')+)'|([^'!\[\]]+))!\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/u.exec(formula);
  if(!m)return [];
  const sheet=values.get((m[1]??m[2]).replaceAll("''","'"));
  if(!sheet)return [];
  const num=s=>[...s].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
  const x=num(m[3]),y=+m[4],endX=num(m[5]??m[3]),endY=+(m[6]??m[4]);
  if(x!==endX&&y!==endY||endX<x||endY<y||endX>16384||endY>1048576)return [];
  const result=[];
  for(let i=0;i<=Math.max(endX-x,endY-y);i++){
    if(i>=4000)limit();
    result.push(sheet.get(columnName(Math.min(endX,x+i))+Math.min(endY,y+i))??'');
  }
  return result;
}

function chartText(input,values){
  const output=[];
  let series=null,field=null,pt=null,buffer='',mode='',line='',count=0;
  const parents=[];
  const fields=['cat','val','tx','xVal','yVal','bubbleSize'];
  function emit(s){if(s){if((count+=s.length+1)>18000)limit();output.push(s);}}
  xml(input,t=>{
    const k=t.local;
    if(drawNS.has(t.uri)){
      if(k==='p')line='';
      if(k==='t')mode='t',buffer='';
    }
    if(!chartNS.has(t.uri))return;
    const parent=parents.at(-1);
    parents.push(k);
    if(k==='ser')series={};
    if(series&&parent==='ser'&&fields.includes(k)&&!field)field={key:k,items:[],formula:''};
    if(k==='lvl'&&field){
      (field.levels??=[]).push(field.items);field.items=[];
    }
    if(k==='pt')pt=Number(attr(t,'idx'));
    if(k==='v'||k==='f')mode=k,buffer='';
  },t=>{
    const k=t.local;
    if(drawNS.has(t.uri)&&k==='p')emit(tidy(line));
    if(k===mode){
      const value=tidy(buffer);
      if(k==='t')line+=buffer;
      else if(k==='f'){
        if(field)field.formula=value;
        else if(parents.includes('tx'))for(const s of chartRange(value,values))emit(s);
      }
      else if(!field)emit(value);
      else if(pt===null)field.items.push(value);
      else if(Number.isInteger(pt)&&pt>=0&&pt<4000)field.items[pt]=value;
      else limit();
      mode='';
    }
    if(!chartNS.has(t.uri))return;
    parents.pop();
    if(k==='pt')pt=null;
    if(field?.key===k){
      const range=field.formula?chartRange(field.formula,values):[];
      if(field.levels){
        const levels=[...field.levels,field.items].reverse().filter(l=>l.length);
        if(levels.length>16)limit();
        const active=[];
        series[k]=Array.from({length:Math.max(0,...levels.map(l=>l.length))},(_,i)=>{
          for(const [n,level] of levels.entries())if(level[i])active[n]=level[i];
          return active.filter(Boolean).join(' / ');
        });
      }else series[k]=Array.from({length:Math.max(field.items.length,range.length)},(_,i)=>field.items[i]||range[i]||'');
      field=null;
    }
    if(k==='ser'&&series){
      const title=series.tx?.[0],cats=series.cat??series.xVal??[],data=series.val??series.yVal??[];
      emit(title);
      for(let i=0;i<Math.max(cats.length,data.length);i++){
        const point=[cats[i],data[i],series.bubbleSize?.[i]&&'大小 '+series.bubbleSize[i]].filter(Boolean).join('：');
        if(point)emit(title?title+' · '+point:point);
      }
      series=null;
    }
  },s=>{if(mode)buffer+=s;});
  return output.join('\n');
}


export async function officeFigures(file,targets,native,readOCR,services={}){
  const parts=[],values=new Map(),seen=new Map(),memo=new Map(),counters=new Map();
  const scope=p=>JSON.stringify([p.sheet??null,p.page??null]);
  let length=0,retry=false,review=false;
  for(const p of native){
    const id=scope(p);
    seen.set(id,(seen.get(id)??'')+'\n'+p.body);
    length+=p.body.length;
    if(p.cells){
      seen.set(id,seen.get(id)+'\n'+p.cells.map(c=>c.value).join('\n'));
      if(!values.has(p.sheet))values.set(p.sheet,new Map());
      for(const c of p.cells)if(c.value)values.get(p.sheet).set(c.ref,c.value);
    }
  }
  let files,objects=0;
  const loaded=new Map();
  async function read(path){
    if(!files){
      const entries=await zipEntries(file,{document:true,accept:n=>metadata.test(n)||media.test(n)||embedded.test(n),
        entryMax:8*1024*1024,totalMax:24*1024*1024});
      files=new Map(entries.map(e=>[e.name,e]));
      if(files.size!==entries.length||files.size>1600)limit();
    }
    if(!loaded.has(path)){
      const entry=files.get(path);
      if(!entry)limit();
      loaded.set(path,media.test(path)||embedded.test(path)?await entry.bytes():await entry.text());
    }
    return loaded.get(path);
  }
  const packages=new Map();
  async function embeddedParts(path){
    if(!embedded.test(path)||!services.embed)limit();
    if(!packages.has(path)){
      if(packages.size>=8)limit();
      packages.set(path,services.embed(await read(path)));
    }
    return packages.get(path);
  }
  async function chartReading(path){
    const input=await read(path);
    const {links:extra,labels}=chartExtras(input);
    let cells=extra.some(link=>link.type==='externalData')?new Map():values;
    if(extra.length){
      try{
        const related=links(await read(path.replace(/([^/]+)$/u,'_rels/$1.rels')),path);
        for(const {id,type} of extra){
          const child=related.get(id);
          if(!child){review=true;continue;}
          if(type==='userShapes'&&child.kind==='drawing'){
            labels.push(drawingText(await read(child.path)));
          }else if(type==='externalData'&&child.kind==='object'){
            // Only the chart's addressed ranges are relevant, not the rest
            // of a backing workbook or an unrelated worksheet.
            for(const p of await embeddedParts(child.path)){
              if(!p.cells)continue;
              if(!cells.has(p.sheet))cells.set(p.sheet,new Map());
              for(const c of p.cells)if(c.value)cells.get(p.sheet).set(c.ref,c.value);
            }
          }
        }
      }catch(error){if(error.unavailable)retry=true;else review=true;}
    }
    return [chartText(input,cells),...labels].filter(Boolean).join('\n');
  }
  async function extract(target,ref,path){
    const page=ref.page??target.page??null,sheet=target.sheet??null;
    const kind=ref.kind==='image'&&vector.test(path)?'vector':ref.kind;
    const id=scope({page,sheet}),counter=id+kind;
    const index=(counters.get(counter)??0)+1;
    counters.set(counter,index);
    const label=[sheet,page?'第 '+page+' 页':null,ref.anchor,
      ({image:'图片',chart:'图表',shape:'文本框',vector:'矢量图',diagram:'关系图',object:'嵌入对象'})[kind]+' '+index].filter(Boolean).join(' · ');
    const visual={kind,index,label,...(ref.wordIndex?{wordIndex:ref.wordIndex}:{}),...(sheet?{sheet}:{}),...(ref.anchor?{anchor:ref.anchor}:{})};
    function append(reading,detail,refs,grid){
      const context=seen.get(id)??'';
      // Keep equal values in distinct embedded cells separately addressable.
      const extra=refs?reading:supplement(context,reading);
      if(!extra.text.trim())return;
      if(extra.review){review=true;return;}
      if(extra.text.length>18000||length+extra.text.length>1000000||native.length+parts.length>=180)limit();
      length+=extra.text.length;
      seen.set(id,context+'\n'+extra.text);
      const location=detail?label+' · '+detail:label;
      const prefix='['+(kind==='image'?'本机 OCR · ':'')+location+'] ';
      parts.push({title:(prefix+file.name).slice(0,119).replace(/[\uD800-\uDBFF]$/u,''),
        body:extra.text,page,...(grid?{sheet:grid.sheet,cells:grid.cells}:{}),visual:{...visual,label:location,...(detail?{detail}:{}),...(refs?{refs}:{})}});
    }
    if(kind==='object'){
      const content=await embeddedParts(path);
      if(!content.length)limit();
      for(const p of content){
        const detail=p.sheet?'内表「'+p.sheet+'」':p.page?'内部第 '+p.page+' 页':'内文';
        append({text:p.body,review:false},detail,p.cells?.map(c=>c.ref),p.cells?p:null);
      }
      return;
    }
    if(kind==='chart'){append({text:await chartReading(path),review:false});return;}
    if(kind==='diagram'){append({text:drawingText(await read(path)),review:false});return;}
    if(kind==='shape'){append({text:ref.text,review:false});return;}
    if(!media.test(path))limit();
    const bytes=await read(path);
    visual.digest=await digest(bytes);
    if(!memo.has(visual.digest)){
      if(memo.size>=24)limit();
      const readings=[];
      memo.set(visual.digest,readings);
      let bitmap=bytes,ext=imageType(bytes);
      if(kind==='vector'){
        const info=vectorInfo(bytes,path.split('.').at(-1).toLowerCase());
        if(info.text)readings.push({text:info.text,review:false});
        if(info.raster){
          try{bitmap=await services.render(bytes,info.type);ext=imageType(bitmap);}
          catch(error){if(error.unavailable)retry=true;else review=true;}
        }
      }else if(!ext)limit();
      if(ext){
        try{
          const result=await readOCR(bitmap,ext);
          if(typeof result?.text!=='string'||result.text.includes('\0')||typeof result.review!=='boolean')throw Error();
          readings.push(result);
        }catch{retry=true;}
      }
    }
    for(const reading of memo.get(visual.digest))append(reading);
  }

  async function visit(target,parent){
    const {list,hiddenRows,hiddenCols}=references(target);
    let rels;
    for(const ref of list){
      if(++objects>80)limit();
      try{
        if(parent&&ref.anchor){
          const m=/^([A-Z]+)(\d+)$/u.exec(ref.anchor);
          const col=[...m[1]].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
          if(parent.hiddenCols[col]||parent.hiddenRows.has(+m[2]))continue;
        }
        if(ref.kind==='shape'){await extract(target,ref);continue;}
        rels??=links(await read(target.path.replace(/([^/]+)$/u,'_rels/$1.rels')),target.path);
        const link=rels.get(ref.id);
        if(!link||link.kind!==ref.kind){review=true;continue;}
        if(ref.kind==='drawing'){
          if(parent||!target.sheet)limit();
          await visit({path:link.path,input:await read(link.path),sheet:target.sheet},{hiddenRows,hiddenCols});
        }else await extract(target,ref,link.path);
      }catch(error){if(error.unavailable)retry=true;else review=true;}
    }
  }
  for(const target of targets){
    try{await visit(target);}catch{review=true;}
    if(objects>80)break;
  }
  return {parts,state:retry?'retry':review?'review':'complete'};
}
