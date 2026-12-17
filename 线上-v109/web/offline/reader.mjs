import {openOfflineBackup} from './model.mjs';
const $=id=>document.getElementById(id);
let view=null,request=0,comparison=0;
function el(name,value){
  const node=document.createElement(name);
  if(value!==undefined)node.textContent=value;
  return node;
}
const formatDate=s=>s?new Date(s).toLocaleString('zh-CN'):'未知';
function clear(){
  request++;view=null;clearComparison();$('offline-archives').value='';$('offline-results').replaceChildren();$('offline-source').replaceChildren();
  $('offline-query').value='';$('offline-data').hidden=true;$('offline-status').textContent='尚未读取备份。';
}
function clearComparison(){
  comparison++;$('offline-coverage').replaceChildren();$('offline-reconcile').disabled=false;
}
$('offline-archives').addEventListener('change',clearComparison);
$('offline-reconcile').addEventListener('click',async()=>{
  const opened=view, files=Array.from($('offline-archives').files??[]);
  if(!opened)return;
  const current=++comparison,area=$('offline-coverage');
  $('offline-reconcile').disabled=true;
  area.replaceChildren(el('p','正在本机对照精确版本…'));
  try{
    const r=await opened.compareArchive(files);
    if(current!==comparison)return;
    const list=el('ul'),t=r.totals,a=r.archived,i=r.input;
    for(const [key,label] of [['current','全部分卷匹配当前快照'],['historical','全部找到，但至少一卷只匹配历史版本'],
      ['partial','部分匹配或快照另有分卷'],['missing','没有找到对应来源'],['mismatch','对应来源存在，但内容不匹配'],
      ['unknownBranch','当前分支未知'],['noIdentity','缺聊天编号'],['unreadable','内容无法核对']]){
      list.append(el('li',label+'：'+t[key]+' 段（其中标为归档 '+a[key]+' 段）'));
    }
    area.replaceChildren(el('p','只代表快照中匹配的所选聊天文本，不代表整个账号或当前线上状态。节选副本、原附件和未选择的文件不计入。'),
      list,
      el('p','分卷：当前精确匹配 '+r.parts.current+' · 历史精确匹配 '+r.parts.historical+' · 缺失 '+r.parts.missing+' · 同编号不同内容 '+r.parts.mismatch+' · 快照额外分卷 '+r.parts.snapshotExtra+'。'),
      el('p','读取 '+i.readParts+' 个聊天 JSON；无法读取文件 '+i.failedFiles+'、分卷 '+i.failedParts+'、条目 '+i.unreadable+'。冲突聊天 '+i.conflicting+'，重复条目 '+i.duplicates+'，无可读消息条目 '+i.empty+'。'));
  }catch(e){
    if(current===comparison)area.replaceChildren(el('p',e?.message??'未能核对。'));
  }finally{if(current===comparison)$('offline-reconcile').disabled=false;}
});
function pointer(label,id,line,span){
  const button=el('button',label);button.type='button';button.addEventListener('click',()=>showSource(id,line,span));return button;
}
function showSource(id,line,span){
  const panel=$('offline-source'),s=view?.source(id,line,span);
  if(!s){panel.replaceChildren(el('p','备份中找不到该原文。'));return;}
  panel.replaceChildren(el('h2',s.title+' · v'+s.rev+(s.current?'':'（历史版本）')));
  if(s.line!==null){
    const focussed=el('p','第 '+s.line+' 行：');
    if(s.spanQuote!==null){
      focussed.append(el('span',s.lineText.slice(0,span.start)),el('mark',s.spanQuote),el('span',s.lineText.slice(span.end)));
    }else focussed.append(el('span',s.lineText));
    panel.append(focussed);
  }
  panel.append(el('pre',s.body));
  panel.scrollIntoView?.({block:'nearest'});
}
function node(name,x,y,value){
  const s=document.createElementNS('http://www.w3.org/2000/svg',name);
  if(name==='text'){s.setAttribute('x',x);s.setAttribute('y',y);}if(value)s.textContent=value;
  return s;
}
function miniGraph(edges){
  const shown=edges.slice(0,8),svg=node('svg');
  svg.setAttribute('viewBox','0 0 720 '+(shown.length*40+16));svg.setAttribute('role','img');svg.setAttribute('aria-label','备份关系简图');
  for(const [i,e] of shown.entries()){
    const y=26+i*40,line=node('line');
    for(const [k,v] of Object.entries({x1:225,y1:y-5,x2:505,y2:y-5,stroke:'#becbdc','stroke-width':'2'}))line.setAttribute(k,v);
    svg.append(line,node('text',12,y,e.subject.slice(0,14)),node('text',265,y,'→ '+e.relation.slice(0,12)+' →'),node('text',515,y,e.object.slice(0,14)));
  }
  return svg;
}
function showResults(){
  if(!view)return;
  const area=$('offline-results'),q=$('offline-query').value,history=$('offline-history').checked;
  $('offline-source').replaceChildren();
  if($('offline-mode').value==='graph'){
    const {edges,limited}=view.graph(q,history);
    area.replaceChildren(el('h2','快照中的关系'),el('p',limited?'仅显示本次查询前 25 条关系，或达扫描上限。':'已确认记忆和普通资料关系分别标记。'));
    if(edges.length)area.append(miniGraph(edges));
    for(const e of edges){
      const row=el('p',e.subject+' → '+e.relation+' → '+e.object+' · '+(e.authority==='approved'?'当时已确认':'资料关系，不是用户决定')+
        (e.current?'':' · 历史版本')+' ');
      row.append(pointer('核对原文',e.source,e.line,e.span));area.append(row);
    }
    if(!edges.length)area.append(el('p','没有匹配的关系。'));
  }else{
    const {items,limited}=view.search(q,history);
    area.replaceChildren(el('h2','备份原文'));
    if(limited)area.append(el('p','结果或扫描范围已达上限，可输入更具体的词。'));
    for(const s of items){
      const row=el('article');
      row.append(pointer(s.title+' · v'+s.rev+(s.current?'':'（历史）'),s.id,s.line));
      if(s.excerpt!==null)row.append(el('p',s.excerpt));
      area.append(row);
    }
    if(!items.length)area.append(el('p','没有找到原文。'));
  }
}
$('offline-search').addEventListener('submit',ev=>{ev.preventDefault();showResults();});
for(const id of ['offline-mode','offline-history'])$(id).addEventListener('change',showResults);
$('offline-clear').addEventListener('click',()=>{clear();$('offline-file').value='';});
$('offline-file').addEventListener('change',async()=>{
  const file=$('offline-file').files?.[0];clear();
  if(!file)return;
  const thisRequest=request;$('offline-status').textContent='正在本机校验…';
  try{
    const opened=await openOfflineBackup(file);
    if(thisRequest!==request)return;
    view=opened;
    const {summary}=opened;
    $('offline-status').textContent=(summary.checksum==='verified'?'快照校验通过':'旧版快照：只有结构校验，无校验码')+
      ' · 导出时间：'+formatDate(summary.capturedAt)+' · '+summary.stats.sources+' 个原文来源。只代表导出时的状态。'+
      (summary.restore.blocked?' 有 '+summary.stats.unattributedMemoryVersions+' 条旧档案记忆版本缺少可核实的说话人，不能整库恢复。':'');
    $('offline-data').hidden=false;
    showResults();
  }catch(e){if(thisRequest===request)$('offline-status').textContent=e?.message??'不能读取此备份。';}
});
