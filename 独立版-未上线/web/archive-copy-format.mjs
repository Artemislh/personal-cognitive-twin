// Archive copies intentionally use no original chat ID or title. The same
// selected contents produce the same copy; they never override an original.
export const ARCHIVE_COPY_KEY='archive-copy-';
export const ARCHIVE_COPY_V1='聊天节选副本 v1 · 未勾选的消息未上传';
export const ARCHIVE_COPY_TITLE='[聊天节选副本] 不完整，仅供查看';
const COPY_TIMES=/^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
export function normalizeArchiveCopy(p){
  if(!['ChatGPT','Dot'].includes(p?.provider)||typeof p.archived!=='boolean'||
    !Number.isSafeInteger(p.totalMessages)||p.totalMessages<1||p.totalMessages>1000000||
    !Array.isArray(p.entries)||p.entries.length<1||p.entries.length>8||p.entries.length>p.totalMessages)
    throw Error('聊天节选格式或范围无效。');
  const entries=p.entries.map(m=>{
    if(!['assistant','user'].includes(m?.role)||typeof m.text!=='string'||!m.text.trim()||m.text.length>1000||
       /\u0000/u.test(m.text)||typeof m.time!=='string'||m.time!==''&&(!COPY_TIMES.test(m.time)||!Number.isFinite(Date.parse(m.time))))
      throw Error('节选的消息内容、角色或时间格式无效。');
    return {role:m.role,time:m.time,text:m.text};
  });
  return {provider:p.provider,archived:p.archived,totalMessages:p.totalMessages,entries};
}
export function packArchiveCopy(p){return ARCHIVE_COPY_V1+'\n'+JSON.stringify(normalizeArchiveCopy(p));}
export function readArchiveCopy(body){
  if(typeof body!=='string'||!body.startsWith(ARCHIVE_COPY_V1+'\n'))return null;
  try{
    const data=normalizeArchiveCopy(JSON.parse(body.slice(ARCHIVE_COPY_V1.length+1)));
    return packArchiveCopy(data)===body?data:null;
  }catch{return null;}
}
