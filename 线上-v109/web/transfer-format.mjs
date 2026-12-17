export const TRANSFER_KEY='~transfer-';
export const transferKey=(prior,source)=>TRANSFER_KEY+prior+'-'+source;
export const transferSource=r=>r&&typeof r.source_key==='string'&&!r.source_key.startsWith('~')&&!r.source_key.startsWith('archive-');
const natural=n=>Number.isSafeInteger(n)&&n>0;
const lineText=(r,n)=>natural(n)?r?.body.split(/\r\n|\r|\n/u)[n-1]:undefined;
export function transferPair(d,old,now){
  if(!transferSource(old)||!transferSource(now)||old.source_key!==now.source_key||old.rev>=now.rev||
    old.id!==d.priorSource||now.id!==d.source)return null;
  const prior=lineText(old,d.priorLine), current=lineText(now,d.line);
  if(!prior?.trim()||!current?.trim()||prior.trim().normalize('NFKC')===current.trim().normalize('NFKC')||
    prior.length>1200||current.length>1200)return null;
  return {prior,current};
}
export function transferQuestion(q,pair){
  if(typeof q!=='string'||q!==q.trim()||q.length<8||q.length>240||/[\u0000\r\n]/u.test(q))return false;
  const normalize=t=>t.trim().normalize('NFKC').toLowerCase();
  const normalized=normalize(q);
  return ![pair.prior,pair.current].some(s=>normalize(s).length>=5&&normalized.includes(normalize(s)));
}
export function consistentCompletedTransfer(d,row,old,now){
  const pair=d?transferPair(d,old,now):null;
  return Object.keys(d??{}).sort().join(',')==='applied,explained,line,priorLine,priorSource,question,source,state'&&
    !!pair&&transferQuestion(d.question,pair)&&d.state==='scored'&&typeof d.applied==='boolean'&&typeof d.explained==='boolean'&&
    row.rev===1&&row.title==='证据迁移练习'&&row.source_key===transferKey(d.priorSource,d.source)&&row.facts.length===0;
}
