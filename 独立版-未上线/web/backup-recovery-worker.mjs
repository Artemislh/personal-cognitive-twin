import {inspectBackup} from './backup-validation.mjs';
import {archiveSensitiveHints} from './archive-format.mjs';
import {recoveryOrdinaryKey,normalizeRecovery,recoveryCanonical,recoveryCompareInput} from './backup-recovery-format.mjs';
let state=null;
const localHash=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),v=>v.toString(16).padStart(2,'0')).join('');
function checkEligible(r){
  let entry;try{entry=normalizeRecovery({originalKey:r.source_key,originalRev:r.rev,title:r.title,body:r.body});}
  catch{return null;}
  return archiveSensitiveHints({title:r.title,messages:[{text:r.source_key},{text:r.body}]}).codes.length?null:entry;
}
self.onmessage=async ({data})=>{
  const {op,ticket,file,query,id}=data??{};
  if(!Number.isSafeInteger(ticket))return;
  try{
    if(op==='open'){
      state=null;
      if(!file||!Number.isSafeInteger(file.size)||file.size<1||file.size>25*1024*1024)throw Error('单条恢复需选择 25 MB 以内的 JSON；更大的备份可用本地恢复工具。');
      let input;try{input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()));}
      catch{throw Error('无法读取完整的备份 JSON。');}
      const summary=await inspectBackup(input);
      if(summary.checksum!=='verified')throw Error('单条网页恢复需要带校验码的新版备份；旧版请用本地工具。');
      const latest=new Map();
      for(const r of input.records)if(recoveryOrdinaryKey(r.source_key)&&(!latest.has(r.source_key)||latest.get(r.source_key).rev<r.rev))
        latest.set(r.source_key,r);
      const eligible=new Map();let skipped=0;
      for(const r of [...latest.values()].sort((a,b)=>b.id-a.id)){
        const entry=checkEligible(r);
        if(entry)eligible.set(r.id,{entry,facts:r.facts});else skipped++;
      }
      state={eligible};self.postMessage({ticket,ready:{eligible:eligible.size,skipped,capturedAt:summary.capturedAt}});
      return;
    }
    if(!state)throw Error('请先在本机检查备份。');
    if(op==='search'){
      const q=String(query??'').trim().toLowerCase().slice(0,120),matches=[];
      for(const [id,{entry:row}] of state.eligible){
        if(q&&!row.title.toLowerCase().includes(q)&&String(id)!==q)continue;
        if(matches.length===60){self.postMessage({ticket,matches,limited:true});return;}
        matches.push({id,title:row.title,rev:row.originalRev});
      }
      self.postMessage({ticket,matches});return;
    }
    if(op==='preview'&&Number.isSafeInteger(id)&&state.eligible.has(id)){
      const {entry}=state.eligible.get(id);
      const digest=await localHash(recoveryCanonical(entry));
      self.postMessage({ticket,preview:{entry,digest}});return;
    }
    if(op==='compare'&&Number.isSafeInteger(id)&&state.eligible.has(id)){
      const {entry,facts}=state.eligible.get(id);
      const nonce=crypto.randomUUID();
      const content=await localHash(JSON.stringify([entry.title,entry.body,facts]));
      const key=await localHash(recoveryCompareInput(nonce,'key',entry.originalKey));
      const version=await localHash(recoveryCompareInput(nonce,'content',content));
      self.postMessage({ticket,comparison:{nonce,key,version}});return;
    }
    throw Error('没有选到可恢复的资料。');
  }catch(e){self.postMessage({ticket,error:e?.message??'无法核对备份。'});}
};
