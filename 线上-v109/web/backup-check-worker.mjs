import {inspectBackup} from './backup-validation.mjs';
import {compareRecoverySnapshots} from './backup-restore-plan.mjs';
async function readBackup(file,limit=100){
  if(!file||!Number.isSafeInteger(file.size)||file.size<1||file.size>limit*1024*1024)throw Error('请选择非空的备份 JSON（不超过 '+limit+' MB）。');
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()));}
  catch{throw Error('无法读取备份 JSON，请检查文件是否完整。');}
}
self.onmessage=async ({data})=>{
  try{
    if(data?.op==='compare'){
      let source,target;
      try{source=await readBackup(data.source,25);}catch(e){throw Error('待恢复备份：'+e.message);}
      try{target=await readBackup(data.target,25);}catch(e){throw Error('目标备份：'+e.message);}
      self.postMessage({comparison:await compareRecoverySnapshots(source,target)});
    }else self.postMessage({summary:await inspectBackup(await readBackup(data))});
  }catch(e){self.postMessage({error:e?.message??'无法校验备份。'});}
};
