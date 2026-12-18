// The index is written once by the exporter, outside message text. Body text is never parsed as metadata.
export const ARCHIVE_V2='聊天档案 v2 · 角色由导出索引标记';
export const archivePrefix=([role,time,branch,,,left])=>'['+(time||'时间未记录')+'] '+(role==='user'?'我':'助手')+
  (branch===null?'（分支未知）':branch?'（其他分支）':'')+(left?'（续）':'')+'：\n';
export const archiveSuffix=(count)=>count?'\n[附有 '+count+' 个非文本内容，未导入文件本体]\n\n':'\n\n';
const archiveBreaks=s=>s.split(/\r\n|\r|\n/u);
// Save a basename and verifiable properties only. Never retain asset URLs,
// provider IDs, paths or payloads as attachment identifiers.
export function attachmentHint(value){
  if(!value||typeof value!=='object')return null;
  const raw=value.name??value.filename??value.file_name;
  const name=typeof raw==='string'&&!/[:?#\p{Cc}\p{Cf}]/u.test(raw)?raw.split(/[\\/]/u).at(-1).normalize('NFC').trim():'';
  const size=value.size??value.size_bytes;
  const sha=value.sha256;
  const clean=name&&name.length<=115&&!archiveSensitiveHints({title:name,messages:[]}).codes.length?name:null;
  const hash=typeof sha==='string'&&/^[a-f0-9]{64}$/iu.test(sha)?sha.toLowerCase():null;
  if(!clean&&!hash)return null;
  return {name:clean,size:Number.isSafeInteger(size)&&size>0?size:null,sha256:hash};
}

export function archiveRecords(body){
  if(!body.startsWith(ARCHIVE_V2+'\n'))return null;
  const indexEnd=body.indexOf('\n',ARCHIVE_V2.length+1), headerEnd=body.indexOf('\n\n',indexEnd+1);
  if(indexEnd<0||headerEnd<0)return null;
  let index;
  try{index=JSON.parse(body.slice(ARCHIVE_V2.length+1,indexEnd));}catch{return null;}
  const header=body.slice(indexEnd+1,headerEnd).split('\n');
  const known=header[1]==='分支核对：已核对';
  if(!/^来源：(ChatGPT|Dot) · (已归档|未标注归档)$/u.test(header[0])||
    (!known&&header[1]!=='分支核对：未知')||header.length<3||header.length>4||
    !header.at(-1).startsWith('原始标题：')||
    (header.length===4&&!header[2].startsWith('创建时间（UTC）：'))||
    !Array.isArray(index)||!index.length||index.length>400)return null;
  let pos=headerEnd+2, nextLine=archiveBreaks(body.slice(0,pos)).length;
  const out=[];
  for(const entry of index){
    if(!Array.isArray(entry)||![7,8].includes(entry.length))return null;
    const [author,time,branch,count,len,left,right,hints]=entry;
    if(entry.length===8&&(!Array.isArray(hints)||!hints.length||hints.length>Math.min(count,20)||
       hints.some(h=>h!==null&&JSON.stringify(attachmentHint(h))!==JSON.stringify(h))))return null;
    if(!['user','assistant'].includes(author)||typeof time!=='string'||
      (time!==''&&!/^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(time))||
      (known?(branch!==false&&branch!==true):branch!==null)||
      !Number.isSafeInteger(count)||count<0||count>999||
      !Number.isSafeInteger(len)||len<0||(!len&&!count)||typeof left!=='boolean'||typeof right!=='boolean'||
      (left&&out.length!==0)||(right&&entry!==index.at(-1)))return null;
    const prefix=archivePrefix(entry),suffix=archiveSuffix(count);
    const start=pos+prefix.length,end=start+len, next=end+suffix.length;
    if(next>body.length||!body.startsWith(prefix,pos)||!body.startsWith(suffix,end))return null;
    const text=body.slice(start,end);
    out.push({author,time:time||'时间未记录',branch:branch===null?'unknown':branch?'alternate':'selected',
      ...(count?{attachmentCount:count,attachments:hints??[]}:{}),attachmentCoverage:count?'omitted':'unknown',text,line:nextLine+1,split:left||right});
    nextLine+=archiveBreaks(body.slice(pos,next)).length-1;
    pos=next;
  }
  return pos===body.length?out:null;
}

// Span offsets are UTF-16 code units, half-open and relative to a single physical source line.
export function exactQuoteSpan(text,span){
  if(typeof text!=='string'||!span||!Number.isSafeInteger(span.start)||!Number.isSafeInteger(span.end)||
    span.start<0||span.end<=span.start||span.end>text.length||
    /[\uDC00-\uDFFF]/u.test(text[span.start])||
    /[\uD800-\uDBFF]/u.test(text[span.end-1]))return null;
  const quote=text.slice(span.start,span.end);
  return quote.trim()?quote:null;
}

// Client-side conservative hints. Never return a matched value or store an inspection result.
const hintRules=[
  ['private_key',/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u],
  ['token',/\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{18,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{18,}|xox[bpars]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/u],
  ['token',/\b(?:authorization[ \t]*:[ \t]*bearer[ \t]+[A-Za-z0-9._~+\/-]{12,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/iu],
  ['password',/(?:\b(?:password|passwd|pwd|client_secret|api_key|access_token)\b|密码|口令|密钥)["']?[ \t]*[:：=][ \t]*["']?[^\s"'<>]{4,}/iu],
  ['password',/\b(?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s:@/]{1,100}:[^\s@/]{3,160}@/iu]
];
export function archiveSensitiveHints(chat){
  const title=String(chat.title??''), codes=new Set();
  const titleFlagged=hintRules.some(([,rule])=>rule.test(title));
  for(const [code,rule] of hintRules)if(!codes.has(code)&&
    (rule.test(title)||chat.messages.some(m=>rule.test(m.text))))codes.add(code);
  return {codes:[...codes],titleFlagged};
}
