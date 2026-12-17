export const WIKI_PREFIX='~wiki-';
export const wikiId=id=>typeof id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id);
export const wikiSourceKey=k=>typeof k==='string'&&k.length<=100&&k.length>0&&(!k.startsWith('~')||k.startsWith('~dialogue-'));
export const wikiPositive=n=>Number.isSafeInteger(n)&&n>0;
export const wikiSensitive=s=>/(?:\b(?:sk-|gh[pousr]_|xox[baprs]-|AIza)[\w-]{12,}|\b(?:Bearer)\s+[\w.+/-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_ -]?key|密码|password|secret|token|密钥)\s*[:=：]\s*\S+)/iu.test(s);
export const wikiLabel=s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=100&&!/[\p{Cc}\p{Cf}]/u.test(s)&&!wikiSensitive(s);
export function readWikiRecord(body){
  try{
    const p=JSON.parse(body);
    if(!p||Object.keys(p).length!==5||p.v!==1||!['draft','confirmed','withdrawn'].includes(p.state)||!wikiLabel(p.title)||
      !Array.isArray(p.refs)||!p.refs.length||p.refs.length>8||!Array.isArray(p.links)||p.links.length>5||
      p.links.some(k=>!wikiId(k))||new Set(p.links).size!==p.links.length)return null;
    for(const r of p.refs)if(!r||Object.keys(r).length!==5||!wikiSourceKey(r.key)||!wikiPositive(r.rev)||
      (r.key.startsWith('~dialogue-')&&r.rev!==1)||!wikiPositive(r.from)||!wikiPositive(r.to)||r.to<r.from||
      r.to-r.from>7||typeof r.hash!=='string'||!/^[a-f0-9]{64}$/u.test(r.hash))return null;
    if(new Set(p.refs.map(r=>JSON.stringify([r.key,r.rev,r.from,r.to]))).size!==p.refs.length)return null;
    return p;
  }catch{return null;}
}
