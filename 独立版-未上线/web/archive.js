import {ARCHIVE_V2,archivePrefix,archiveSuffix,archiveSensitiveHints,archiveRecords,attachmentHint} from './archive-format.mjs';
import {normalizeArchiveCopy} from './archive-copy-format.mjs';
export {archiveSensitiveHints};
const ENTRY_MAX=80*1024*1024, TOTAL_MAX=180*1024*1024, DOC_MAX=14000;
const dec=new TextDecoder('utf-8',{fatal:true});
const filePattern=/(?:^|\/)(?:conversations(?:[-_]\d+)?|dot-chat-archive)\.json$/iu;
const fail=text=>{throw new Error(text);};
const cpSlice=(s,n)=>[...s].slice(0,n).join('');
const array=x=>Array.isArray(x)?x:[];
const readBytes=async(blob,a,b)=>new Uint8Array(await blob.slice(a,b).arrayBuffer());
const dv=b=>new DataView(b.buffer,b.byteOffset,b.byteLength);

export async function zipEntries(file,{accept=name=>filePattern.test(name),entryMax=ENTRY_MAX,totalMax=TOTAL_MAX,document=false}={}) {
  const base=Math.max(0,file.size-65557), tail=await readBytes(file,base,file.size), v=dv(tail);
  let end=-1;
  for(let i=tail.length-22;i>=0;i--){
    if(v.getUint32(i,true)===0x06054b50&&i+22+v.getUint16(i+20,true)===tail.length){end=i;break;}
  }
  if(end<0)fail('未找到 ZIP 文件目录。请解压后选取 conversations JSON。');
  const size=v.getUint32(end+12,true), at=v.getUint32(end+16,true), count=v.getUint16(end+10,true);
  if(v.getUint16(end+4,true)!==0||v.getUint16(end+6,true)!==0||count===65535||size>32*1024*1024||at+size>base+end)
    fail('这个 ZIP 格式暂不支持。请解压并选择 conversations JSON。');
  const cells=await readBytes(file,at,at+size), z=dv(cells), items=[];
  let i=0,total=0;
  for(let n=0;n<count;n++){
    if(i+46>size||z.getUint32(i,true)!==0x02014b50)fail('ZIP 文件目录不完整。');
    const flag=z.getUint16(i+8,true), method=z.getUint16(i+10,true), packed=z.getUint32(i+20,true),
      expanded=z.getUint32(i+24,true), nl=z.getUint16(i+28,true), xl=z.getUint16(i+30,true),
      cl=z.getUint16(i+32,true), start=z.getUint32(i+42,true), next=i+46+nl+xl+cl;
    if(next>size)fail('ZIP 文件目录不完整。');
    let name='';try{name=dec.decode(cells.subarray(i+46,i+46+nl));}catch{}
    i=next;
    if(!accept(name))continue;
    total+=expanded;
    if((flag&1)||![0,8].includes(method)||expanded>entryMax||total>totalMax||packed>entryMax||start+30>at)
      fail(document?'DOCX 文档正文过大或已加密。':'聊天 JSON 太大或已加密。请解压后分批选择。');
    const local=dv(await readBytes(file,start,start+30));
    if(local.getUint32(0,true)!==0x04034b50||local.getUint16(8,true)!==method)fail('ZIP 内的聊天文件不完整。');
    const bytesAt=start+30+local.getUint16(26,true)+local.getUint16(28,true);
    if(bytesAt+packed>at)fail('ZIP 内的聊天文件不完整。');
    async function unpack(binary){
      if(method===0){
        if(packed!==expanded)fail('ZIP 内文件长度不符。');
        const bytes=await readBytes(file,bytesAt,bytesAt+packed);
        return binary?bytes:dec.decode(bytes);
      }
      let stream; try{stream=new DecompressionStream('deflate-raw');}
      catch{fail('当前浏览器无法直接解压。请选解压后的 conversations JSON。');}
      const reader=file.slice(bytesAt,bytesAt+packed).stream().pipeThrough(stream).getReader();
      const decoder=binary?null:new TextDecoder('utf-8',{fatal:true});
      const output=binary?new Uint8Array(expanded):[];
      let length=0;
      for(;;){
        const {done,value}=await reader.read();if(done)break;
        length+=value.byteLength;
        if(length>expanded){await reader.cancel();fail('解压内容长度与文件目录不符。');}
        if(binary)output.set(value,length-value.byteLength);
        else output.push(decoder.decode(value,{stream:true}));
      }
      if(length!==expanded)fail('聊天文件解压不完整。');
      if(binary)return output;
      output.push(decoder.decode());
      return output.join('');
    }
    items.push({name,size:expanded,text:()=>unpack(false),bytes:()=>unpack(true)});
  }
  if(!items.length)fail(document?'DOCX 内没有找到正文。':'ZIP 内没有找到 conversations JSON。');
  return items;
}
export async function readDocxBody(file){
  try{
    const entries=await zipEntries(file,{accept:n=>n==='word/document.xml',entryMax:4*1024*1024,totalMax:4*1024*1024,document:true});
    if(entries.length!==1)fail('DOCX 中正文章节重复。');
    return await entries[0].text();
  }catch(e){fail(/^DOCX/u.test(e.message)?e.message:'无法读取 DOCX；请重新另存为未加密的 DOCX。');}
}
// Only the main document's internal image relationships are eligible for local OCR.
export async function docxMedia(file,select){
  const rel='word/_rels/document.xml.rels';
  const [relations,...duplicates]=await zipEntries(file,{accept:name=>name===rel,entryMax:512*1024,document:true});
  if(duplicates.length)fail('DOCX 图片关系重复。');
  const names=select(await relations.text());
  if(!names.size)return new Map();
  const entries=await zipEntries(file,{accept:name=>names.has(name),entryMax:8*1024*1024,totalMax:12*1024*1024,document:true});
  const media=new Map(entries.map(item=>[item.name,item]));
  if(media.size!==entries.length)fail('DOCX 图片重复。');
  return media;
}
export async function inputFiles(files,onUnreadable=null){
  const out=[];let total=0;
  for(const file of files){
    let entries;
    try{
      if(/\.zip$/i.test(file.name))entries=await zipEntries(file);
      else if(/\.json$/i.test(file.name)){
        if(file.size>ENTRY_MAX)fail('JSON 过大，请分批选择。');
        entries=[{name:file.name,size:file.size,text:()=>onUnreadable?file.arrayBuffer().then(bytes=>dec.decode(bytes)):file.text()}];
      }else fail('请选择 ChatGPT 导出 ZIP 或 JSON。');
    }catch(e){
      if(!onUnreadable)throw e;
      onUnreadable();continue;
    }
    for(const entry of entries){
      total+=entry.size;
      if(total>TOTAL_MAX||out.length>=256)fail('本轮聊天 JSON 或分卷太多，请分批选择。');
      out.push(entry);
    }
  }
  return out;
}
function iso(v){
  if(v===null||v===undefined||v==='')return '';
  const d=new Date(typeof v==='number'?(v<1e12?v*1000:v):v);
  return Number.isFinite(d.getTime())?d.toISOString():'';
}
function textOf(m){
  const c=m?.content;if(!c)return '';
  if(typeof c==='string')return c;
  if(typeof c.text==='string')return c.text;
  return array(c.parts).map(p=>typeof p==='string'?p:typeof p?.text==='string'?p.text:'').filter(Boolean).join('\n');
}
function visible(m){
  return ['user','assistant'].includes(m?.author?.role)&&!m.metadata?.is_visually_hidden_from_conversation&&
    !(m.author.role==='assistant'&&m.recipient&&m.recipient!=='all')&&
    !['thoughts','reasoning_recap','code','execution_output'].includes(m.content?.content_type);
}
function gBranch(mapping,current){
  const active=new Set();
  let k=current;
  while(typeof k==='string'&&k.length){
    if(!Object.hasOwn(mapping,k)||active.has(k)||!mapping[k]||typeof mapping[k]!=='object')return null;
    active.add(k); k=mapping[k].parent;
  }
  return active.size&&(k==null||k==='')?active:null;
}
function messageAttachments(m){
  const listed=array(m.metadata?.attachments??m.attachments);
  const embedded=array(m.content?.parts).filter(p=>p&&typeof p==='object'&&!p.text);
  const attachmentCount=Math.min(999,Math.max(listed.length,embedded.length,Math.trunc(Number(m.attachmentCount))||0));
  const attachments=(listed.length?listed:embedded).slice(0,20).map(attachmentHint);
  return {attachmentCount,...(attachments.some(Boolean)?{attachments}:{})};
}
function fromChat(c){
  const mapping=c?.mapping;
  if(!mapping||typeof mapping!=='object'||Array.isArray(mapping))return null;
  const active=gBranch(mapping,c.current_node);
  const messages=Object.entries(mapping).map(([k,v],index)=>({k,index,m:v?.message})).filter(q=>visible(q.m))
    .sort((a,b)=>(Number(a.m.create_time??0)-Number(b.m.create_time??0))||(a.index-b.index))
    .map(({k,m})=>({role:m.author.role,text:textOf(m),time:iso(m.create_time),
      branch:active===null?null:!active.has(k),...messageAttachments(m)}))
    .filter(x=>x.text||x.attachmentCount);
  return {id:String(c.conversation_id||c.id||''),title:String(c.title||'未命名聊天'),created:iso(c.create_time),
    archived:c.is_archived===true||c.archived===true,provider:'ChatGPT',branchKnown:active!==null,messages};
}
export function parseExport(data,onUnreadableEntry=null){
  if(data?.format==='dot-chat-text-v1'){
    if(typeof data.id!=='string'||!Array.isArray(data.messages))fail('Dot 聊天文件格式无效。');
    return [{id:data.id,title:String(data.title||'Dot 对话'),created:'',archived:false,provider:'Dot',branchKnown:true,
      messages:data.messages.filter(m=>['user','assistant'].includes(m?.role)&&(typeof m.text==='string'||m.text==null&&messageAttachments(m).attachmentCount))
        .map(m=>({role:m.role,text:m.text??'',time:iso(m.time),branch:false,...messageAttachments(m)}))}];
  }
  const list=Array.isArray(data)?data:Array.isArray(data?.conversations)?data.conversations:data?.mapping?[data]:[];
  if(!list.length||!list.some(c=>c?.mapping&&typeof c.mapping==='object'))fail('这不是包含聊天记录的导出文件。');
  return list.flatMap(entry=>{
    try{
      const conversation=fromChat(entry);
      if(conversation)return [conversation];
      onUnreadableEntry?.();return [];
    }catch(error){
      if(!onUnreadableEntry)throw error;
      onUnreadableEntry();return [];
    }
  });
}
async function archiveHash(text){
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(v=>v.toString(16).padStart(2,'0')).join('');
}
async function shortHash(text){return (await archiveHash(text)).slice(0,40);}
export async function archivePartCheck(part){
  return {key:part.source,digest:await archiveHash(JSON.stringify([part.title.trim(),part.body,[]]))};
}
const archiveCheckBatch=12;
function checkedArchiveStates(checks,result){
  const parts=result?.parts;
  if(!Array.isArray(parts)||parts.length!==checks.length||
    parts.some((row,i)=>!row||Object.keys(row).length!==3||row.key!==checks[i].key||row.digest!==checks[i].digest||
      !['current','historical','missing'].includes(row.state)))throw Error('未收到有效的档案查重结果。');
  return parts.map(row=>row.state);
}
function archiveIdentity(chat){
  const title=cpSlice(String(chat.title).trim()||'未命名聊天',95);
  return chat.provider+'\n'+(chat.id||chat.created+'\n'+title+'\n'+(chat.messages[0]?.text||''));
}
export async function localArchivePreview(files,onStats=()=>{},{tolerateUnreadable=false}={}){
  const stats={selectedFiles:files.length,recognizedParts:0,readParts:0,failedParts:0,numberedParts:[],
    conversations:0,archivedConversations:0,unmarkedConversations:0,visibleMessages:0,
    currentMessages:0,alternateMessages:0,unknownBranchMessages:0,attachmentReferenceMessages:0,
    attachmentUnknownMessages:0,duplicateEntries:0,conflictingConversations:0,emptyEntries:0,failedFiles:0,unreadableEntries:0};
  const counts=()=>({...stats,numberedParts:[...new Set(stats.numberedParts)].sort((a,b)=>a-b)});
  onStats(counts());
  const seen=new Map();
  const entries=await inputFiles(files,tolerateUnreadable?()=>{stats.failedFiles++;onStats(counts());}:null);
  stats.recognizedParts=entries.length;
  for(const part of entries){
    let chats;
    try{chats=parseExport(JSON.parse(await part.text()),tolerateUnreadable?()=>{stats.unreadableEntries++;}:null);}
    catch{
      stats.failedParts++;onStats(counts());
      if(tolerateUnreadable)continue;
      fail('有聊天 JSON 无法读取，未开启导入。请修复后重新选择已检查的文件。');
    }
    stats.readParts++;
    const member=/(?:^|\/)conversations[-_](\d{1,6})\.json$/iu.exec(part.name);
    if(member)stats.numberedParts.push(Number(member[1]));
    for(const chat of chats){
      if(!chat.messages.length){stats.emptyEntries++;continue;}
      const key=archiveIdentity(chat);
      const digest=await shortHash(JSON.stringify([chat.title,chat.created,chat.archived,chat.branchKnown,chat.messages]));
      const previous=seen.get(key);
      if(!previous){seen.set(key,{chat,digest,conflict:false});continue;}
      if(previous.digest===digest){stats.duplicateEntries++;continue;}
      if(!previous.conflict){stats.conflictingConversations++;previous.conflict=true;}
    }
    onStats(counts());
  }
  const chats=[...seen.values()].filter(r=>!r.conflict).map(r=>r.chat);
  stats.conversations=chats.length;
  for(const chat of chats){
    stats[chat.archived?'archivedConversations':'unmarkedConversations']++;
    for(const m of chat.messages){
      stats.visibleMessages++;
      stats[m.branch===null?'unknownBranchMessages':m.branch?'alternateMessages':'currentMessages']++;
      stats[m.attachmentCount?'attachmentReferenceMessages':'attachmentUnknownMessages']++;
    }
  }
  onStats(counts());
  return {chats,stats:counts()};
}
export async function uploadSelectedArchive(chats,{send,preflight,acknowledged=new Map(),reviewAcknowledged=new Map(),stopped=()=>false,onProgress=()=>{},onNewForReview=()=>{}}){
  const totals={selectedConversations:chats.length,completedConversations:0,confirmedParts:0,
    newParts:0,existingParts:0,resumedParts:0,currentExactParts:0,historicalExactParts:0,
    unconfirmedParts:0,preflightFailed:false,status:'running'};
  let attempted=false,checking=false;
  const freshForReview=[];
  try{
    for(const chat of chats){
      if(stopped())break;
      const notes=await toNotes(chat);
      let complete=true;
      for(let i=0;i<notes.length;i+=archiveCheckBatch){
        if(stopped()){complete=false;break;}
        const batch=notes.slice(i,i+archiveCheckBatch);
        let states,checks;
        if(preflight){
          checking=true;
          checks=await Promise.all(batch.map(archivePartCheck));
          if(stopped()){complete=false;break;}
          states=checkedArchiveStates(checks,await preflight(checks));
          checking=false;
        }
        for(const [j,part] of batch.entries()){
          if(stopped()){complete=false;break;}
          const exact=states?.[j];
          const prior=!preflight&&acknowledged.get(part.source);
          if(exact==='current'||exact==='historical'){
            // Only carry a receipt from this browser's previous attempt for
            // this exact selected part, and only while that version is current.
            const known=reviewAcknowledged.get(part.source);
            if(exact==='current'&&freshForReview.length<8&&known?.digest===checks[j].digest)
              freshForReview.push({id:known.id,revision:known.revision});
            totals[exact==='current'?'currentExactParts':'historicalExactParts']++;
            totals.existingParts++;
          }else if(prior){
            totals.resumedParts++;
            totals[prior==='new'?'newParts':'existingParts']++;
          }else{
            attempted=true;
            const result=await send(part);
            if(!Number.isSafeInteger(result?.id)||result.id<1||typeof result.unchanged!=='boolean')throw Error('未收到有效写入确认。');
            if(!preflight)acknowledged.set(part.source,result.unchanged?'existing':'new');
            totals[result.unchanged?'existingParts':'newParts']++;
            if(!result.unchanged&&chat.branchKnown===true&&Number.isSafeInteger(result.revision)&&result.revision>=1&&
              archiveRecords(part.body)?.some(m=>m.author==='user'&&m.branch==='selected'&&!m.split)){
              const pointer={id:result.id,revision:result.revision};
              if(freshForReview.length<8)freshForReview.push(pointer);
              if(checks&&reviewAcknowledged.size<64)reviewAcknowledged.set(part.source,{...pointer,digest:checks[j].digest});
            }
            attempted=false;
          }
          totals.confirmedParts++;
          onProgress({...totals});
        }
        if(!complete)break;
      }
      if(complete)totals.completedConversations++;
    }
    totals.status=totals.completedConversations===chats.length?'complete':'stopped';
  }catch{
    totals.unconfirmedParts=attempted?1:0;
    totals.preflightFailed=checking;
    totals.status=checking&&stopped()?'stopped':'failed';
  }
  if(totals.status==='complete'&&!stopped()){
    if(freshForReview.length)onNewForReview(freshForReview);
    reviewAcknowledged.clear();
  }
  onProgress({...totals});
  return totals;
}
export async function toNotes(chat){
  if(!chat.messages.length)return [];
  const marker=chat.archived?'已归档':'未标注归档';
  const originalTitle=cpSlice(String(chat.title).trim()||'未命名聊天',95);
  const title=cpSlice(originalTitle.replace(/[\r\n]+/gu,' '),95);
  const key=await shortHash(archiveIdentity(chat));
  const header='来源：'+chat.provider+' · '+marker+'\n分支核对：'+(chat.branchKnown===false?'未知':'已核对')+(chat.created?'\n创建时间（UTC）：'+chat.created:'')+'\n原始标题：'+title+'\n\n';
  const parts=[];let current='', index=[], indexLength=0;
  const flush=()=>{
    if(!index.length)return;
    parts.push(ARCHIVE_V2+'\n'+JSON.stringify(index)+'\n'+header+current);
    current='';index=[];indexLength=0;
  };
  for(const m of chat.messages){
    const count=Math.min(999,Math.max(0,Math.trunc(m.attachmentCount)||0));
    let raw=m.text,left=false;
    if(!raw&&!count)continue;
    do{
      const meta=[m.role,m.time||'',m.branch,count,0,left,false];
      const hints=array(m.attachments).slice(0,Math.min(count,20)).map(attachmentHint);
      if(hints.some(Boolean))meta.push(hints);
      const prefix=archivePrefix(meta),suffix=archiveSuffix(count);
      const max=DOC_MAX-header.length-ARCHIVE_V2.length-prefix.length-suffix.length-JSON.stringify(meta).length-16;
      let cut=Math.min(max,raw.length);
      if(cut<raw.length){
        if(/[\uD800-\uDBFF]/u.test(raw[cut-1])||(raw[cut-1]==='\r'&&raw[cut]==='\n'))cut--;
        const boundary=Math.max(raw.lastIndexOf('\n',cut-1),raw.lastIndexOf('\r',cut-1))+1;
        if(boundary>cut*0.67&&!(raw[boundary-1]==='\r'&&raw[boundary]==='\n'))cut=boundary;
      }
      meta[4]=cut;meta[6]=cut<raw.length;
      const chunk=prefix+raw.slice(0,cut)+suffix;
      const added=JSON.stringify(meta).length+1;
      if(current.length+chunk.length+indexLength+added+ARCHIVE_V2.length+header.length+4>DOC_MAX||index.length===400)flush();
      current+=chunk;index.push(meta);indexLength+=added;
      raw=raw.slice(cut);
      if(meta[6])flush(); // Continuations are separate source parts.
      left=true;
    }while(raw.length);
  }
  flush();
  return parts.map((body,i)=>({source:'archive-'+key+'-'+(i+1),
    title:('['+chat.provider+(chat.archived?'·归档':'')+'] '+title+(parts.length>1?' '+(i+1)+'/'+parts.length:'')).slice(0,120).replace(/[\uD800-\uDBFF]$/u,''),body,raw_only:true}));
}

// Copy mode never unlocks heuristic matches. Only whole, independently
// selected messages from the known current branch are included.
export function previewArchiveCopy(chat){
  const counts={flagged:0,notCurrent:0,tooLong:0,empty:0,overLimit:0},choices=[];
  for(const [index,m] of chat.messages.entries()){
    if(!chat.branchKnown||m.branch!==false||!['user','assistant'].includes(m.role)){counts.notCurrent++;continue;}
    if(typeof m.text!=='string'||!m.text.trim()){counts.empty++;continue;}
    if(archiveSensitiveHints({messages:[m]}).codes.length){counts.flagged++;continue;}
    if(m.text.length>1000||m.text.includes('\0')){counts.tooLong++;continue;}
    if(choices.length>=40){counts.overLimit++;continue;}
    choices.push({index,role:m.role,time:m.time,text:m.text});
  }
  return {choices,counts,totalMessages:chat.messages.length};
}
export function selectedArchiveCopy(chat,indexes){
  if(!Array.isArray(indexes)||indexes.length<1||indexes.length>8||new Set(indexes).size!==indexes.length)
    fail('请单独核对并勾选 1 至 8 条消息。');
  const p=previewArchiveCopy(chat),pick=new Set(indexes);
  const entries=p.choices.filter(x=>pick.has(x.index)).map(({role,time,text})=>({role,time,text}));
  if(entries.length!==indexes.length)fail('所选消息不可添加到节选副本。');
  return normalizeArchiveCopy({provider:chat.provider,archived:chat.archived===true,totalMessages:p.totalMessages,entries});
}
