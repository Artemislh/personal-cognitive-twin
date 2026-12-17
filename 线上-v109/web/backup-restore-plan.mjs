import {inspectBackup} from './backup-validation.mjs';

const byVersion=(key,rev)=>JSON.stringify([key,rev]);
const comparable=r=>JSON.stringify([r.id,r.source_key,r.rev,r.title,r.body,r.created_at,r.facts]);

// Compare two independently validated snapshots. Never infer that a
// historical ID can be remapped or that running a merge would be safe.
export async function compareRecoverySnapshots(source,destination,cryptoAPI=crypto){
  let baseline,target;
  try{baseline=await inspectBackup(source,cryptoAPI);}catch(e){throw Error('待恢复备份：'+e.message);}
  try{target=await inspectBackup(destination,cryptoAPI);}catch(e){throw Error('目标备份：'+e.message);}
  const targetIDs=new Map(destination.records.map(row=>[row.id,row]));
  const targetSlots=new Map(destination.records.map(row=>[byVersion(row.source_key,row.rev),row]));
  const countBySource=new Map();
  for(const row of destination.records)countBySource.set(row.source_key,1+(countBySource.get(row.source_key)??0));
  const versionStatus=new Map(),groups=new Map();
  for(const row of source.records){
    const idMatch=targetIDs.get(row.id),slotMatch=targetSlots.get(byVersion(row.source_key,row.rev));
    const exact=!!slotMatch&&comparable(slotMatch)===comparable(row);
    const kind=exact?'exact':idMatch||slotMatch?'conflict':'missing';
    versionStatus.set(row.id,kind);
    const group=groups.get(row.source_key)??{total:0,exact:0,conflict:0};
    group.total++;if(exact)group.exact++;else if(kind==='conflict')group.conflict++;
    groups.set(row.source_key,group);
  }
  const histories={exact:0,missing:0,different:0,conflict:0,targetOnly:0};
  for(const [key,group] of groups){
    const targetCount=countBySource.get(key)??0;
    const kind=group.conflict?'conflict':!targetCount?'missing':
      group.total===group.exact&&targetCount===group.total?'exact':'different';
    histories[kind]++;
  }
  for(const key of countBySource.keys())if(!groups.has(key))histories.targetOnly++;
  const evidence={exact:0,missing:0,conflict:0};
  for(const row of source.records)for(const fact of row.facts){
    const entry=versionStatus.get(row.id),anchor=versionStatus.get(fact.source??row.id);
    evidence[entry==='conflict'||anchor==='conflict'?'conflict':entry==='exact'&&anchor==='exact'?'exact':'missing']++;
  }
  const describe=s=>({capturedAt:s.capturedAt,checksum:s.checksum,rows:s.stats.rows,unattributed:s.stats.unattributedMemoryVersions});
  return {source:describe(baseline),target:describe(target),histories,evidence};
}
