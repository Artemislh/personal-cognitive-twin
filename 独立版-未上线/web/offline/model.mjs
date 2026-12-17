import {inspectBackup} from '../backup-validation.mjs';
import {exactQuoteSpan} from '../archive-format.mjs';
import {reconcileSnapshot} from './reconcile.mjs';
const fold=s=>s.trim().toLowerCase();
const userSource=r=>r&&(!r.source_key.startsWith('~')||r.source_key.startsWith('~dialogue-'));
const bodyLines=s=>s.split(/\r\n|\r|\n/u);
export async function openOfflineBackup(blob,cryptoAPI=globalThis.crypto){
  if(!blob||!Number.isSafeInteger(blob.size)||blob.size<1||blob.size>100*1024*1024)throw Error('请选择不超过 100 MB 的备份 JSON。');
  let data;
  try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await blob.arrayBuffer()));}
  catch{throw Error('备份 JSON 无法读取。');}
  if(data?.version===2&&!cryptoAPI?.subtle)throw Error('此浏览器无法校验快照。请换支持本机校验的浏览器，或使用下载的恢复工具。');
  const summary=await inspectBackup(data,cryptoAPI);
  const map=new Map(data.records.map(r=>[r.id,r])), latest=new Map();
  const ordered=data.records.slice().sort((a,b)=>b.id-a.id);
  for(const r of ordered)if(!latest.has(r.source_key)||latest.get(r.source_key).rev<r.rev)latest.set(r.source_key,r);
  const sources=ordered.filter(userSource);
  const activeIds=new Set([...latest.values()].map(r=>r.id));
  function search(query,history=false){
    const term=fold(String(query??'')).slice(0,100),items=[];
    let scans=0,units=0,limited=false;
    for(const r of sources){
      const current=activeIds.has(r.id);
      if(!history&&!current)continue;
      if(++scans>600||(units+=r.body.length)>1800000){limited=true;break;}
      const inTitle=term&&fold(r.title).includes(term);
      const ls=bodyLines(r.body);
      const at=term?ls.findIndex(line=>line.toLowerCase().includes(term)):-1;
      if(term&&!inTitle&&at<0)continue;
      if(items.length===30){limited=true;break;}
      const excerpt=at>=0?ls[at].slice(0,230):null;
      items.push({id:r.id,title:r.title,rev:r.rev,current,line:at<0?null:at+1,excerpt});
    }
    return {items,limited};
  }
  function graph(query,history=false){
    const term=fold(String(query??'')).slice(0,100),edges=[];
    let scans=0,limited=false;
    outer:for(const r of ordered){
      const current=activeIds.has(r.id);
      if(!current&&!history)continue;
      for(const e of r.facts){
        if(++scans>1600){limited=true;break outer;}
        if(term&&!fold(e.subject+' '+e.relation+' '+e.object).includes(term))continue;
        if(edges.length===25){limited=true;break outer;}
        edges.push({subject:e.subject,relation:e.relation,object:e.object,source:e.source??r.id,
          line:e.line_no,span:e.span,current,authority:r.source_key.startsWith('~memory-')?'approved':'material'});
      }
    }
    return {edges,limited};
  }
  function source(id,line,span){
    const r=map.get(id);
    if(!userSource(r))return null;
    const raw=Number.isSafeInteger(line)?bodyLines(r.body)[line-1]:undefined;
    return {id,title:r.title,rev:r.rev,body:r.body,current:activeIds.has(r.id),
      line:raw===undefined?null:line,lineText:raw??null,spanQuote:exactQuoteSpan(raw,span)};
  }
  const compareArchive=files=>reconcileSnapshot(files,latest,ordered);
  return {summary,search,graph,source,compareArchive};
}
