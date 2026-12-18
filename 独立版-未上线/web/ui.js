import { archiveSensitiveHints, localArchivePreview, uploadSelectedArchive, previewArchiveCopy, selectedArchiveCopy } from '/archive.js';
'use strict';
const $ = id => document.getElementById(id);
const personalMode=document.body?.dataset?.personal==='true';
// Navigation switches views without discarding drafts or ongoing work in other views.
const panes=Array.from(document.querySelectorAll?.('#workspace > [data-pane]')??[]);
const navLinks=Array.from(document.querySelectorAll?.('#app-nav a[href^="#"], .mobile-settings[href^="#"]')??[]);
const viewHome={dialogue:'agent',library:'reference-library',graph:'knowledge-graph',memory:'memory',import:'import-center',settings:'settings'};
const paneFor=target=>target?.closest?.('#workspace > [data-pane]');
const targetFor=hash=>{try{return $(decodeURIComponent(hash.slice(1)));}catch{return null;}};
function revealWorkbench(target, {scroll=false,focus=false}={}){
  const previous=panes.find(p=>!p.hidden);
  const pane=paneFor(target)??paneFor($('agent'))??$('reference-library');
  const view=pane.dataset.pane;
  const home=!target||target.id===viewHome[view];
  if(view==='settings'&&previous!==pane)
    $('leave-settings').href='#'+(viewHome[previous?.dataset.pane]??'agent');
  // List filters and drafts are kept; a reader from another page must not change the landing layout.
  if(previous?.dataset.pane==='library'&&(previous!==pane||home&&scroll)&&!$('source-detail').hidden)
    dismissLibraryProof(false);
  if(previous?.dataset.pane==='graph'&&(previous!==pane||home&&scroll)&&!$('archive-map-source').hidden){
    requestId++;clearArchiveSelection();
  }
  $('current-workspace').textContent={dialogue:'对话',library:'资料库',graph:'知识图谱',memory:'记忆与复习',import:'导入资料',settings:'设置'}[view]??'工作区';
  if(view!=='dialogue'&&$('dialogue-proof').hidden===false)queueMicrotask(()=>dismissDialogueProof(false));
  for(const view of panes)view.hidden=view!==pane;
  const groups=Array.from(pane.querySelectorAll(':scope > [data-section]'));
  const picked=groups.find(group=>group.contains(target))??groups[0];
  for(const group of groups)group.hidden=group!==picked;
  for(const link of pane.querySelectorAll('[data-section-nav] a')){
    if(targetFor(link.hash)===picked)link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  if(picked)window.dispatchEvent(new CustomEvent('twin:section-open',{detail:picked.id}));
  if(view==='graph')queueMicrotask(openArchiveMapIfNeeded);
  if(target?.id==='memory'&&!$('flow-inbox').matches('[aria-pressed=true]')&&
    ![$('flow-timeline'),$('flow-study')].some(b=>b.matches('[aria-pressed=true]')))
    queueMicrotask(()=>{if(!pane.hidden)$('flow-inbox').click();});
  for(const link of navLinks){
    if(paneFor(targetFor(link.hash))===pane||(view==='import'&&link.hash==='#reference-library'))link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  if(target){
    let fold=target.closest?.('details');
    while(fold){fold.open=true;fold=fold.parentElement?.closest('details');}
  }
  if(scroll&&(home||paneFor(target))){
    if(home||target===picked)window.scrollTo({top:0,left:0,behavior:'instant'});
    else target.scrollIntoView({block:'start'});
  }
  if(focus){
    const heading=home?$(pane.getAttribute('aria-labelledby')):
      target?.matches('h2,h3,summary')?target:target?.querySelector('h2,h3,summary')??pane.querySelector('h2');
    if(heading){
      if(!heading.matches('summary'))heading.tabIndex=-1;
      heading.focus({preventScroll:true});
    }
  }
}
function goToWorkbench(id,{focus=false}={}){
  const target=$(id);
  if(!paneFor(target))return;
  if(location.hash!=='#'+id)history.pushState(null,'','#'+id);
  revealWorkbench(target,{scroll:true,focus});
}
if(panes.length&&navLinks.length){
const jumpSearch=()=>{
  goToWorkbench('reference-library');
  $('search-query').focus({preventScroll:true});
};
$('global-search').addEventListener('click',e=>{
  if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
  e.preventDefault();jumpSearch();
});
document.addEventListener('keydown',e=>{
  if(!e.repeat&&!e.defaultPrevented&&(e.metaKey||e.ctrlKey)&&!e.altKey&&e.key.toLowerCase()==='k'){
    e.preventDefault();jumpSearch();
  }
});
revealWorkbench(targetFor(location.hash),{scroll:Boolean(paneFor(targetFor(location.hash)))});
window.addEventListener('hashchange',()=>{
  if(location.hash==='#workspace')return;
  const target=targetFor(location.hash);
  revealWorkbench(target,{scroll:true,focus:true});
});
document.addEventListener('click',e=>{
  const anchor=e.target.closest?.('a[href^="#"]');
  if(!anchor||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.altKey||e.shiftKey)return;
  const target=targetFor(anchor.hash);
  if(!paneFor(target))return;
  e.preventDefault();
  goToWorkbench(target.id,{focus:Boolean(anchor.closest('#app-nav, [data-section-nav], #leave-settings, .mobile-settings, .brand-symbol'))});
});
}
const svg = $('graph'), panel = $('selection');
const ns = 'http://www.w3.org/2000/svg';
let graph = {facts:[],sources:[]}, graphLens=null, graphSequence=0, requestId = 0, refreshId = 0, extractId = 0, reviewedBody = null, reviewDigest = null;
function html(tag, text, klass) {
  const n=document.createElement(tag); n.textContent=text;
  if(klass) n.className=klass;
  return n;
}
function shape(tag, attrs, text) {
  const n=document.createElementNS(ns,tag);
  Object.entries(attrs).forEach(([k,v])=>n.setAttribute(k,v));
  if(text!==undefined) n.textContent=text;
  return n;
}
async function api(path, init) {
  if(init?.method==='POST')init={...init,headers:{...init.headers,'X-Twin-Request':'1'}};
  const r=await fetch(path,init);
  if(!r.headers.get('Content-Type')?.includes('application/json'))throw Error('访问会话已过期，请重新打开知识库。');
  const data=await r.json();
  if(!r.ok) throw Error(data.error || '请求失败');
  return data;
}
function status(msg, error=false) { $('status').textContent=msg; $('status').classList.toggle('error',error); }
let dialogueProofSeq=0,dialogueProofTrigger=null,libraryProofTrigger=null;
function dismissDialogueProof(restore=true){
  const tray=$('dialogue-proof');
  dialogueProofSeq++;tray.hidden=true;$('dialogue-proof-content').replaceChildren();
  const trigger=dialogueProofTrigger;dialogueProofTrigger=null;
  if(trigger){
    trigger.removeAttribute('aria-expanded');
    if(restore&&trigger.isConnected){trigger.focus({preventScroll:true});trigger.scrollIntoView({block:'nearest'});}
  }
}
$('dialogue-proof-close').addEventListener('click',()=>dismissDialogueProof());
$('dialogue-proof-return').addEventListener('click',()=>dismissDialogueProof());
$('dialogue-proof').addEventListener('keydown',e=>{
  if(e.key==='Escape'){e.preventDefault();dismissDialogueProof();}
});
async function openDialogueProof(trigger,id,line,span){
  dismissDialogueProof(false);
  const seq=++dialogueProofSeq,tray=$('dialogue-proof'),out=$('dialogue-proof-content'),title=$('dialogue-proof-title');
  dialogueProofTrigger=trigger;trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','dialogue-proof');
  tray.hidden=false;out.replaceChildren(html('p','正在核对所选原话…','muted'));
  title.focus({preventScroll:true});tray.scrollIntoView({block:'nearest'});
  try{
    const src=await api('/api/source/'+id);
    if(seq!==dialogueProofSeq)return;
    const detail=html('p','资料版本 v'+(src.originalFile?.version??src.rev)+(line?' · 第 '+line+' 行':''),'muted');
    out.replaceChildren(html('h4',src.title),detail);
    const text=line?src.body.split(/\r\n|\n|\r/u)[line-1]:src.dialogue?.user;
    if(typeof text==='string'&&text.length){
      const quote=html('blockquote','','proof-quote');
      if(line&&Number.isInteger(span?.start)&&Number.isInteger(span?.end)&&span.start>=0&&span.end>span.start&&span.end<=text.length)
        quote.append(html('span',text.slice(0,span.start)),html('mark',text.slice(span.start,span.end)),html('span',text.slice(span.end)));
      else quote.textContent=text;
      out.append(quote);
    }else out.append(html('p',line?'没有找到这个行号的原话，不会用其他文字代替。':'此入口没有指定证据行。你可打开完整资料核对。','muted'));
    const full=html('button','在资料库打开完整原文','secondary');full.type='button';
    full.addEventListener('click',()=>void showSource(id,line,span));
    if(src.originalFile)out.append(originalFileActions(src,false,line));
    const refs=src.fileLinks??[],local=refs.filter(r=>r.line===line);
    fileLinkRows(out,src.fileLinkOrigin??src.id,src.originalFile||!local.length?refs:local);
    if(personalMode&&line&&(src.originalFile||src.source_key?.startsWith('document-')||src.dialogue&&src.rev===1)){
      out.append(twinButton('纠正项目归属',()=>{
        const input=$('agent-message');
        if(input.value.trim()){agentStatus('已保留正在写的消息。可以另发「把来源 #'+id+' 归到项目名项目」。');return;}
        const prefix='把来源 #'+id+' 归到';
        input.value=prefix+'项目';
        input.dispatchEvent(new Event('input'));
        dismissDialogueProof(false);input.focus();input.setSelectionRange(prefix.length,prefix.length);
        agentStatus('在“归到”后填入项目名，发送后生效。');
      }));
    }
    out.append(full,html('p','查看原话不会修改记忆。','muted'));
  }catch(e){if(seq===dialogueProofSeq)out.replaceChildren(html('p','未能打开这条来源：'+e.message));}
}
function dismissLibraryProof(restore=true){
  requestId++;
  const out=$('source-detail');out.hidden=true;out.replaceChildren();
  const trigger=libraryProofTrigger;libraryProofTrigger=null;
  if(trigger){
    trigger.removeAttribute('aria-current');
    if(restore&&trigger.isConnected){trigger.focus({preventScroll:true});trigger.scrollIntoView({block:'nearest'});}
  }
}
$('library-proof-close').addEventListener('click',()=>dismissLibraryProof());
$('source-detail').addEventListener('keydown',e=>{
  if(e.key==='Escape'){e.preventDefault();dismissLibraryProof();}
});
function sourceButton(text,id,line,span,graphEvidence) {
  const b=html('button',text,'link'); b.type='button'; b.addEventListener('click',()=>{
    if(b.closest?.('[data-pane="dialogue"]')&&!graphEvidence){void openDialogueProof(b,id,line,span);return;}
    const inGraph=Boolean(b.closest?.('#knowledge-graph'));
    if(b.closest?.('#sources')){
      libraryProofTrigger?.removeAttribute('aria-current');libraryProofTrigger=b;b.setAttribute('aria-current','true');
    }
    const home=b.closest?.('#archive-map-source')?'archive-map-source':null;
    void showSource(id,line,span,graphEvidence,inGraph,home);
  }); return b;
}
// The archive view is a separate read-only projection, not a note/portrait write.
let archiveMapMode='archive', archiveMapDirty=true, archiveMapRequest=0, archiveMapQuery={};
let archiveSelected=null;
const compactArchiveIndex=()=>window.matchMedia?.('(max-width: 760px)').matches??false;
function openArchiveMapIfNeeded(){
  if(archiveMapMode==='archive'&&archiveMapDirty&&paneFor($('knowledge-graph'))?.hidden===false)
    void loadArchiveMap(archiveMapQuery);
}
function setGraphMode(next){
  if(archiveMapMode===next)return;
  archiveMapMode=next;requestId++;
  if(next!=='archive'&&$('archive-map-source').getAttribute('aria-busy')==='true')clearArchiveSelection();
  $('archive-map').hidden=next!=='archive';
  $('confirmed-map').hidden=next==='archive';
  $('confirmed-map').classList.toggle('project-focus',next==='project');
  $('archive-map-mode').setAttribute('aria-pressed',String(next==='archive'));
  $('confirmed-map-mode').setAttribute('aria-pressed',String(next==='confirmed'));
  openArchiveMapIfNeeded();
}
function clearArchiveSelection(){
  if(archiveSelected)archiveSelected.setAttribute('aria-pressed','false');
  archiveSelected=null;
  const proof=$('archive-map-source');
  proof.hidden=true;proof.removeAttribute('aria-busy');proof.replaceChildren();
  const evidence=$('archive-map-evidence');
  if(evidence.parentElement!==$('archive-map-main').parentElement)$('archive-map-main').after(evidence);
  evidence.classList.remove('has-evidence');
  $('archive-map-hint').hidden=false;$('archive-map-back').hidden=true;
}
function placeArchiveEvidence(){
  const evidence=$('archive-map-evidence');
  if(compactArchiveIndex()&&archiveSelected)archiveSelected.closest('li').append(evidence);
  else if(evidence.parentElement!==$('archive-map-main').parentElement)$('archive-map-main').after(evidence);
}
function collapseArchiveIndex(){ $('archive-topic-index').open=false; }
if(panes.length&&$('archive-map-mode')){
  collapseArchiveIndex();
  window.matchMedia?.('(max-width: 760px)').addEventListener?.('change',()=>{
    collapseArchiveIndex();placeArchiveEvidence();
  });
  for(const mode of ['archive','confirmed']){
    $(mode+'-map-mode').addEventListener('click',()=>{
      if(archiveMapMode==='project'){
        graphLens=null;
        window.dispatchEvent(new CustomEvent('twin:project-graph-clear'));
        render();
      }
      setGraphMode(mode);
    });
  }
  $('archive-map-back').addEventListener('click',()=>{const selected=archiveSelected;requestId++;clearArchiveSelection();selected?.focus();});
  $('archive-map-search').addEventListener('submit',e=>{
    e.preventDefault();
    const keyword=$('archive-map-query').value.trim();
    if(keyword.length>=2){
      collapseArchiveIndex();
      void loadArchiveMap({keyword},{focus:'heading'});
    }
  });
  $('archive-map-reset').addEventListener('click',()=>{
    $('archive-map-query').value='';
    void loadArchiveMap({},{focus:'heading'});
  });
}
async function loadArchiveMap(query={}, {focus}={}){
  const seq=++archiveMapRequest;requestId++;
  archiveMapQuery=query;archiveMapDirty=false;
  const state=$('archive-map-status'), coverage=$('archive-map-coverage'), topics=$('archive-map-topics'), result=$('archive-map-results');
  const heading=$('archive-map-title'), emptyIndex=$('archive-topic-empty'), current=$('archive-topic-current');
  const shouldFocus=()=>Boolean(focus&&archiveMapMode==='archive'&&paneFor(heading)?.hidden===false);
  const focusHeading=()=>{
    if(shouldFocus()&&(document.activeElement===document.body||document.activeElement?.closest('#archive-map')))heading.focus();
  };
  state.textContent='正在读取聊天主题…';
  clearArchiveSelection();result.replaceChildren();
  result.setAttribute('aria-busy','true');
  $('archive-map-reset').hidden=!query.keyword;
  try{
    const data=await api('/api/graph/archive-topics',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(query)});
    if(seq!==archiveMapRequest)return;
    topics.replaceChildren();
    emptyIndex.hidden=data.topics?.length>0;
    current.textContent='';
    if(data.paused){
      coverage.textContent='';heading.textContent='聊天主题';
      emptyIndex.textContent='图谱已暂停。';state.textContent='管事人已暂停，暂不整理聊天主题。';focusHeading();return;
    }
    const c=data.coverage, view=data.view;
    heading.textContent=view?.label??'聊天主题';
    current.textContent=query.keyword?'关键词查找':view?.label??'';
    coverage.textContent=c.chats?('已扫描 '+c.chats+' 段对话 · '+c.withUserEvidence+' 段有可核对的用户原话'+
      (c.limited?' · 仅最近 '+c.parts+' 个分块':'')):'';
    emptyIndex.textContent=query.keyword?'当前按关键词查找。返回主题浏览可查看索引。':'暂无可用主题。';
    let activeButton;
    for(const facet of data.topics){
      const b=html('button','','archive-topic');b.type='button';
      b.append(html('span',facet.label),html('span',String(facet.count),'archive-topic-count'));
      b.setAttribute('aria-label',facet.label+'，'+facet.count+' 段对话');
      b.setAttribute('aria-pressed',String(view?.key===facet.key));
      if(view?.key===facet.key)activeButton=b;
      b.addEventListener('click',()=>{
        $('archive-map-query').value='';
        collapseArchiveIndex();
        void loadArchiveMap({topic:facet.key},{focus:'heading'});
      });
      topics.append(b);
    }
    if(!c.chats){
      state.textContent='还没有可用的聊天档案。';
      result.append(Object.assign(html('a','导入 ChatGPT 历史'),{href:'#history-import'}));focusHeading();return;
    }
    if(!view?.total){
      state.textContent=query.keyword?'没找到匹配的用户原话。试试其他关键词。':'暂无自动匹配的主题。可以用关键词查找。';
      focusHeading();return;
    }
    const list=html('ul','','archive-map-branches');
    list.setAttribute('aria-label','提到此主题的对话');
    for(const row of view.conversations){
      const link=html('button',row.title,'archive-map-node');link.type='button';
      link.setAttribute('aria-pressed','false');link.setAttribute('aria-controls','archive-map-source');
      link.append(html('span',row.time==='时间未记录'?'时间未知':row.time.slice(0,10),'archive-map-meta'));
      link.addEventListener('click',()=>{
        if(seq!==archiveMapRequest)return;
        clearArchiveSelection();
        archiveSelected=link;link.setAttribute('aria-pressed','true');
        const proof=$('archive-map-source');
        placeArchiveEvidence();
        $('archive-map-evidence').classList.add('has-evidence');
        $('archive-map-hint').hidden=true;$('archive-map-back').hidden=false;
        proof.hidden=false;proof.setAttribute('aria-busy','true');proof.append(html('p','正在读取所选原话…','muted'));
        void showSource(row.id,row.line,row.span,undefined,true,'archive-map-source');
      });
      const li=html('li','');li.append(link);list.append(li);
    }
    result.append(list);
    const first=(view.page-1)*view.size+1,last=first+view.conversations.length-1;
    state.textContent=view.conversations.length?'共 '+view.total+' 段对话 · 显示 '+first+'–'+last+' 段':'这一页没有结果，请返回上一页。';
    if(view.page>1||last<view.total){
      const ctrl=html('div','','archive-map-pages');
      for(const [label,next,disabled] of [['上一页',view.page-1,view.page===1],['下一页',view.page+1,last>=view.total]]){
        const button=html('button',label,'secondary');button.type='button';button.disabled=disabled;
        button.addEventListener('click',()=>void loadArchiveMap({...query,page:next},{focus:'heading'}));
        ctrl.append(button);
      }
      result.append(ctrl);
    }
    if(focus==='topic'&&activeButton&&shouldFocus()&&document.activeElement===document.body)activeButton.focus();
    else focusHeading();
  }catch(e){
    if(seq!==archiveMapRequest)return;
    state.textContent=e.message;
    const retry=html('button','重新读取聊天主题','secondary');retry.type='button';
    retry.addEventListener('click',()=>void loadArchiveMap(query,{focus:'heading'}));
    result.append(retry);focusHeading();
  }finally{
    if(seq===archiveMapRequest)result.removeAttribute('aria-busy');
  }
}
let confirmedOverview=false;
$('graph-overview').addEventListener('click',()=>{
  confirmedOverview=graphLens?true:!confirmedOverview;graphLens=null;graphSequence++;requestId++;
  $('graph-explore-results').replaceChildren();$('graph-explore-status').textContent='';
  panel.textContent='点击节点或连线查看证据。';render();
});
function firstGraphNeighborhood(facts){
  const choices=new Map();
  for(const r of facts){
    for(const [id,name] of [[r.from,r.subject],[r.to,r.object]]){
      const candidate=choices.get(id);
      if(candidate)candidate.degree++;
      else choices.set(id,{id,name,degree:1});
    }
  }
  let best=null;
  for(const c of choices.values())if(!best||c.degree>best.degree)best=c;
  if(!best)return null;
  return {root:best.id,title:best.name,rows:facts.filter(r=>r.from===best.id||r.to===best.id)};
}
let graphCanvasMode=typeof window.matchMedia!=='function'||!window.matchMedia('(max-width: 760px)').matches;
function setGraphDisplay(canvas){
  graphCanvasMode=canvas;
  $('graphwrap').hidden=!canvas;$('graph-relation-list').hidden=canvas;
  $('graph-show-canvas').setAttribute('aria-pressed',String(canvas));
  $('graph-show-list').setAttribute('aria-pressed',String(!canvas));
}
$('graph-show-canvas').addEventListener('click',()=>setGraphDisplay(true));
$('graph-show-list').addEventListener('click',()=>setGraphDisplay(false));
const graphMemoryLabels=new Map([['considering','考虑中'],['planned','计划'],['preference','偏好'],['decided','已决定']]);
function graphOrigins(rows){
  const states=[...new Set(rows.map(row=>graphMemoryLabels.get(row.memory_state)))];
  if(!states.some(Boolean))return '';
  return states.map(s=>s||'资料关系').join('／');
}
function graphProofButton(row){
  const state=graphMemoryLabels.get(row.memory_state);
  return sourceButton(row.title+' · v'+row.rev+' · 第 '+row.line_no+' 行'+(state?' · '+state:'')+(row.active?'':'（历史）'),
    row.version_id,row.line_no,row.span,row);
}
function fileDownload(source,version){
  const link=html('a','下载原文件 v'+version,'action-link secondary');
  link.href='/api/original-file/'+source+'/download';
  return link;
}
function fileLinkDraft(text){
  const input=$('agent-message');
  if(input.value.trim()&&input.value!==text&&!window.confirm('替换当前未发送的草稿？'))return;
  goToWorkbench('agent');
  input.value=text;input.dispatchEvent(new Event('input'));input.focus();
}
function fileLinkRows(area,source,items){
  const methods={sha256:'原件校验值匹配',text:'原文匹配',size:'文件名和大小匹配',project:'文件名和项目匹配',name:'按文件名关联，未核验内容',manual:'你指定的原件'};
  for(const item of items??[]){
    const row=html('div','','file-link');
    if(item.source!==source){
      row.append(sourceButton((item.kind==='document'?'查看早期文字':'回到原消息')+' · '+item.title+' · 第 '+item.line+' 行',item.source,item.line));
    }else if(item.target){
      row.append(html('small','缺件 #'+item.id+' · '+methods[item.method],'muted'),
        sourceButton(item.file+' · v'+item.version+(item.page?' · 第 '+item.page+' 页':''),item.target,1),
        fileDownload(item.target,item.version));
      if(item.kind==='attachment')row.append(twinButton('解除关联',()=>fileLinkDraft('取消缺件 #'+item.id+' 的关联')));
    }else{
      row.append(html('span','缺件 #'+item.id+' · '+(item.expected||'未记录附件名')+' · 待补原件'));
      if(item.kind==='attachment')row.append(twinButton('指定刚上传的文件',()=>fileLinkDraft('把刚上传的文件关联到缺件 #'+item.id)));
    }
    area.append(row);
  }
}
function originalFileActions(source,manage=false,line){
  const item=source.originalFile,section=html('section','','original-file');
  const word=/\.docx$/iu.test(item.name);
  const figure=word?Number(/^\[本机 OCR · Word 图 (\d+)/u.exec(source.title)?.[1]):0;
  if(item.supplement)section.append(sourceButton('查看本版本补齐的正文',item.supplement,1));
  if(item.sheet||item.innerSheet){
    const cell=item.cells[line-1];
    section.append(html('strong',(item.innerSheet?'内表「':'工作表「')+(item.innerSheet??item.sheet)+'」'+(cell?' · '+cell.ref:'')));
    if(cell)section.append(html('p',(cell.value?(cell.converted?'转换后值 ':'文件值 ')+cell.value:'没有缓存值')+(cell.formula?' · 公式 ='+cell.formula:'')+
      (cell.spillFrom?' · 数组输出来自 '+cell.spillFrom:'')+(cell.heading?' · 表头见 '+cell.heading:'')));
    if(cell?.calc){
      const calc=cell.calc;
      section.append(html('p',calc.issue?'未复算 · '+calc.issue:
        '本机复算 '+calc.result+(calc.mismatch?(cell.converted?' · 与转换后值不一致':' · 与文件保存值不一致，已保留原值'):'')));
      if(calc.binding)section.append(html('p',calc.binding,'muted'));
      if(calc.steps?.length)section.append(html('p',calc.steps.join('，')));
      if(calc.inputs.length)section.append(html('p','引用 '+calc.inputs.slice(0,8).join('、')+
        (calc.inputs.length>8||calc.truncated?' 等':'')+'。可在聊天中追问“这个数字怎么算出来的？”','muted'));
    }
  }
  const visual=item.visual;
  if(visual)section.append(html('strong',(visual.sheet?'工作表 ':'')+visual.label+(visual.refs?.[line-1]?' · '+visual.refs[line-1]:'')));
  const pdf=item.page&&/\.pdf$/iu.test(item.name);
  section.append(html('p',item.name+' · v'+item.version+(item.current?' · 当前版本':' · 历史版本')+
    (item.page?(word?' · Word 分页标记第 ':/\.doc$/iu.test(item.name)?' · 本机排版第 ':/\.pptx?$/iu.test(item.name)?' · 幻灯片第 ':' · 原文件第 ')+item.page+' 页':'')+
    (figure?' · Word 图 '+figure:'')),fileDownload(source.id,item.version));
  if(pdf||figure||visual?.digest||/\.(?:png|jpe?g)$/iu.test(item.name)){
    const label=visual?visual.label:pdf?'原件第 '+item.page+' 页':figure?'Word 图 '+figure:'原图';
    const preview=html('details','','original-preview'),out=html('div','');
    preview.append(html('summary','预览'+label),out);
    section.append(preview);
    let loading=false;
    preview.addEventListener('toggle',async()=>{
      if(!preview.open||loading||out.querySelector('canvas'))return;
      loading=true;out.textContent='正在打开 v'+item.version+'…';
      try{
        const res=await fetch('/api/original-file/'+source.id+(visual?'/figure':'/download'),{cache:'no-store'});
        if(!res.ok||!preview.isConnected)throw Error();
        const file=await res.blob();
        const canvas=pdf?await (await import('/pdf/text.mjs')).previewPdfPage(file,item.page):
          await (await import('/materials.mjs')).previewOriginalImage(file,figure);
        canvas.setAttribute('aria-label',item.name+' v'+item.version+' '+label);
        if(preview.isConnected)out.replaceChildren(canvas);
      }catch{out.textContent='无法预览这一版，请下载原文件核对。';}
      finally{loading=false;}
    });
  }
  if(item.projects?.length)section.append(html('p','项目 '+item.projects.join('、'),'muted'));
  if(!manage)return section;
  const details=html('details',''),summary=html('summary','文件版本记录'),list=html('ul',''),status=html('p','');
  const more=html('button','更早的版本','secondary');more.type='button';more.hidden=true;
  status.setAttribute('role','status');
  details.append(summary,status,list,more);section.append(details);
  let next=null,expected=null,busy=false;
  async function read(before=null){
    if(busy)return;
    busy=true;more.disabled=true;
    try{
      const data=await api('/api/original-file/'+source.id+'/versions'+(before?'?before='+before:''));
      if(!details.isConnected)return;
      if(!before){
        expected=data.versions.find(version=>version.current)?.version;
        list.replaceChildren();
      }
      for(const version of data.versions){
        const row=html('li','');
        row.append(html('span','v'+version.version+(version.current?' · 当前':'')+(version.enriched?' · 自动补识别':'')+' · '+
          (version.change?'变更 '+version.change.date:version.conflict?'变更日期待核对':'实际变更时间未知')+
          (version.modifiedAt?' · 文件修改 '+new Date(version.modifiedAt).toLocaleString('zh-CN'):'')+
          ' · 入库 '+new Date(version.createdAt).toLocaleString('zh-CN')+' '),fileDownload(version.source,version.version),
          sourceButton('查看这一版的文字',version.source));
        if(expected&&expected>1)row.append(twinButton(version.current?'与上一版比较':'与当前版比较',()=>{
          const input=$('agent-message');
          goToWorkbench('agent');
          if(!input.value.trim()){
            input.value='对比来源 #'+version.source+' 的 v'+(version.current?expected-1:version.version)+' 和 v'+expected;
            input.dispatchEvent(new Event('input'));
          }
          input.focus();
        }));
        if(!version.current&&expected)row.append(twinButton('以此版本继续使用',async()=>{
          if(!window.confirm('将 v'+version.version+' 另存为新的当前版本？已有版本仍可查阅。'))return;
          try{
            const saved=await api('/api/original-file/'+version.source+'/activate',{method:'POST',
              headers:{'Content-Type':'application/json'},body:JSON.stringify({id:crypto.randomUUID(),expected,confirm:true})});
            await refresh();
            await showSource(saved.id);
          }catch(error){status.textContent=error.message;}
        }));
        list.append(row);
      }
      next=data.next;more.hidden=!next;
    }catch(error){status.textContent=error.message;}
    finally{more.disabled=false;busy=false;}
  }
  details.addEventListener('toggle',()=>{if(details.open)void read();});
  more.addEventListener('click',()=>void read(next));
  return section;
}
function activate(el,label,onSelect) {
  el.setAttribute('tabindex','0'); el.setAttribute('role','button'); el.setAttribute('aria-label',label);
  el.addEventListener('click',onSelect);
  el.addEventListener('keydown',e=>{ if(e.key==='Enter'||e.key===' '){e.preventDefault();onSelect();} });
}
function label(s,limit=17){const chars=[...s];return chars.length>limit?chars.slice(0,limit-1).join('')+'…':s;}
function render() {
  svg.replaceChildren();
  const relationshipList=$('graph-relation-list');relationshipList.replaceChildren();
  setGraphDisplay(graphCanvasMode);
  const local=graphLens||confirmedOverview?null:firstGraphNeighborhood(graph.facts);
  const nodes=new Map(),groups=new Map(),shownFacts=graphLens?.facts??local?.rows??graph.facts;
  const overview=$('graph-overview');
  overview.setAttribute('aria-pressed',String(confirmedOverview&&!graphLens));
  overview.textContent=confirmedOverview&&!graphLens?'返回一层关系':'查看整图';
  for(const row of shownFacts){
    if(!nodes.has(row.from))nodes.set(row.from,row.subject);
    if(!nodes.has(row.to))nodes.set(row.to,row.object);
    const k=JSON.stringify([row.from,row.relation,row.to]);
    if(!groups.has(k))groups.set(k,[]);
    groups.get(k).push(row);
  }
  $('empty').hidden=nodes.size>0;
  $('counts').textContent=(graphLens?.project?'「'+graphLens.project+'」项目 · ':graphLens?'当前查询 · ':local?'「'+local.title+'」的一层关系 · ':'')+nodes.size+' 个节点 · '+groups.size+' 种关系'+
    (!graphLens&&graph.truncated?' · 仅显示最近的 240 条证据':'');
  const n=nodes.size, W=820, H=n>14?Math.max(365, Math.ceil(n/4)*78):390;
  svg.setAttribute('viewBox','0 0 '+W+' '+H);
  const positions=new Map();let i=0;
  const anchor=local?.root??(graphLens?.anchor?[...nodes].find(([,name])=>name===graphLens.anchor)?.[0]:undefined);
  if(n<=14&&anchor!==undefined&&nodes.has(anchor))positions.set(anchor,[W/2,H/2]);
  const centered=positions.size>0;
  for(const id of nodes.keys()){
    if(positions.has(id))continue;
    const a=i*2*Math.PI/Math.max(n-(centered?1:0),1)-Math.PI/2;
    positions.set(id,n===1?[W/2,H/2]:n<=14?[W/2+310*Math.cos(a),H/2+145*Math.sin(a)]:[108+(i%4)*200,48+Math.floor(i/4)*78]);i++;
  }
  const defs=shape('defs',{});
  for(const [id,color] of [['arrow','var(--graph-edge)'],['arrow-old','var(--graph-old)']]){
    const marker=shape('marker',{id,markerWidth:9,markerHeight:8,refX:8,refY:4,orient:'auto'});
    marker.append(shape('path',{d:'M0 0L9 4L0 8z',fill:color})); defs.append(marker);
  }
  svg.append(defs);
  const pairIndex=new Map();
  for(const rows of groups.values()){
    const r=rows[0], [x1,y1]=positions.get(r.from),[x2,y2]=positions.get(r.to);
    const group=shape('g',{class:'edge-control'});const pair=JSON.stringify([r.from,r.to].sort());
    const ix=pairIndex.get(pair)||0;pairIndex.set(pair,ix+1);
    let d,lx,ly;
    if(r.from===r.to){
      const bump=ix*12;
      d='M '+(x1-23)+' '+(y1-17)+' C '+(x1-60-bump)+' '+(y1-70-bump)+', '+(x1+58+bump)+' '+(y1-72-bump)+', '+(x1+23)+' '+(y1-17);
      lx=x1;ly=y1-48-bump;
    }else{
      const dx=x2-x1,dy=y2-y1,len=Math.hypot(dx,dy);
      const f=Math.min(61/Math.max(Math.abs(dx),0.001),17/Math.max(Math.abs(dy),0.001),.31);
      const off=(ix%2?1:-1)*(Math.ceil(ix/2))*24;
      const mx=(x1+x2)/2-dy/len*off, my=(y1+y2)/2+dx/len*off;
      const endDx=x2-mx,endDy=y2-my;
      const end=Math.min(62/Math.max(Math.abs(endDx),.001),17/Math.max(Math.abs(endDy),.001),.58);
      d='M '+(x1+dx*f)+' '+(y1+dy*f)+' Q '+mx+' '+my+' '+(x2-endDx*end)+' '+(y2-endDy*end);
      lx=(x1+x2+2*mx)/4;ly=(y1+y2+2*my)/4-7;
    }
    const old=rows.every(v=>!v.active);
    const kind=graphOrigins(old?rows:rows.filter(v=>v.active));
    const summary=r.subject+' → '+r.relation+' → '+r.object+(kind?' · '+kind:'')+(old?'（历史关系）':'');
    group.append(shape('path',{class:'edge-line'+(old?' old':''),d,fill:'none','marker-end':old?'url(#arrow-old)':'url(#arrow)'}),shape('path',{class:'edge-hit',d,fill:'none'}),shape('text',{x:lx,y:ly,class:'edge-label','text-anchor':'middle'},label(r.relation,kind?9:13)+(kind?' · '+label(kind,9):'')),shape('title',{},summary));
    const open=()=>showRows(r.subject+' → '+r.relation+' → '+r.object,rows);
    activate(group,summary,open);
    const item=html('li',''),button=html('button',summary,'archive-map-node');button.type='button';
    button.addEventListener('click',()=>{open();panel.scrollIntoView({block:'nearest'});});
    item.append(button);relationshipList.append(item);
    svg.append(group);
  }
  for(const [id,name] of nodes){
    const [x,y]=positions.get(id), group=shape('g',{class:id===anchor?'node graph-anchor':'node'});
    group.append(shape('rect',{x:x-61,y:y-16,width:122,height:32,rx:9}),shape('text',{x,y:y+5,'text-anchor':'middle'},label(name,12)),shape('title',{},name));
    activate(group,name,()=>showRows(name,shownFacts.filter(r=>r.from===id||r.to===id)));
    svg.append(group);
  }
  if(!groups.size)relationshipList.append(html('li','还没有可浏览的已确认关系。','muted'));
  if(librarySearchRows===null)renderLibraryRows();
}
function showRows(name,rows) {
  requestId++;
  panel.replaceChildren(html('h2',name),html('p',''+rows.length+' 条来源记录','muted'));
  const list=html('ul','','evidence');
  for(const r of rows){
    const li=html('li','');
    li.append(html('span',r.subject+' → '+r.relation+' → '+r.object+' '),graphProofButton(r));
    list.append(li);
  }
  panel.append(list);
}
async function showSource(id,line,span,graphEvidence,inGraph=Boolean(graphEvidence),panelId=null) {
  const panel=panelId?$(panelId):inGraph?$('selection'):$('source-detail');
  const route=location.hash, request=++requestId;
  const archiveProof=panelId==='archive-map-source';
  try{
    const s=await api('/api/source/'+id);
    if(request!==requestId||route!==location.hash)return;
    let archived=null;
    if(s.archiveFormat==='indexed'){
      try{archived=(await import('/archive-format.mjs')).archiveRecords(s.body);}catch{}
      if(request!==requestId||route!==location.hash)return;
    }
    panel.hidden=false;
    if(!inGraph){
      if(paneFor(panel).hidden)goToWorkbench(panel.id);
      else if(window.matchMedia?.('(max-width: 850px)').matches)panel.scrollIntoView({block:'nearest'});
    }
    const content=panel;
    const context=archiveProof?html('details','','archive-evidence-context'):content;
    if(archiveProof){
      panel.replaceChildren(html('h4',s.title));
      context.append(html('summary','查看档案原文与资料操作'));
      context.append(html('p','资料版本 v'+s.rev+' · '+new Date(s.created_at).toLocaleString('zh-CN'),'muted'));
    }else panel.replaceChildren(html('h2',s.title),html('p','版本 v'+(s.originalFile?.version??s.rev)+' · 入库 '+new Date(s.created_at).toLocaleString('zh-CN'),'muted'));
    if(s.originalFile)panel.append(originalFileActions(s,!inGraph,line));
    if(!archived)fileLinkRows(panel,s.fileLinkOrigin??s.id,s.fileLinks);
    if(graphEvidence)panel.append(html('p','图谱关系：'+graphEvidence.subject+' → '+graphEvidence.relation+' → '+graphEvidence.object+
      ' · 关系版本 v'+graphEvidence.rev+'（'+(graphEvidence.active?'当前':'历史，不是当前关系')+'）','muted'));
    const state=graphMemoryLabels.get(graphEvidence?.memory_state);
    if(state)panel.append(html('p','这条记忆记录的是：'+state+(graphEvidence.memory_state==='decided'?'。':'，不代表已决定。'),'muted'));
    if(s.archiveCopy)context.append(html('p','这份是不完整的节选副本，不是完整聊天原件。只供核对，不参与分身引用、画像或图谱。','muted'));
    else if(s.source_key.startsWith('archive-')){
      const hasReferences=s.archiveAttachments===true;
      if(s.archiveFormat==='raw-only')context.append(html('p','旧版档案没有独立的说话人索引，仅供查阅原文。重新导入原始导出文件后，新版可按说话人引用和提议记忆。','muted'));
      context.append(html('p',hasReferences?
        (s.fileLinks?.some(x=>x.target)?'以下消息保留了导入时的附件标记，后来关联的原件单独列出。':'此档案只保留聊天文字和附件引用。可直接导入缺失的原件。'):
        '这份记录只导入了文字。附件覆盖未知，不代表原聊天没有附件。','muted'));
    }
    if(s.manualSupplement){
      context.append(html('p','这份文字由你手动提供，未核验是当时的原附件，也未保存原附件本体。','muted'));
      if(s.supplementOrigin)context.append(sourceButton('查看关联消息 · 第 '+s.supplementOrigin.line+' 行'+(s.supplementOrigin.current?'':'（历史版本）'),s.supplementOrigin.id,s.supplementOrigin.line));
      else context.append(html('p','无法定位原档案；这份手动补档仍可单独查看。','muted'));
    }
    if(line){
      const words=s.body.split(/\r\n|\n|\r/u)[line-1]||'';
      const exact=typeof span?.start==='number'&&typeof span?.end==='number'&&span.start>=0&&span.end>span.start&&span.end<=words.length;
      const lineBox=html(archiveProof?'blockquote':'p',archiveProof?'':'证据第 '+line+' 行：','source-quote');
      if(exact)lineBox.append(html('span',words.slice(0,span.start)),html('mark',words.slice(span.start,span.end)),html('span',words.slice(span.end)));
      else lineBox.append(html('span',words));
      if(archiveProof)panel.append(html('p','原文第 '+line+' 行','archive-map-meta'),lineBox);
      else panel.append(lineBox);
    }
    if(s.archiveCopy){
      const c=s.archiveCopy;
      context.append(html('p',c.provider+' · '+(c.archived?'原记录标注归档':'未标注归档')+
        ' · 保留 '+c.entries.length+' / '+c.totalMessages+' 条。标题、其他消息、附件均未复制。'));
      for(const m of c.entries)context.append(html('strong',(m.role==='user'?'用户':'助手')+' · '+(m.time||'时间未知')),html('pre',m.text));
    }else if(s.dialogue){
      context.append(html('strong','你的原话'),html('pre',s.dialogue.user));
      if(s.dialogue.reply)context.append(html('strong','分身回复'),html('pre',s.dialogue.reply));
      if(s.dialogue.chatSkill)context.append(chatSkillCard(s.dialogue.chatSkill));
      if(s.dialogue.externalLookup)context.append(chatLookupCard(s.id,s.dialogue.externalLookup));
    }else if(archived){
      const transcript=html('div','','archive-transcript');
      const addMessage=(record,target)=>{
        const kind=record.author==='user'?'你的原话':'历史助手回复';
        const when=record.time==='时间未记录'?record.time:new Date(record.time).toLocaleString('zh-CN');
        const branch=record.branch==='alternate'?' · 其他分支':record.branch==='unknown'?' · 分支未知':'';
        const message=html('article','','archive-transcript-message');
        message.append(html('strong',kind),html('p',when+branch+(record.split?' · 分段记录':''),'muted'),html('pre',record.text));
        const links=s.fileLinks?.filter(x=>x.line===record.line);
        if(links?.length)fileLinkRows(message,s.id,links);
        else if(record.attachmentCoverage==='omitted')message.append(html('p','附件未导入。','muted'));
        target.append(message);
      };
      for(const record of archived.slice(0,6))addMessage(record,transcript);
      if(archived.length>6){
        const more=html('details','');more.append(html('summary','查看此分段的其余 '+(archived.length-6)+' 条消息'));
        let filled=false;
        more.addEventListener('toggle',()=>{
          if(more.open&&!filled){filled=true;for(const r of archived.slice(6))addMessage(r,more);}
        });
        transcript.append(more);
      }
      context.append(transcript);
    }else context.append(html('pre',s.body));
    const info=html('details','','source-metadata');
    info.append(html('summary',archived?'资料信息与原始格式':'资料信息'),html('p','资料编号：'+s.source_key,'muted'));
    if(archived){
      let created=false;
      info.addEventListener('toggle',()=>{if(info.open&&!created){created=true;info.append(html('pre',s.body));}});
    }
    context.append(info);
    const b=html('button','以此版本为基础编辑','secondary');
    b.addEventListener('click',()=>{goToWorkbench('note-entry');$('key').value=s.source_key;$('title').value=s.title;$('body').value=s.body;clearCandidates();$('body').focus();});
    if(!s.originalFile&&!s.source_key.startsWith('archive-')&&!s.manualSupplement&&!s.source_key.startsWith('recovered-'))context.append(b);
    const proposeMemory=html('button','从这份原文提议记忆','secondary');
    proposeMemory.type='button';proposeMemory.addEventListener('click',()=>reviewSourceMemory(s));
    if(s.archiveFormat!=='raw-only'&&((!s.source_key.startsWith('~')&&!s.source_key.startsWith('document-'))||s.source_key.startsWith('~dialogue-')))context.append(proposeMemory);
    if(!s.source_key.startsWith('~')&&!s.source_key.startsWith('archive-'))
      context.append(twinButton('为这份资料创建版本迁移题',()=>authorTransfer(s.id,line)));
    const remove=html('button','删除这份资料…','danger');
    remove.addEventListener('click',async ()=>{
      const warning=s.originalFile?'删除这份文件的全部版本和原文件？相关引用、Wiki 摘录和图谱关系将撤下。已下载的备份仍会保留。':
        '从知识库删除这份资料的全部版本、原文及图谱关系？关联记忆和自测记录也会删除，旧记忆可能成为当前版本。已知的自动摘录不再显示；你手动复制的文字、模型自由回复和已下载备份不受影响。此操作在知识库内不可撤销，托管系统的恢复记录可能暂时保留。';
      if(!window.confirm(warning))return;
      remove.disabled=true;
      try{
        const r=await api('/api/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,confirm:true})});
        if(r.deleted){
          clearTurnSource();clearDialogueDecisions();dismissDialogueProof(false);
          if(librarySearchRows!==null){librarySearchRows=librarySearchRows.filter(x=>x.source_key!==s.source_key);renderLibraryRows();}
        }
        await Promise.all([refresh(),loadAgent()]);
        panel.replaceChildren(html('p',r.deleted?'已删除这份资料的全部版本。':'没有找到要删除的资料。'));
      }catch(e){panel.prepend(html('p',e.message));}
      finally{remove.disabled=false;}
    });
    if(s.archiveAttachments){
      const details=html('details');details.append(html('summary','查看缺失附件与手动补档'));
      const area=html('div');details.append(area);context.append(details);
      details.addEventListener('toggle',()=>{if(details.open)loadSupplementPanel(s.id,area,line);else area.replaceChildren();});
    }
    context.append(remove);
    if(archiveProof){panel.append(context);panel.removeAttribute('aria-busy');}
    if(inGraph)panel.scrollIntoView?.({block:'nearest'});
    if(panel.hasAttribute?.('tabindex'))panel.focus({preventScroll:true});
  }catch(e){
    if(request!==requestId||route!==location.hash)return;
    panel.hidden=false;
    if(!inGraph&&paneFor(panel).hidden)goToWorkbench(panel.id);
    panel.replaceChildren(html('p',e.message));
    if(archiveProof){panel.removeAttribute('aria-busy');panel.focus();}
  }
}
async function refresh(){
  const id=++refreshId;
  const next=await api('/api/graph'+($('history').checked?'?history=1':''));
  if(id!==refreshId)return;
  graph=next; requestId++;graphSequence++;
  archiveMapDirty=true;
  if(paneFor($('knowledge-graph'))?.hidden===false)queueMicrotask(openArchiveMapIfNeeded);
  if(graphLens){graphLens=null;$('graph-explore-results').replaceChildren();
    $('graph-explore-status').textContent='已刷新图谱，请重新查询邻居或路径。';}
  panel.textContent='点击节点或连线查看证据。';
  render();
  if(personalMode)window.dispatchEvent(new CustomEvent('twin:projects-changed'));
}
if(personalMode)window.addEventListener('twin:project-graph',event=>{
  const selected=event.detail;
  if(!selected&&archiveMapMode!=='project')return;
  setGraphMode(selected?'project':'archive');
  graphLens=selected?{...selected,anchor:selected.project}:null;
  requestId++;
  panel.textContent='点击节点或连线查看原文。';
  render();
});
$('history').addEventListener('change',()=>refresh().catch(e=>status(e.message,true)));
function showGraphMatches(result,field){
  if(!result.length)return;
  const box=html('div','','actions'), input=$('graph-'+field);
  box.append(html('span',field==='start'?'匹配起点：':'匹配终点：'));
  for(const r of result){
    const button=html('button',r.label,'secondary');button.type='button';
    button.addEventListener('click',()=>{input.value=r.label;});
    box.append(button);
  }
  $('graph-explore-results').append(box);
}
async function runGraphExplore(mode){
  const id=++graphSequence;
  const start=$('graph-start').value.trim(),end=$('graph-end').value.trim();
  const state=$('graph-explore-status'), out=$('graph-explore-results');
  graphLens=null;render();out.replaceChildren();requestId++;panel.textContent='点击节点或连线查看证据。';
  if(!start||(mode==='path'&&!end)){state.textContent=mode==='path'?'请填写起点和终点。':'请填写节点名或关键词。';return;}
  state.textContent='正在图谱内查证…';
  try{
    const r=await api('/api/graph/explore',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      mode,start,end,directed:$('graph-directed').checked,depth:$('graph-two').checked?2:1,history:$('history').checked})});
    if(id!==graphSequence||start!==$('graph-start').value.trim()||end!==$('graph-end').value.trim())return;
    const scan=r.scanLimited?'只检查了最近 '+r.maxScan+' 条可用证据。':'';
    if(r.status==='choose'){
      state.textContent=(r.matches.start.length||r.matches.end.length?
        '请输入完整节点名称，或从匹配项中选一个。':'在已查的图谱中没有找到这个节点。试试资料里用的名称。')+scan;
      showGraphMatches(r.matches.start,'start');
      if(mode==='path')showGraphMatches(r.matches.end,'end');
      return;
    }
    if(r.status==='no-path'){
      state.textContent='在已检查的当前关系中，'+r.maxHops+' 步内没找到匹配路径。'+
        (r.directed?'可取消「只沿箭头方向」查看反向连通。':'')+scan;
      return;
    }
    if(r.facts.length){graphLens=r;render();}
    const more=r.limited?'结果限量展示。':'';
    if(mode==='neighbors'){
      state.textContent='「'+r.anchor+'」附近 '+r.depth+' 层关系。'+(r.history?'包含明确标记的历史关系。':'只含当前关系。')+more+scan;
      return;
    }
    state.textContent=r.steps.length?'找到 '+r.steps.length+' 段已存关系。'+
      (r.directed?'沿原有箭头。':'逆向经过的关系已标注，不代表逆向关系成立。')+
      (r.facts.some(row=>row.memory_state&&row.memory_state!=='decided')?'这条路径含计划、考虑或偏好，不代表都已决定。':'')+more+scan:'起点和终点是同一个节点。';
    const list=html('ol','');
    for(const step of r.steps){
      const line=html('li','','graph-source-step'), proof=step.proofs[0];
      line.append(html('strong',proof.subject+' → '+proof.relation+' → '+proof.object));
      const kind=graphOrigins(step.proofs);
      if(kind)line.append(html('p','关系依据：'+kind+'。','muted'));
      if(step.reverse)line.append(html('p','本次从「'+step.from+'」逆向查看到「'+step.to+'」，原关系方向不变。'));
      for(const row of step.proofs)line.append(graphProofButton(row));
      list.append(line);
    }
    if(r.steps.length)out.append(list);
  }catch(e){if(id===graphSequence)state.textContent=e.message;}
}
$('graph-neighbors').addEventListener('click',()=>runGraphExplore('neighbors'));
$('graph-path').addEventListener('click',()=>runGraphExplore('path'));
$('graph-reset').addEventListener('click',()=>{
  graphSequence++;requestId++;graphLens=null;confirmedOverview=true;render();
  $('graph-explore-results').replaceChildren();$('graph-explore-status').textContent='';panel.textContent='点击节点或连线查看证据。';
});
function clearCandidates(){
  extractId++;
  reviewedBody=null; reviewDigest=null;
  $('candidates').replaceChildren();
  $('candidates').hidden=true;
}
$('body').addEventListener('input',clearCandidates);
$('extract').addEventListener('click',async ()=>{
  clearCandidates();
  const id=extractId, body=$('body').value;
  $('extract').disabled=true;
  try{
    const r=await api('/api/suggest',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({body})});
    if(id!==extractId || body!==$('body').value)return;
    reviewedBody=body; reviewDigest=r.review_digest;
    const list=$('candidates'); list.hidden=false;
    if(!r.proposals.length){
      list.append(html('p','没有找到可确认的关系。你仍可手动添加「主体 → 关系 → 对象」。'));
      return;
    }
    list.append(html('p','请勾选要入图的关系。未勾选的只保留在原文里。'));
    for(const p of r.proposals){
      const check=document.createElement('input');check.type='checkbox';check.value=p.line_no;
      const row=html('label',''); const copy=html('span','');
      copy.append(html('strong',p.subject+' → '+p.relation+' → '+p.object),html('small','第 '+p.line_no+' 行：'+p.evidence));
      row.append(check,copy); list.append(row);
    }
    status('找到 '+r.proposals.length+' 条候选关系。');
  }catch(e){if(id===extractId)status(e.message,true);}
  finally{$('extract').disabled=false;}
});
async function storeNote(rawOnly){
  const body=$('body').value;
  if(!body.trim()){status('请先输入需要保存的原文。',true);$('body').focus();return;}
  let source=$('key').value.trim(), title=$('title').value.trim();
  if(rawOnly){
    source=source||'随记-'+new Date().toISOString().slice(0,10)+'-'+crypto.randomUUID().slice(0,8);
    title=title||[...body.trim().split(/\r?\n/u)[0]].slice(0,28).join('')||'随记';
    if($('key').value.trim()&&!window.confirm('仅存原文不包含新的图谱关系。如编号已存在，旧关系仍在历史中。继续吗？'))return;
  }
  $('save').disabled=$('save-raw').disabled=true;
  try{
    const r=await api('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source,title,body,raw_only:rawOnly,review_digest:reviewDigest,accepted_lines:reviewedBody===body?[...$('candidates').querySelectorAll('input:checked')].map(n=>Number(n.value)):[]})});
    $('key').value=source;$('title').value=title;await refresh();
    status(r.unchanged?'内容未变，保留原版本 v'+r.revision:rawOnly?'原文已保存 · v'+r.revision:'已保存 v'+r.revision+'，写入 '+r.facts+' 条关系。');
  }catch(e){status(e.message,true);}
  finally{$('save').disabled=$('save-raw').disabled=false;}
}
$('ingest').addEventListener('submit',event=>{event.preventDefault();storeNote(false);});
$('save-raw').addEventListener('click',()=>storeNote(true));
let librarySearchSequence=0,librarySearchRows=null,libraryScope='all';
function libraryKind(key=''){
  return key.startsWith('archive-')?'archive':key.startsWith('~dialogue-')?'dialogue':'material';
}
function renderLibraryRows(){
  const rows=librarySearchRows??graph.sources,list=$('sources');
  const body=rows.filter(x=>libraryScope==='all'||libraryKind(x.source_key)===libraryScope);
  list.replaceChildren();
  $('search-feedback').textContent=rows.length
    ? '当前列表 '+rows.length+' 条'+(libraryScope!=='all'?' · 筛选显示 '+body.length+' 条':'')+'。'
    : librarySearchRows!==null?'没有找到匹配资料，试试更短的关键词。':'';
  if(!body.length){
    const state=html('li','','library-empty');
    const label={all:'资料',archive:'历史聊天',dialogue:'站内对话',material:'笔记与文件'}[libraryScope];
    const scoped=rows.length>0&&libraryScope!=='all';
    state.append(html('h4',scoped?'这里还没有'+label:librarySearchRows!==null?'没有找到匹配资料':'还没有入库资料'));
    const text=scoped?'当前只看这一类。其他资料仍在「全部资料」。':librarySearchRows!==null?'试试更短的关键词，或回到最近入库。':'导入一份资料，或写一条笔记，就能在这里查原文。';
    state.append(html('p',text,'muted'));
    const next=html('button',scoped?'查看全部资料':librarySearchRows!==null?'返回最近入库':'导入资料','library-empty-action');
    next.type='button';next.addEventListener('click',()=>{
      if(scoped){const all=document.querySelector('[data-source-scope="all"]');all?.click();all?.focus();}
      else if(librarySearchRows!==null){$('clear-search').click();$('search-query').focus();}
      else goToWorkbench('import-center',{focus:true});
    });
    state.append(next);list.append(state);
  }
  for(const row of body){
    const kind=libraryKind(row.source_key),label={archive:'历史聊天',dialogue:'站内对话',material:'资料'}[kind];
    const li=html('li',''),btn=sourceButton(row.title,row.id);btn.className='library-open';
    btn.append(html('span',label+' · v'+row.rev+(row.active===0||row.active===false?' · 历史版本':'')+
      (typeof row.created_at==='string'?' · '+row.created_at.slice(0,10):''),'library-meta'));
    li.append(btn);
    if(row.preview)li.append(html('p',kind==='archive'&&row.preview.startsWith('聊天档案 v2 ·')?'打开查看聊天原话和说话人。':row.preview,'muted library-snippet'));
    list.append(li);
  }
}
for(const b of document.querySelectorAll?.('[data-source-scope]')??[]){
  b.addEventListener('click',()=>{
    libraryScope=b.dataset.sourceScope;
    for(const choice of document.querySelectorAll('[data-source-scope]'))
      choice.setAttribute('aria-pressed',String(choice===b));
    dismissLibraryProof(false);renderLibraryRows();
  });
}
$('search-form').addEventListener('submit',async event=>{
  event.preventDefault();
  const seq=++librarySearchSequence;
  const q=$('search-query').value.trim(),feedback=$('search-feedback');
  if(!q){feedback.textContent='请输入关键词。';return;}
  feedback.textContent='正在搜索已保存资料…';
  try{
    const r=await api('/api/search?q='+encodeURIComponent(q));
    if(seq!==librarySearchSequence)return;
    dismissLibraryProof(false);librarySearchRows=r.matches;
    $('results-title').textContent='搜索结果';$('clear-search').hidden=false;renderLibraryRows();
  }catch(e){if(seq===librarySearchSequence)feedback.textContent=e.message;}
});
$('search-query').addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!event.isComposing&&librarySearchRows!==null){
    event.preventDefault();$('clear-search').click();
  }
});
$('clear-search').addEventListener('click',()=>{
  librarySearchSequence++;librarySearchRows=null;$('search-query').value='';
  $('clear-search').hidden=true;$('results-title').textContent='最近入库';
  dismissLibraryProof(false);renderLibraryRows();
});
refresh().then(()=>{
  if(!personalMode||location.hash!=='#source-detail')return;
  const params=new URLSearchParams(location.search),id=Number(params.get('source')),line=Number(params.get('line'));
  if(Number.isSafeInteger(id)&&id>0&&Number.isSafeInteger(line)&&line>0)void showSource(id,line);
}).catch(e=>status(e.message,true));

let checkedChats=[], importBusy=false, stopImport=false, archiveCoverage=null, archiveResult=null;
const archiveReviewReceipts=new Map(); // Page-local, only for explicitly acknowledged current parts.
const inspectButton=$('inspect-archive'), startButton=$('start-archive'), stopButton=$('stop-archive'), fileInput=$('import-files');
const archiveSelection=$('archive-selection'), archiveList=$('archive-list');
const allowSensitive=$('archive-allow-sensitive'), partialAck=$('archive-partial-ack');
const knownArchiveGap=n=>!!n&&(n.failedParts>0||n.failedFiles>0||n.unreadableEntries>0||n.conflictingConversations>0);
const partialAllowed=()=>!knownArchiveGap(archiveCoverage)||partialAck.checked;
const importStatus=s=>{$('import-status').textContent=s;};
function paintArchiveReceipt(){
  const panel=$('archive-receipt');
  panel.replaceChildren();
  $('archive-save-receipt').disabled=!archiveCoverage;
  if(!archiveCoverage)return;
  const n=archiveCoverage;
  panel.append(html('h3','这次文件覆盖情况'));
  if(knownArchiveGap(n))panel.append(html('p','这次导出有已知缺口。导入可读对话后，不可读或冲突内容仍未保存。'));
  panel.append(html('p','选择 '+n.selectedFiles+' 个文件 · 识别 '+n.recognizedParts+' 个聊天 JSON · 成功读取 '+n.readParts+' 个'+
    (n.failedFiles?' · '+n.failedFiles+' 个选择文件无法读取':'')+(n.failedParts?' · '+n.failedParts+' 个聊天 JSON 未读通':'')+(n.unreadableEntries?' · '+n.unreadableEntries+' 段对话结构无法读取':'')+(n.numberedParts.length?' · 已读取的分卷编号：'+n.numberedParts.slice(0,24).join('、')+(n.numberedParts.length>24?' 等':''):'')+'。'));
  panel.append(html('p','可供选择 '+n.conversations+' 段，其中标注归档 '+n.archivedConversations+' 段；'+n.visibleMessages+' 条可见消息：当前分支 '+n.currentMessages+'、其他分支 '+n.alternateMessages+'、分支未知 '+n.unknownBranchMessages+'。'));
  panel.append(html('p','重复条目 '+n.duplicateEntries+'；同 ID 有冲突的对话 '+n.conflictingConversations+'（未列入导入）；无可见内容 '+n.emptyEntries+'。附件只保存引用信息，未导入文件本体；'+n.attachmentReferenceMessages+' 条有附件引用，其他 '+n.attachmentUnknownMessages+' 条覆盖未知。'));
  panel.append(html('p','这是本次选择文件的范围，不代表整个账号，也不能确认所有分卷都齐全。','muted'));
  if(archiveResult){
    const r=archiveResult,label={running:'进行中',complete:'所选已处理',stopped:'已停止',failed:'未完成'}[r.status];
    panel.append(html('p','导入结果：'+label+' · 对话 '+r.completedConversations+' / '+r.selectedConversations+
      ' · 已确认 '+r.confirmedParts+' 个档案分块 · 查重跳过：当前 '+r.currentExactParts+'、历史 '+r.historicalExactParts+(r.unconfirmedParts?' · 有一个请求未确认，可安全重试':'')+'。'));
  }
}
$('archive-save-receipt').addEventListener('click',()=>{
  if(!archiveCoverage)return;
  const receipt={schema:'personal-twin-local-archive-receipt-v1',scope:'selected-files-only',
    coverage:archiveCoverage,import:archiveResult};
  const link=document.createElement('a'),blob=URL.createObjectURL(new Blob([JSON.stringify(receipt,null,2)],{type:'application/json'}));
  link.href=blob;link.download='聊天导入核对清单.json';link.click();setTimeout(()=>URL.revokeObjectURL(blob),1000);
});
function paintArchiveReviewNext(parts=[]){
  const area=$('archive-review-next');area.replaceChildren();
  if(!parts.length)return;
  const label=html('label','选择本页这次确认保存的分块'),select=document.createElement('select');
  const placeholder=html('option','请选择一个分块');placeholder.value='';select.append(placeholder);
  for(const [i] of parts.entries()){
    const option=html('option','本次可核对的分块 '+(i+1));option.value=String(i+1);select.append(option);
  }
  label.append(select);
  const open=twinButton('交给整理 Agent 预览',async()=>{
    const picked=parts[Number(select.value)-1];
    if(!picked||importBusy||!area.contains(open))return;
    await reviewSourceMemory({...picked,importHandoff:picked.revision});
    if(area.contains(open))open.disabled=!select.value;
  });
  open.disabled=true;
  select.addEventListener('change',()=>{open.disabled=!select.value;});
  area.append(html('h3','用刚导入的原话整理记忆'),
    html('p','最多提供 8 个本页确认保存、且目前仍为最新版本的分块，包括中断后续传的这次导入。只预览候选，不会自动写入画像或图谱。'),label,open);
}
function selectedChats(){
  if(!partialAllowed())return [];
  return Array.from(archiveList.querySelectorAll('input:checked'))
    .map(box=>checkedChats[Number(box.value)]).filter(row=>row&&(allowSensitive.checked||!row.hints.codes.length))
    .map(row=>row.chat);
}
function updateSelection(){
  const selected=selectedChats(), flagged=checkedChats.filter(row=>row.hints.codes.length).length;
  archiveSelection.disabled=importBusy||!partialAllowed();
  startButton.disabled=importBusy||!selected.length;
  $('archive-count').textContent='已选 '+selected.length+' / '+checkedChats.length+' 段对话。未勾选的不会上传。'+
    (flagged?' 有 '+flagged+' 段疑似包含敏感信息，批量选择始终跳过。此检查可能漏掉，请自行核对。':' 本机未发现常见凭证格式，但不能保证没有敏感信息。');
}
for(const [id,checked] of [['archive-all',true],['archive-none',false]]){
  $(id).addEventListener('click',()=>{
    if(importBusy||!partialAllowed())return;
    for(const box of archiveList.querySelectorAll('input')){
      const row=checkedChats[Number(box.value)];
      box.checked=checked&&!!row&&!row.hints.codes.length;
    }
    updateSelection();
  });
}
allowSensitive.addEventListener('change',()=>{
  for(const box of archiveList.querySelectorAll('input')){
    if(checkedChats[Number(box.value)]?.hints.codes.length){
      box.disabled=!allowSensitive.checked;
      if(box.disabled)box.checked=false;
    }
  }
  updateSelection();
});
archiveList.addEventListener('change',updateSelection);
partialAck.addEventListener('change',()=>{
  if(!partialAck.checked){
    for(const box of archiveList.querySelectorAll('input'))box.checked=false;
    $('archive-copy-preview').replaceChildren();paintArchiveReviewNext();
  }
  updateSelection();
});
function paintArchiveCopy(chat,number){
  if(importBusy||!partialAllowed())return;
  const area=$('archive-copy-preview'),current=html('div','','twin-result'),preview=previewArchiveCopy(chat);
  current.append(html('h3','准备不完整的节选 · 第 '+number+' 段'),
    html('p','原始 ZIP 不改动。只保存你在这里勾选的整条消息，不复制标题、未选消息或附件。节选不会用于模型、记忆或图谱。'),
    html('p','原导出可见 '+preview.totalMessages+' 条。疑似凭证 '+preview.counts.flagged+' 条，其他或未知分支 '+preview.counts.notCurrent+
      ' 条，过长或空白 '+(preview.counts.tooLong+preview.counts.empty)+' 条；本次未展示 '+preview.counts.overLimit+' 条超出预览上限。'),
    html('p','筛查会漏掉一些敏感信息，打开并核对每条再勾选。已有疑似凭证的消息不能加入节选。','muted'));
  const selected=new Set(),feedback=html('p',''),send=html('button','仅保存勾选的节选');send.type='button';send.disabled=true;
  const update=()=>{send.disabled=importBusy||selected.size<1||selected.size>8;feedback.textContent='已选 '+selected.size+' 条，最多可保存 8 条。';};
  for(const m of preview.choices){
    const details=html('details',''),label=html('label','加入此条到节选','toggle'),input=document.createElement('input');
    input.type='checkbox';label.prepend(input);
    details.append(html('summary',(m.role==='user'?'用户':'助手')+' · '+(m.time||'时间未知')),html('pre',m.text),label);
    input.addEventListener('change',()=>{if(input.checked)selected.add(m.index);else selected.delete(m.index);update();});current.append(details);
  }
  send.addEventListener('click',async()=>{
    if(importBusy||!partialAllowed()||!area.contains(current)||!selected.size)return;
    try{
      const copy=selectedArchiveCopy(chat,[...selected]);
      if(!window.confirm('只保存这 '+copy.entries.length+' 条节选？复制后不会保存原标题、附件或其余消息。'))return;
      importBusy=true;fileInput.disabled=inspectButton.disabled=partialAck.disabled=true;updateSelection();update();
      const r=await api('/api/archive/copy',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirm:true,copy})});
      if(area.contains(current)){
        current.replaceChildren(html('h3',r.unchanged?'相同节选已经在库中':'节选已另存'),
          html('p','保留 '+r.kept+' 条 · 未复制 '+r.omitted+' 条。没有替换原始档案。'),sourceButton('查看节选',r.id));
      }
      await refresh().catch(()=>{});
    }catch(e){feedback.textContent=e.message;}
    finally{importBusy=false;fileInput.disabled=inspectButton.disabled=partialAck.disabled=false;updateSelection();if(current.contains(send))send.disabled=selected.size<1||selected.size>8;}
  });
  current.append(feedback,send);
  area.replaceChildren(current);update();area.scrollIntoView?.({block:'start'});
}
function clearArchive(){
  paintArchiveReviewNext();
  archiveReviewReceipts.clear();
  partialAck.checked=false;$('archive-partial-choice').hidden=true;
  checkedChats=[];archiveCoverage=null;archiveResult=null;paintArchiveReceipt();allowSensitive.checked=false;$('archive-sensitive-choice').hidden=true;
  archiveList.replaceChildren();$('archive-copy-preview').replaceChildren();archiveSelection.hidden=true;startButton.disabled=true;
}
fileInput.addEventListener('change',()=>{clearArchive();importStatus('');});
inspectButton.addEventListener('click',async ()=>{
  if(importBusy)return;
  clearArchive();
  const picked=[...fileInput.files];
  if(!picked.length){importStatus('请先选择聊天导出文件。');return;}
  inspectButton.disabled=fileInput.disabled=true;
  try{
    importStatus('正在本机检查文件，尚未上传聊天内容…');
    const checked=await localArchivePreview(picked,n=>{archiveCoverage=n;},{tolerateUnreadable:true});
    paintArchiveReceipt();
    if(!checked.chats.length)throw Error('没有可以选择的聊天；可查看上方文件覆盖情况。');
    checkedChats=checked.chats.map(chat=>({chat,hints:archiveSensitiveHints(chat)}));
    const fragment=document.createDocumentFragment();
    let archived=0,messages=0,flagged=0;
    const hintLabels={private_key:'私钥',token:'访问令牌',password:'口令或连接凭证'};
    for(const [i,{chat,hints}] of checkedChats.entries()){
      if(chat.archived)archived++;
      messages+=chat.messages.length;
      const referencedMessages=chat.messages.filter(m=>m.attachmentCount>0).length;
      const row=html('label',''), box=document.createElement('input'), line=html('span','');
      box.type='checkbox';box.value=String(i);
      if(hints.codes.length){box.disabled=true;flagged++;}
      line.append(html('strong',hints.titleFlagged?'（标题疑似含凭证，已隐藏）':chat.title),html('small',[
        chat.provider,chat.archived?'已归档':'未标注归档',chat.created?.slice(0,10),chat.messages.length+' 条消息',
        referencedMessages?referencedMessages+' 条有非文本引用，仅导入文字及附件线索':'仅导入文字，附件覆盖未知'
      ].filter(Boolean).join(' · ')));
      if(hints.codes.length)line.append(html('small','疑似含'+hints.codes.map(k=>hintLabels[k]).join('、')+'。'));
      row.append(box,line);
      const item=html('div','');
      item.append(row,twinButton('仅另存节选',async()=>paintArchiveCopy(chat,i+1)));
      fragment.append(item);
    }
    archiveList.append(fragment);archiveSelection.hidden=false;$('archive-sensitive-choice').hidden=!flagged;
    $('archive-partial-choice').hidden=!knownArchiveGap(archiveCoverage);updateSelection();
    importStatus((knownArchiveGap(archiveCoverage)?'有已知缺口，请确认只处理可读对话。':'')+'找到 '+checkedChats.length+' 段对话、'+messages+' 条消息，其中 '+archived+' 段标注已归档。尚未上传。');
  }catch(e){paintArchiveReceipt();importStatus(e.message);}
  finally{inspectButton.disabled=fileInput.disabled=false;}
});
startButton.addEventListener('click',async ()=>{
  if(importBusy)return;
  const chats=selectedChats();
  if(!chats.length)return;
  importBusy=true;stopImport=false;paintArchiveReviewNext();startButton.disabled=inspectButton.disabled=fileInput.disabled=archiveSelection.disabled=partialAck.disabled=true;stopButton.disabled=false;
  try{
    importStatus('正在查重，先核对所选分块，不发送正文。');
    let ready=[];
    const r=await uploadSelectedArchive(chats,{stopped:()=>stopImport,reviewAcknowledged:archiveReviewReceipts,onNewForReview:parts=>{ready=parts;},
      preflight:parts=>api('/api/archive/preflight',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({parts})}),
      send:note=>api('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(note)}),
      onProgress:data=>{archiveResult=data;if(data.status==='running')importStatus('正在导入，已确认 '+data.confirmedParts+' 个档案分块。');}});
    archiveResult=r;paintArchiveReceipt();
    const label=r.status==='complete'?(knownArchiveGap(archiveCoverage)?'所选可读对话已处理；本次导出仍有已知缺口。':'所选对话已处理。'):r.status==='stopped'?'已停止，可用当前选择继续。':
      r.preflightFailed?'查重未确认，未发送这批正文。可重新点击导入。':'导入未完成，可重新点击导入。';
    importStatus(label+'新保存 '+r.newParts+' 个分块；查重跳过：当前 '+r.currentExactParts+'、历史 '+r.historicalExactParts+'。'+
      (r.existingParts>r.currentExactParts+r.historicalExactParts?'另有 '+(r.existingParts-r.currentExactParts-r.historicalExactParts)+' 个分块在保存时已存在。':''));
    try{await refresh();}catch{/* Receipt reflects acknowledged writes, not availability of the separate graph refresh. */}
    paintArchiveReviewNext(ready);
  }finally{importBusy=false;inspectButton.disabled=fileInput.disabled=partialAck.disabled=false;stopButton.disabled=true;updateSelection();}
});
stopButton.addEventListener('click',()=>{stopImport=true;stopButton.disabled=true;});

const documentsInput=$('document-files'), documentsPreview=$('document-preview'), documentsSave=$('document-save');
let documentRows=[],documentBusy=false,documentRevision=0;
if(personalMode)documentsInput.accept+=',.png,.jpg,.jpeg,.doc,.xls,.xlsx,.ppt,.pptx';
// Status only. Checking and indexing continue when no browser is open.
if(personalMode&&$('file-checks')){
  const area=$('file-checks');
  let timer,busy=false,updated;
  async function checkProgress(){
    clearTimeout(timer);
    if(busy||document.hidden)return;
    busy=true;
    try{
      const [data,gaps]=await Promise.all([api('/api/documents/checks'),api('/api/documents/missing')]);
      area.replaceChildren();
      area.hidden=!data.total&&!data.paused&&!gaps.total;
      if(data.paused){area.append(html('p','已暂停原件补识别。','muted'));return;}
      const notes=['原件检查 '+data.checked+' / '+data.total,'已补齐 '+data.updated+' 份'];
      if(data.pending)notes.push('后台处理中');
      if(data.retry)notes.push(data.retry+' 份稍后自动重试');
      if(data.review)notes.push(data.review+' 份有识别不确定的文字');
      if(data.withheld)notes.push(data.withheld+' 份未自动采用');
      if(data.total)area.append(html('p',notes.join(' · '),'muted'));
      if(gaps.total){
        const list=html('details','','file-gaps');
        list.append(html('summary','历史原件和附件 · 待补 '+gaps.missing+' 项 · 已关联 '+gaps.linked+' 项'));
        list.append(html('p','直接导入原文件，系统会自动查找匹配。没有明确线索的附件可以在聊天中指定。','muted'));
        const rows=html('div',''),more=twinButton('查看更多',()=>void load());
        let linked=false,offset=0,loading=false;
        function show(batch){
          for(const item of batch.items){
            const entry=html('section','');
            entry.append(sourceButton(item.title+' · 第 '+item.line+' 行',item.source,item.line));
            fileLinkRows(entry,item.source,[item]);rows.append(entry);
          }
          offset+=batch.items.length;more.hidden=offset>=(linked?batch.linked:batch.missing);
        }
        async function load(select){
          if(loading)return;
          loading=true;
          if(select!==undefined){linked=select;offset=0;rows.replaceChildren();}
          try{show(await api('/api/documents/missing?linked='+Number(linked)+'&offset='+offset));}
          catch{rows.append(html('p','请重新打开资料库查看。'));}
          finally{loading=false;}
        }
        list.append(twinButton('待补原件',()=>void load(false)),twinButton('已关联原件',()=>void load(true)),rows,more);
        show(gaps);area.append(list);
        if(!gaps.missing)list.addEventListener('toggle',()=>{if(list.open&&!rows.children.length)void load(true);},{once:true});
      }
      for(const item of data.attention){
        const label={sensitive:'疑似凭证',review:'核对识别结果',limited:'检查原文件'}[item.state];
        const row=html('div','','actions');
        row.append(sourceButton('来源 '+item.source,item.source));
        if(item.state!=='limited')row.append(twinButton(label,async()=>{
          if(documentBusy)return;
          if(documentRows.some(r=>!r.saved)&&!window.confirm('导入区还有未保存的预览。切换到这份原件？'))return;
          try{
            const {originalFile}=await api('/api/source/'+item.source);
            const res=await fetch('/api/original-file/'+item.source+'/download',{cache:'no-store'});
            if(!res.ok||!originalFile?.current)throw Error();
            const file=new File([await res.blob()],originalFile.name);
            goToWorkbench('document-import');
            await inspectDocuments(false,{file,source:item.source});
          }catch{row.append(html('span','原件已变化，请重新打开资料库。'));}
        }));
        else row.append(html('span','文件格式或大小超出自动识别范围。'));
        area.append(row);
      }
      const changed=updated!==undefined&&data.updated!==updated;
      updated=data.updated;
      if(changed)await refresh();
      if(data.pending||data.retry)timer=setTimeout(checkProgress,data.pending?3000:30000);
    }catch{area.hidden=true;}
    finally{busy=false;}
  }
  window.addEventListener('hashchange',()=>{if(location.hash==='#reference-library')void checkProgress();});
  document.addEventListener('visibilitychange',checkProgress);
  window.addEventListener('twin:projects-changed',checkProgress);
  void checkProgress();
}
async function recognizeDocument(file,pages){
  const form=new FormData();
  form.set('file',file);
  form.set('document',JSON.stringify({pages}));
  documentStatus('正在本机识别 '+pages.length+' 页，保存时会保留原件和页码。');
  return api('/api/documents/ocr',{method:'POST',body:form});
}
function selectedDocuments(){
  return documentRows.flatMap(row=>{
    if(row.saved||row.data.hints.codes.length&&!row.allow?.checked)return [];
    if(row.review.some(item=>!item.confirm.checked||item.edits.some(edit=>!edit.value.trim())))return [];
    const parts=row.pages?row.pages.filter(p=>p.box.checked).flatMap(p=>p.parts):row.box.checked?row.data.parts:[];
    return parts.length||row.box.checked&&row.data.rawOnly?[{parts,row}]:[];
  });
}
function documentSelection(){
  documentsSave.disabled=documentBusy||!selectedDocuments().length;
  $('document-auto-import').disabled=documentBusy||!documentsInput.files.length;
}
function documentStatus(text){$('document-status').textContent=text;}
documentsInput.addEventListener('change',()=>{
  documentRevision++;documentRows=[];documentsPreview.replaceChildren();documentStatus('');documentSelection();
});
async function inspectDocuments(autoImport,stored=null){
  if(documentBusy)return;
  const files=stored?[stored.file]:[...documentsInput.files],revision=++documentRevision;
  documentRows=[];documentsPreview.replaceChildren();documentSelection();
  if(!files.length){documentStatus('请先选择文件。');return;}
  if(files.length>12||files.reduce((n,f)=>n+f.size,0)>12*1024*1024){documentStatus('每批最多 12 个文件、总计 12 MB。');return;}
  documentBusy=true;documentsInput.disabled=$('document-inspect').disabled=true;
  documentStatus('正在本机处理文件。');
  try{
    const {inspectMaterial}=await import('/materials.mjs');
    let failed=0;
    for(const [i,file] of files.entries()){
      if(revision!==documentRevision)return;
      try{
        const data=await inspectMaterial(file,{keepWithoutText:personalMode,readOffice:personalMode?previewOffice:null,readOCR:personalMode?recognizeDocument:null,readPDF:async f=>(await import('/pdf/text.mjs')).extractPDF(f,personalMode)});
        const section=html('div','','twin-result'), row=html('label',data.hints.titleFlagged?'第 '+(i+1)+' 个文件（标题隐藏）':data.name);
        const box=document.createElement('input');box.type='checkbox';box.disabled=!!data.hints.codes.length;row.prepend(box);
        const scan=data.recognition,review=[];
        box.checked=autoImport&&!box.disabled&&!data.ocr&&!scan?.error;
        section.append(data.ocr?html('strong',row.textContent):row,html('p',data.label+' · '+data.length+' 字符 · '+data.parts.length+' 段'));
        if(data.pdf)section.append(html('p','PDF 共 '+data.pdf.total+' 页。'+(data.pdf.skipped.length?
          '没有提取到文字的页码：'+data.pdf.skipped.join('、')+'。':'')+(personalMode?'原文件和已提取的页码会一并保留。':
          '只保存提取文字和页码。'),'muted'));
        if(scan?.error)section.append(html('p',scan.error+' 仍可手动勾选，保存原件和已有文字。'));
        if(scan?.pages.length)section.append(html('p',scan.engine+(scan.word?' 已补充 Word 图 '+scan.pages.join('、')+' 的文字。':' 已识别第 '+scan.pages.join('、')+' 页。')+
          (scan.review.length?'请核对下方文字，确认后保存这份文件。':'引用时可打开对应版本的原件。'),'muted'));
        if(data.visuals)section.append(html('p','已补充 '+data.visuals+' 处图片或图表文字，可从回答定位到原件。','muted'));
        if(data.officeState==='retry')section.append(html('p','部分插图或对象暂时无法识别，保存后将自动重试。','muted'));
        if(data.officeState==='review')section.append(html('p','部分插图或对象无法完整读取，只采用已核实的文字。','muted'));
        if(data.rawOnly)section.append(html('p','可保存原文件。此版本没有可用于问答的正文。','muted'));
        if(data.ocr)section.append(html('p','本机 OCR 生成，可能有错字。原文件 '+data.ocr.total+' 页，只处理了第 '+data.ocr.requested.join('、')+' 页。'+
          (data.ocr.skipped.length?'未识别出文字的页：'+data.ocr.skipped.join('、')+'。':'')+'请逐页展开核对，再勾选要保存的页。'+(data.ocr.language?' 识别语言：'+data.ocr.language+'。':''),'muted'));
        let allow;
        if(data.hints.codes.length){
          const warning=html('label','文件可能含明文凭证。允许单独勾选此文件（不会遮盖原文）');
          allow=document.createElement('input');allow.type='checkbox';warning.prepend(allow);section.append(warning);
        }else if(!data.ocr){
          const details=html('details','');details.append(html('summary','预览开头（仅本机）'),html('pre',data.head));section.append(details);
        }
        for(const page of scan?.review??[]){
          const panel=html('div','','scan-review');
          const location=scan.word?'Word 图 '+page:'第 '+page+' 页';
          panel.append(html('strong',location+'识别不确定，请核对或修改文字'));
          const edits=data.parts.filter(part=>part.ocrPage===page).map((part,index)=>{
            const input=document.createElement('textarea');
            const original=part.body;
            input.rows=5;input.maxLength=20000;input.value=original;
            input.setAttribute('aria-label',location+'识别文字 '+(index+1));
            input.addEventListener('input',()=>{part.body=input.value;part.corrected=input.value!==original;confirm.checked=false;documentSelection();});
            panel.append(input);
            return input;
          });
          const label=html('label','已核对'+location),confirm=document.createElement('input');
          confirm.type='checkbox';
          confirm.addEventListener('change',()=>{if(confirm.checked)box.checked=true;documentSelection();});
          label.prepend(confirm);panel.append(label);section.append(panel);
          review.push({panel,confirm,edits});
        }
        const pages=data.ocr?.pages.map(p=>{
          const details=html('details',''),words=html('pre',p.parts.map(r=>r.body).join(''));
          const option=html('label','保存第 '+p.page+' 页的识别文字');
          const input=document.createElement('input');input.type='checkbox';
          option.prepend(input);option.className='toggle';input.addEventListener('change',documentSelection);
          details.append(html('summary','第 '+p.page+' 页 · '+(p.quality==='low'?'可能有较多错字':p.quality==='unknown'?'无识别质量提示':'请核对原件')),words,option);
          section.append(details);return {parts:p.parts,box:input,details};
        });
        const configure=()=>{
          box.disabled=!!allow&&!allow.checked;if(box.disabled)box.checked=false;
          for(const item of review){item.panel.hidden=box.disabled;if(box.disabled)item.confirm.checked=false;}
          for(const p of pages??[]){p.box.disabled=box.disabled;p.details.hidden=box.disabled;if(box.disabled){p.box.checked=false;p.details.open=false;}}
          documentSelection();
        };
        if(allow)allow.addEventListener('change',configure);
        const receipt=html('div','');
        section.append(receipt);
        box.addEventListener('change',documentSelection);
        documentRows.push({data,file,basedOn:stored?.source,id:crypto.randomUUID(),receipt,box,allow,pages,review});configure();documentsPreview.append(section);
      }catch(e){
        failed++;documentsPreview.append(html('p','第 '+(i+1)+' 个文件：'+e.message));
      }
    }
    const waiting=documentRows.filter(row=>row.allow||row.pages||row.review.length||row.data.recognition?.error).length;
    if(autoImport&&selectedDocuments().length)await saveDocuments(selectedDocuments(),waiting,failed);
    else documentStatus('可核对 '+documentRows.length+' 个文件'+(failed?'，未能读取 '+failed+' 个':'')+
      (waiting?'。请查看标记项，再点「保存勾选的资料」。':'。尚未导入。'));
  }catch{documentStatus('资料解析器没有加载，请刷新后重试。');}
  finally{documentBusy=false;documentsInput.disabled=$('document-inspect').disabled=false;documentSelection();}
}
$('document-inspect').addEventListener('click',()=>void inspectDocuments(false));
$('document-auto-import').addEventListener('click',()=>void inspectDocuments(true));
if(personalMode){
  const target=$('document-drop');
  target.addEventListener('dragover',event=>{
    if(!event.dataTransfer.types.includes('Files'))return;
    event.preventDefault();
    event.dataTransfer.dropEffect=documentBusy?'none':'copy';
    if(!documentBusy)target.classList.add('is-dragging');
  });
  target.addEventListener('dragleave',()=>target.classList.remove('is-dragging'));
  target.addEventListener('drop',event=>{
    target.classList.remove('is-dragging');
    if(!event.dataTransfer.types.includes('Files'))return;
    event.preventDefault();
    if(documentBusy||!event.dataTransfer.files.length)return;
    documentsInput.files=event.dataTransfer.files;
    void inspectDocuments(true);
  });
}

async function previewOffice(file){
  const form=new FormData();
  form.set('file',file);form.set('document','{}');
  return api('/api/documents/office',{method:'POST',body:form});
}
async function saveDocuments(selection,waiting=0,failed=0){
  let saved=0,skipped=0,savedFiles=0;
  try{
    for(const {parts,row} of selection){
      if(personalMode&&!row.data.ocr){
        const form=new FormData();
        form.set('file',row.file);
        form.set('document',JSON.stringify({id:row.id,basedOn:row.basedOn,lastModified:row.basedOn?undefined:row.file.lastModified,checked:!row.data.recognition?.error,confirm:true,allowSensitive:row.allow?.checked===true,
          office:!!row.data.office,parts:row.data.office?[]:parts.map((note,index)=>({title:note.title,body:note.body,position:index+1,
            ...(note.ocrPage?{recognized:true,corrected:note.corrected===true}:{}),
            page:note.wordPage??(Number(/-p(\d{3})-\d{3}$/u.exec(note.source)?.[1])||null)}))}));
        const r=await api('/api/documents/original',{method:'POST',body:form});
        if(r.unchanged)skipped++;
        else{saved+=parts.length;savedFiles++;}
        row.saved=true;row.box.disabled=true;if(row.allow)row.allow.disabled=true;
        for(const {edits,confirm} of row.review){confirm.disabled=true;for(const edit of edits)edit.readOnly=true;}
        row.receipt.replaceChildren(sourceButton((r.unchanged?'已保存过 · ':'已保存 · ')+'v'+r.version+
          (r.projects?.length?' · '+r.projects.join('、'):''),r.id));
        continue;
      }
      for(const note of parts){
        const r=await api('/api/documents/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...note,confirm:true})});
        if(r.unchanged)skipped++;else saved++;
      }
    }
    documentStatus((personalMode?'已保存 '+savedFiles+' 份原文件、':'已保存 ')+saved+' 段文字，跳过重复 '+skipped+' 项。'+(waiting?' '+waiting+' 个文件待核对。':'')+
      (failed?' '+failed+' 个文件未能读取。':'')+(saved?' 已保存的文字可在对话中查询。':''));
    await refresh();
  }catch(e){documentStatus('导入暂停，已确认保存 '+savedFiles+' 份原文件、'+saved+' 段文字。'+e.message+' 可以按相同选择重试。');}
}
documentsSave.addEventListener('click',async()=>{
  if(documentBusy)return;
  const selection=selectedDocuments();if(!selection.length)return;
  documentBusy=true;documentsInput.disabled=$('document-inspect').disabled=true;documentSelection();
  try{await saveDocuments(selection);}
  finally{documentBusy=false;documentsInput.disabled=$('document-inspect').disabled=false;documentSelection();}
});

const twinLabels={considering:'考虑中',planned:'计划',preference:'偏好',decided:'已决定'};
const twin=(op,p={})=>api('/api/twin/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
const twinStatus=t=>$('twin-status').textContent=t;
function twinButton(text,action){
  const b=html('button',text,'secondary');b.type='button';
  b.addEventListener('click',async()=>{
    b.disabled=true;try{await action();}catch(e){twinStatus(e.message);}finally{b.disabled=false;}
  });
  return b;
}
function memoryEntry(row){
  const li=html('li','');
  li.append(html('strong',row.topic+' · '+twinLabels[row.state]+' · v'+row.rev),html('p',row.value),sourceButton('查看原话',row.source,row.line,row.span));
  li.append(twinButton('查看这个主题的变化',()=>paintCognitiveTimeline({topic:row.topic})));
  if(row.id)li.append(twinButton('从这条记忆制卡',async()=>{
    const card=await recall('card',{source:row.source,line:row.line,memory:row.id,confirm:true});
    await paintSavedRecall();twinStatus('已保存回忆题：'+card.question);
  }));
  return li;
}
let memoryReviewSeq=0;
async function reviewSourceMemory(s,focusLine){
  const reviewRun=++memoryReviewSeq;
  const area=$('memory-review-result');
  const reviewStatus=t=>{$('memory-review-status').textContent=t;};
  $('memory-review').hidden=false;area.replaceChildren();
  goToWorkbench('memory-review',{focus:true});reviewStatus('正在检查原文…');
  try{
    const data=await twin('propose',{source:s.id,...(s.importHandoff?{importHandoff:s.importHandoff}:{})});
    if(reviewRun!==memoryReviewSeq)return;
    reviewStatus(data.choices.length?'候选来源：'+data.title+'。选一个主题，核对后确认。':'这份资料没有识别出明确候选。试试「我已决定：学习计划：每周练习两次」。');
    const choices=focusLine==null?data.choices:data.choices.filter(c=>c.line===focusLine);
    if(!choices.length&&focusLine!=null)reviewStatus('该候选已不可用，请刷新待确认清单。');
    for(const c of choices){
      const box=html('div','','twin-result'), label=html('label','可复用的主题（同主题会保留版本）');
      const input=document.createElement('input');input.maxLength=55;input.value=c.label;input.placeholder='例如：学习计划';
      const compare=html('div','');
      label.append(input);box.append(html('strong',twinLabels[c.state]),html('p',c.quote));
      if(s.importHandoff)box.append(sourceButton('查看候选所据档案原话',s.id,c.line,c.span));
      box.append(label,compare);
      box.append(twinButton('核对这个主题',async()=>{
        const topic=input.value.trim();if(!topic){reviewStatus('请先填写主题。');return;}
        const review=await twin('compare',{source:s.id,line:c.line,topic,...(c.span?{span:c.span}:{})});
        if(reviewRun!==memoryReviewSeq)return;
        const current=review.current;
        const columns=html('div','','timeline-columns memory-comparison');
        const before=html('section','','compare-side current-side');
        const after=html('section','','compare-side candidate-side');
        before.append(html('h4','当前已确认'));
        if(current){
          before.append(html('p','v'+current.rev+' · '+twinLabels[current.state],'muted'),html('p',current.value,'compare-value'),
            html('p','原话时间：'+chronologyDate(current.evidence.sourceTime),'muted'));
          if(current.evidence.status!=='missing'){
            if(current.evidence.quote)before.append(html('blockquote',current.evidence.quote,'proof-quote'));
            before.append(sourceButton('查看当前记忆的原话',current.evidence.source,current.evidence.line,current.evidence.span));
          }else before.append(html('p','当前原话不可用。','muted'));
        }else before.append(html('p','这是这个主题的第一条记忆。','muted'));
        after.append(html('h4','新候选 · 未写入'),html('p',twinLabels[c.state],'muted'),
          html('p','原话时间：'+chronologyDate(review.candidate.evidence.sourceTime),'muted'),
          html('blockquote',c.quote,'proof-quote'),sourceButton('查看候选的完整原话',s.id,c.line,c.span));
        columns.append(before,after);compare.replaceChildren(columns);
        compare.append(html('p','确认只更新这一条记忆，原话与历史版本仍保留。','muted'));
        if(review.blocked){
          compare.append(html('p','这条原话还在考虑或只是计划，不会覆盖已经确认的决定。可只保留原文，或放到不同主题。'));
          return;
        }
        let extra;
        if(review.needsReview){
          compare.append(html('p',review.reason));
          const label=html('label','我已对照两条原话，仍要把这一版设为当前记忆','toggle');
          extra=document.createElement('input');extra.type='checkbox';label.prepend(extra);compare.append(label);
        }
        const save=twinButton(review.needsReview?'确认改用这条档案':'确认写入记忆',async()=>{
          if(input.value.trim()!==topic){reviewStatus('主题已变更，请重新核对。');return;}
          if(review.needsReview&&!extra?.checked)return;
          const result=await twin('confirm',{source:s.id,line:c.line,topic,expected:current?.rev??0,expectedId:current?.id??0,confirm:true,...(c.span?{span:c.span}:{}),
            ...(review.needsReview?{overrideArchiveChronology:true,reviewStamp:review.reviewStamp}:{})});
          if(!result.saved){reviewStatus(result.reason);return;}
          reviewStatus(result.unchanged?'已经是当前版本。':'已存为 v'+result.revision+'，可在图谱和历史中查看。');
          compare.replaceChildren();await refresh();
        });
        if(extra){save.disabled=true;extra.addEventListener('change',()=>{save.disabled=!extra.checked;});}
        compare.append(save);
      }));
      area.append(box);
    }
  }catch(e){if(reviewRun===memoryReviewSeq)reviewStatus(e.message);}
}
const recall=(op,p={})=>api('/api/recall/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
function studyCard(row,question){
  const source=row.source??row.id,line=row.line,attempt=crypto.randomUUID();
  const box=html('div','','twin-result'), stage=html('div',''), actions=html('div','','actions');
  const prompt=html('strong',question);
  const scratch=document.createElement('textarea');scratch.rows=2;scratch.maxLength=500;scratch.placeholder='可先写下答案，不会上传或保存';
  const scratchLabel=html('label','我的草稿（可选，仅本页）');scratchLabel.append(scratch);
  let opened=false;
  const reveal=async(mode)=>{
    if(opened)return;opened=true;
    try{
      const r=await recall('reveal',{source,line,attempt,mode,confirm:true});
      scratch.readOnly=true;
      const type={user:'用户原话',assistant:'历史助手回复，不代表你的决定',document:'文档原文',note:'笔记原文'}[r.author]??'资料';
      stage.replaceChildren(html('p',type+'：'),html('pre',r.answer),sourceButton('核对完整来源',source,line));
      if(mode==='peek'){stage.append(html('p','只看答案，不计独立回忆。不因刚看过答案而延长当天的复习间隔。'));return;}
      if(r.alreadyScored){stage.append(html('p','已记录这次自评。'));return;}
      const ratings=html('div','','actions');let graded=false;
      for(const [correct,name] of [[true,'独立答对'],[false,'没想起来或答错了']]){
        ratings.append(twinButton(name,async()=>{
          if(graded)return;graded=true;
          try{await recall('score',{attempt,correct});ratings.replaceChildren(html('span','已记录。当天重试不会覆盖第一次独立自评。'));await learningStats();}
          catch(e){graded=false;throw e;}
        }));
      }
      stage.append(ratings);
    }catch(e){opened=false;twinStatus(e.message);}
  };
  actions.append(twinButton('想过了，揭晓答案',()=>reveal('recall')),twinButton('直接看答案，不计分',()=>reveal('peek')));
  stage.append(actions);box.append(prompt,scratchLabel,stage);
  return box;
}
async function paintSavedRecall(){
  const area=$('twin-ledger'),loading=html('p','正在加载回忆题…');area.replaceChildren(loading);
  try{
    const r=await recall('cards');
    if(!area.contains(loading))return;
    area.replaceChildren(html('h3','主动回忆题'));
    area.append(html('p',r.limited?'显示最新 60 张。':'先试着自己说出答案，再翻面核对原话。'));
    if(!r.cards.length)area.append(html('p','还没有题目。可从已确认的记忆制卡，或在证据检索结果上保存一道题。'));
    else for(const c of r.cards){
      const box=studyCard(c,c.question);
      box.append(twinButton('移除题目',async()=>{
        if(!window.confirm('只移除这道题，保留原话和已有自评记录。确认吗？'))return;
        await recall('remove',{source:c.source,line:c.line,confirm:true});await paintSavedRecall();
      }));
      area.append(box);
    }
  }catch(e){if(area.contains(loading))area.replaceChildren(html('p',e.message));}
}
$('recall-cards').addEventListener('click',paintSavedRecall);
const transfer=(action,p={})=>api('/api/study/transfer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...p})});
function transferArea(){
  if(paneFor($('knowledge-tools')).hidden)goToWorkbench('knowledge-tools');
  $('knowledge-tools').open=true;
  const area=$('twin-ledger');area.scrollIntoView?.({block:'nearest'});return area;
}
function transferPanel(card){
  const box=html('article','','twin-result'),stage=html('div','');
  const outcome=c=>html('p','已记录自评：'+(c.explained?'能说明变化':'暂不能说明变化')+'；'+(c.applied?'能用于新场景':'暂不能用于新场景')+'。不计入主动回忆成绩。');
  box.append(html('h4',card.question));
  if(card.state==='scored')box.append(outcome(card));
  if(card.stale){box.append(html('p','资料已有更新版本。这道练习不能再作答，原自评保留。'));return box;}
  let busy=false;
  async function reveal(mode,localDraft=null){
    if(busy)return;busy=true;
    try{
      const r=await transfer('reveal',{source:card.source,priorSource:card.priorSource,mode,confirm:true});
      if(r.paused){stage.replaceChildren(html('p','管事人已暂停。'));return;}
      stage.replaceChildren(html('p',r.card.state==='peek'?'直接查看，不计成绩。':'对照两版原话，再自评能否把变化用到你的新场景。'));
      if(localDraft?.value.trim())stage.append(html('p','你的临时作答（未保存）'),html('pre',localDraft.value));
      for(const e of r.evidence)stage.append(html('h5',(e.role==='prior'?'旧版':'当前版')+' · v'+e.version+' · 第 '+e.line+' 行'),
        html('pre',e.text),sourceButton('打开这条精确原文',e.source,e.line));
      if(r.card.state==='attempted'){
        function rating(text){
          const wrap=html('label',text),select=document.createElement('select');
          for(const [value,name] of [['','请选择'],['yes','能'],['no','暂不能']]){
            const opt=html('option',name);opt.value=value;select.append(opt);
          }
          wrap.append(select);return {wrap,select};
        }
        const change=rating('能说明变化吗？'),apply=rating('能用到新场景吗？');
        stage.append(change.wrap,apply.wrap,twinButton('保存两项自评',async()=>{
          if(!change.select.value||!apply.select.value){error.textContent='请分别选择两项自评。';return;}
          try{
            const saved=await transfer('score',{source:card.source,priorSource:card.priorSource,
              explained:change.select.value==='yes',applied:apply.select.value==='yes',confirm:true});
            stage.replaceChildren(saved.paused?html('p','管事人已暂停。'):outcome(saved.card));
          }catch(e){error.textContent=e.message;}
        }));
      }
    }catch(e){error.textContent=e.message;}
    finally{busy=false;}
  }
  const error=html('p','');error.setAttribute('role','status');
  if(card.state==='ready'){
    const label=html('label','先写下你会怎么做（只在本页，不保存）'),draft=document.createElement('textarea');
    draft.rows=3;draft.maxLength=1600;label.append(draft);
    stage.append(label,twinButton('已作答，揭晓两版原文',()=>{
      if(!draft.value.trim()){error.textContent='先写下独立作答，或选择直接查看。';return;}
      return reveal('attempt',draft);
    }),twinButton('直接查看，不计分',()=>reveal('peek')));
  }else stage.append(twinButton('重看两版原文',()=>reveal(card.state==='peek'?'peek':'attempt')));
  box.append(stage,error);return box;
}
async function paintTransfers(){
  requestId++;panel.replaceChildren(html('p','证据迁移练习作答后再对照原文。'));
  const area=transferArea(),loading=html('p','正在读取版本迁移练习…');area.replaceChildren(loading);
  try{
    const r=await transfer('list');
    if(!area.contains(loading))return;
    area.replaceChildren(html('h3','证据迁移练习'));
    if(r.paused){area.append(html('p','管事人已暂停。'));return;}
    area.append(html('p','练习把旧版与新版的变化应用到新场景。自评不代表分身准确率或学习提升倍数。备份只保留已完成的两项自评。'));
    const scored=r.items.filter(x=>x.state==='scored');
    if(scored.length)area.append(html('p','所列独立自评 '+scored.length+' 次，其中 '+scored.filter(x=>x.explained).length+
      ' 次自报能说明变化、'+scored.filter(x=>x.applied).length+' 次自报能应用。'));
    if(!r.items.length)area.append(html('p','从资料原文打开「为这份资料创建版本迁移题」，选择同一份资料的两版。'));
    if(r.limited)area.append(html('p','只显示最新 30 道。'));
    for(const card of r.items)area.append(transferPanel(card));
  }catch(e){if(area.contains(loading))area.replaceChildren(html('p',e.message));}
}
async function authorTransfer(id,line){
  const area=transferArea(),loading=html('p','正在加载资料版本…');area.replaceChildren(loading);
  try{
    const r=await transfer('options',{source:id});
    if(!area.contains(loading))return;
    if(r.paused){area.replaceChildren(html('p','管事人已暂停。'));return;}
    area.replaceChildren(html('h3','这份资料的版本迁移题'));
    if(!r.older.length){area.append(html('p','这份资料还没有可比较的旧版本。'));return;}
    const fields=html('div','','actions'),priorLabel=html('label','选择旧版'),prior=document.createElement('select');
    for(const row of r.older){
      const option=html('option','v'+row.rev);option.value=row.id;prior.append(option);
    }
    priorLabel.append(prior);
    function lineInput(text){
      const label=html('label',text),input=document.createElement('input');input.type='number';input.min=1;input.max=20000;input.value=line??1;label.append(input);
      fields.append(label);return input;
    }
    fields.append(priorLabel);
    const priorLine=lineInput('旧版本行号'),currentLine=lineInput('当前 v'+r.latest.rev+' 行号');
    const questionLabel=html('label','写一个新场景问题'),question=document.createElement('input');
    question.maxLength=240;question.placeholder='例如：如果换一个场景，这条改动会怎样影响你的做法？';questionLabel.append(question);
    const notice=html('p',''),preview=html('div','');
    area.append(html('p','选择两版各一条发生变化的原文。题目不要直接复制答案。保存后每对版本只记录一次独立自评。'),
      fields,questionLabel,twinButton('查看两版的行号',async()=>{
        const previous=Number(prior.value);
        try{
          const [a,b]=await Promise.all([api('/api/source/'+previous),api('/api/source/'+r.latest.id)]);
          if(!area.contains(preview)||Number(prior.value)!==previous)return;
          preview.replaceChildren();
          for(const [label,row] of [['旧版',a],['当前版',b]]){
            const text=row.body.split(/\r\n|\r|\n/u).slice(0,100).map((l,i)=>(i+1)+': '+l).join('\n');
            preview.append(html('h4',label+' v'+row.rev+'（最多前 100 行）'),html('pre',text));
          }
        }catch(e){notice.textContent=e.message;}
      }),twinButton('保存新场景练习',async()=>{
        try{
          const saved=await transfer('create',{source:r.latest.id,priorSource:Number(prior.value),line:Number(currentLine.value),
            priorLine:Number(priorLine.value),question:question.value,confirm:true});
          if(!area.contains(preview))return;
          if(saved.paused){notice.textContent='管事人已暂停。';return;}
          requestId++;panel.replaceChildren(html('p','证据迁移练习作答后再对照原文。'));
          area.replaceChildren(html('h3','版本迁移练习'),transferPanel(saved.card),twinButton('查看所有迁移练习',paintTransfers));
        }catch(e){notice.textContent=e.message;}
      }),notice,preview);
    prior.addEventListener('change',()=>preview.replaceChildren());
  }catch(e){if(area.contains(loading))area.replaceChildren(html('p',e.message));}
}
$('transfer-cards').addEventListener('click',paintTransfers);

function saveEvidenceQuestion(target,row,initial){
  const group=html('div','','actions'),label=html('label','给自己出一道题');
  const question=document.createElement('input');question.maxLength=120;question.value=initial;
  label.append(question);
  group.append(label,twinButton('保存并开始回忆',async()=>{
    const r=await recall('card',{source:row.id,line:row.line,question:question.value,confirm:true});
    target.replaceWith(studyCard(r,r.question));twinStatus('已保存回忆题。');
  }));
  target.append(group);
}
function paintLearningStats(r){
  $('twin-stats').textContent=(r.attempts?'独立回忆自评 '+r.attempts+' 次，答对 '+r.correct+' 次（每张卡每天只计首次）':'还没有可计入的独立回忆自评。')+
    (r.limited?' 仅统计最近记录中可核实首次作答的日期。':'');
}
const studyTimeZone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone;
async function learningStats(){
  paintLearningStats(await twin('stats',{basis:'first-per-day',timeZone:studyTimeZone()}));
}
$('twin-ask').addEventListener('submit',async ev=>{
  ev.preventDefault();const q=$('twin-query').value.trim(), area=$('twin-answer');
  area.replaceChildren();twinStatus('正在查找已确认记忆和资料原文…');
  try{
    const includeDialogue=$('twin-include-dialogue').checked;
    const r=await twin('ask',{query:q,includeDialogue,evidenceRole:$('twin-evidence-role').value||'all'});if(q!==$('twin-query').value.trim())return;
    if(r.paused){twinStatus('管事人已暂停，未检索资料或记忆。');return;}
    twinStatus(!r.known?'目前没有找到可用证据。不猜测；可以换关键词，或到资料库查找旧分支。':r.memories.length?'当前记忆与相关原文：':'没有检索到已确认的决定；以下是相关资料，不代表你已采纳。');
    if(r.scanLimited)area.append(html('p','匹配档案很多，本次只读最近 48 份含关键词的资料。可加具体词缩小范围。','muted'));
    if(r.memories.length){const ul=html('ul','');ul.append(...r.memories.map(memoryEntry));area.append(ul);}
    for(const row of r.evidence){
      const box=html('div','','twin-result'), actions=html('div','','actions'), excerpt=html('p',row.excerpt);excerpt.hidden=true;
      const by=row.fiction?({draft:'用户标注的小说草稿，不是个人事实',request:'用户的创作请求，不是个人事实',story:'历史助手创作的故事，不是个人事实'}[row.fiction]):row.sourceFrame==='owner-requirement'?'你提出的通用要求，不代表已落地':row.sourceFrame==='pending-applicability'?'是否适用尚未决定':row.sourceFrame==='quote-label'?'你注明前文是外部引用':row.labeledExternalAdvice?'你标注为外部 AI 建议，不是已确认决定':row.quotedAssistant?'用户发出的文字，与较早助手内容相同，不能作为你的独立决定':row.origin==='dialogue'?'站内用户原话，未必是决定':{user:'用户原话',assistant:'历史助手回复，非用户决定',note:'资料',document:'导入资料，不是用户原话'}[row.author]||'资料';
      box.append(html('strong',row.title+' · '+by+(row.time?' · '+row.time:'')+(row.match==='keywords'?' · 同行关键词匹配':'')));
      if(row.attachmentCoverage)box.append(html('p',row.attachmentCoverage==='omitted'?
        '此消息的原附件未导入；摘录不能证明附件内容。':'此摘录仅为文字，附件覆盖未知。','muted'));
      box.append(excerpt,actions);
      actions.append(twinButton('查看摘录',()=>{excerpt.hidden=false;}),sourceButton('打开完整原文',row.id,row.line),twinButton('用这条做自测',()=>box.replaceWith(studyCard(row,'关于「'+q+'」，你记得原文里的哪些要点？'))),
        twinButton('保存为回忆题',()=>saveEvidenceQuestion(box,row,'关于「'+q+'」，你记得原文里的哪些要点？')));
      area.append(box);
    }
  }catch(e){twinStatus(e.message);}
});
$('twin-history').addEventListener('click',async ()=>{
  try{
    const [{entries}]=await Promise.all([twin('history'),learningStats()]);const list=html('ul','');
    list.append(...entries.map(memoryEntry));$('twin-ledger').replaceChildren(entries.length?list:html('p','还没有确认过的记忆。'));
  }catch(e){twinStatus(e.message);}
});

let timelineRequest=0;
const transitionLabel={first:'首次确认',state:'状态变化',value:'内容变化','state-and-value':'内容与状态均变化',
  'confirmed-again':'再次确认',gap:'中间版本不可用'};
function chronologyDate(value){return value?new Date(value).toLocaleString('zh-CN'):'未知';}
function chronologySide(c,label,openEvidence){
  const section=html('section','','twin-result');
  if(!c){section.append(html('h4',label),html('p','没有可用的上一版。'));return section;}
  const e=c.evidence;
  section.append(html('h4',label+' · v'+c.rev+' · '+twinLabels[c.state]),html('p',c.value),
    html('p','确认存档：'+chronologyDate(c.confirmedAt),'muted'));
  if(e.status==='missing'){section.append(html('p','引用的原文已不可用。','muted'));return section;}
  if(e.status==='legacy'||e.status==='unverified'){
    section.append(html('p','该版本的说话人或证据行无法核实，不应据此推断你当时做了决定。','muted'),
      sourceButton('查看原文版本',e.source));
    return section;
  }
  const author={user:'用户原话',document:'文档原文',note:'笔记原文'}[e.author]??'原文';
  section.append(html('p',author+' · 说出时间：'+chronologyDate(e.sourceTime)+' · 原文入库：'+chronologyDate(e.recordedAt),'muted'),
    html('p',e.quote+(e.truncated?'…':'')),openEvidence?
      twinButton('核对'+label+'原话 · 第 '+e.line+' 行',()=>openEvidence(e)):
      sourceButton('核对原文第 '+e.line+' 行',e.source,e.line,e.span));
  if(e.olderSourceVersion)section.append(html('p','这是确认时引用的旧资料版本，不代表当前聊天分支。','muted'));
  return section;
}
async function paintCognitiveTimeline({topic='',state=null,before=null}={}){
  const serial=++timelineRequest,area=$('timeline-result'),loading=html('p','正在读取已确认的变化…');area.replaceChildren(loading);
  try{
    const r=await twin('timeline',{topic,state,before});
    if(serial!==timelineRequest)return;
    area.replaceChildren(html('h3','认知变化时间线'));
    if(r.paused){area.append(html('p','管事人已暂停画像读取。'));return;}
    area.append(html('p','按确认时间从近到远。只列已确认记录，原话的时间与确认时间分开。'));
    const form=html('form','','actions'), topicBox=document.createElement('input'),states=document.createElement('select');
    const topicL=html('label','筛选主题'),stateL=html('label','筛选确认状态');
    topicBox.maxLength=55;topicBox.value=topic;topicL.append(topicBox);
    for(const [id,caption] of [['','全部状态'],...Object.entries(twinLabels)]){
      const option=html('option',caption);option.value=id;states.append(option);
    }
    states.value=state??'';stateL.append(states);
    const apply=html('button','筛选','secondary');apply.type='submit';
    form.append(topicL,stateL,apply);
    form.addEventListener('submit',ev=>{ev.preventDefault();paintCognitiveTimeline({topic:topicBox.value.trim(),state:states.value||null});});
    area.append(form,twinButton('另看未确认的变化',async()=>{ $('twin-changes').click?.(); }));
    if(r.excludedInvalid)area.append(html('p','有格式不完整的确认记录未展示。','muted'));
    if(!r.entries.length)area.append(html('p','没有符合条件的已确认变化。'));
    for(const row of r.entries){
      const block=html('article','','twin-result'), columns=html('div','','timeline-columns');
      block.append(html('h3',row.after.topic+' · '+transitionLabel[row.change]+(row.current?' · 当前确认版':'')));
      columns.append(chronologySide(row.before,'之前'),chronologySide(row.after,'之后'));
      block.append(columns);area.append(block);
    }
    if(before)area.append(twinButton('回到最新',()=>paintCognitiveTimeline({topic,state})));
    if(r.next)area.append(twinButton('查看更早的变化',()=>paintCognitiveTimeline({topic,state,before:r.next})));
  }catch(e){if(serial===timelineRequest)area.replaceChildren(html('p',e.message));}
}
$('cognitive-timeline').addEventListener('click',()=>paintCognitiveTimeline());
const agent=(op,p={})=>api('/api/agent/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
let decisionRead=0;
function clearDialogueDecisions(message){
  decisionRead++;const area=$('agent-decision-result');
  if(message)area.replaceChildren(html('p',message));else area.replaceChildren();
}
$('agent-decision-open').addEventListener('click',async ()=>{
  const area=$('agent-decision-result'),session=++decisionRead;
  const paintNotice=d=>{
    const note=d.paused?'管事人已暂停分身读取。':d.changed?'决定或权限已变化，请重新打开对照。':
      d.unavailable?'有一版不能核对为你的原话，暂不显示对照。':null;
    if(note)area.replaceChildren(html('p',note));
    return !!note;
  };
  area.replaceChildren(html('p','正在读取有变化的已确认决定…'));
  try{
    const list=await agent('decision-compare',{action:'list'});
    if(session!==decisionRead||paintNotice(list))return;
    const heading=html('h3','对话内的决策对照');
    if(!list.choices.length){area.replaceChildren(heading,html('p','最近没有两次都已确认且内容不同的决定。'));return;}
    const select=document.createElement('select'),label=html('label','选择已确认的决策'),placeholder=html('option','请选择一项');
    placeholder.value='';select.append(placeholder);label.append(select);
    for(const [i,x] of list.choices.entries()){const o=html('option',x.topic);o.value=String(i+1);select.append(o);}
    const result=html('div','');let change=0;
    select.addEventListener('change',async ()=>{
      const seq=++change,choice=list.choices[Number(select.value)-1];
      if(!choice){result.replaceChildren();return;}
      const query={action:'view',id:choice.id,prior:choice.prior,policyRevision:list.policyRevision};
      const current=()=>session===decisionRead&&seq===change;
      result.replaceChildren(html('p','正在核对两个确认版本和原话…'));
      try{
        const data=await agent('decision-compare',query);
        if(!current()||paintNotice(data))return;
        const columns=html('div','','timeline-columns');
        const evidenceFor=(d,side)=>side==='reason'?d.reason:d[side]?.evidence;
        const source=side=>async ()=>{
          const before=evidenceFor(data,side);
          const latest=await agent('decision-compare',query).catch(e=>({error:e.message}));
          if(!current()||paintNotice(latest))return;
          if(latest.error){result.replaceChildren(html('p',latest.error));return;}
          const verified=evidenceFor(latest,side);
          if(verified?.source!==before.source||verified?.line!==before.line||verified?.quote!==before.quote){paintNotice({changed:true});return;}
          await showSource(verified.source,verified.line,verified.span);
        };
        columns.append(chronologySide(data.before,'上次确认',source('before')),
          chronologySide(data.after,'当前确认',source('after')));
        const reason=html('section','','twin-result');
        reason.append(html('h4','为什么改动'),data.reason?html('p',data.reason.quote):
          html('p','当前决定的原话中没有可核实的改动原因。','muted'));
        if(data.reason)reason.append(twinButton('核对改动原因 · 第 '+data.reason.line+' 行',source('reason')));
        else reason.append(html('p','下次作决定时，可在同一条消息另起一行写「改动原因：主题：理由」。','muted'));
        result.replaceChildren(columns,reason);
      }catch(e){if(current())result.replaceChildren(html('p',e.message));}
    });
    area.replaceChildren(heading,html('p','只查看你确认过的新旧决定，不发送消息，也不修改记忆。'),label,
      ...(list.truncated?[html('p','仅显示最近 20 个有变化的决定。','muted')]:[]),result);
  }catch(e){if(session===decisionRead)area.replaceChildren(html('p',e.message));}
});
function curatorClueForm(submit){
  const box=html('div',''), label=html('label','补充主题线索（可留空）'),input=html('input','');
  input.type='text';input.maxLength=36;input.placeholder='例如：梯度累积';
  label.append(input);
  box.append(label,html('p','只在站内原文找这个短语，不保存线索、不改原问题。找到的仍是候选，须由管事人裁决。','muted'),
    twinButton('交给整理 Agent 核对',()=>submit(input.value.trim()||undefined)));
  return box;
}
function handoffDecisionPicker(send){
  const box=html('div','');
  box.append(twinButton('选一项已确认的决定变化',async()=>{
    box.replaceChildren(html('p','正在读取可选的决定…'));
    try{
      const list=await agent('decision-compare',{action:'list'});
      if(!box.isConnected)return;
      if(!list.choices?.length){
        box.replaceChildren(html('p',list.paused?'管事人已暂停。':'没有两版都已确认且不同的决定可选。'));return;
      }
      const label=html('label','明确限定本轮追查的决定'),select=html('select','');
      const empty=html('option','请选择一项');empty.value='';select.append(empty);
      for(const [i,entry] of list.choices.entries()){
        const option=html('option',entry.topic);option.value=String(i+1);select.append(option);
      }
      label.append(select);
      const submit=twinButton('只整理所选决定的两个版本',()=>{
        const c=list.choices[Number(select.value)-1];if(c)send({id:c.id,prior:c.prior,policyRevision:list.policyRevision});
      });
      submit.disabled=true;select.addEventListener('change',()=>{submit.disabled=!select.value;});
      box.replaceChildren(label,html('p','不猜这轮指的是哪件事。选择只提交已确认的新旧原话给管事人，不改原回复或画像。','muted'),submit);
    }catch(e){if(box.isConnected)box.replaceChildren(html('p',e.message));}
  }));
  return box;
}
function renderHandoffDecision(pair,read){
  const root=html('section','','twin-result'),columns=html('div','','timeline-columns');
  const evidence=(p,side)=>side==='reason'?p?.reason:p?.[side]?.evidence;
  const open=side=>async()=>{
    try{
      const expected=evidence(pair,side),actual=evidence((await read()).review?.comparison,side);
      if(!actual||actual.source!==expected.source||actual.line!==expected.line||actual.quote!==expected.quote){
        root.replaceChildren(html('p','决定、权限或证据已变化，不再打开旧引用。'));return;
      }
      await showSource(actual.source,actual.line,actual.span);
    }catch(e){root.replaceChildren(html('p',e.message));}
  };
  columns.append(chronologySide(pair.before,'上次确认',open('before')),chronologySide(pair.after,'当前确认',open('after')));
  root.append(html('h4','本轮所选决定：'+pair.topic),columns,html('p',pair.reason?pair.reason.quote:'改动原因：原话没有说明，不推断。'));
  if(pair.reason)root.append(twinButton('核对改动原因 · 第 '+pair.reason.line+' 行',open('reason')));
  return root;
}
function consultationPointerLabel(x){
  return x.via==='owner-clue'?'按你补充的线索找到 · ':'';
}
const localReviewPicks=new Map();
let localReviewSend=0;
function clearLocalReviewPicks(){
  localReviewSend++;localReviewPicks.clear();
  const box=$('agent-local-review-group');
  box.hidden=true;box.replaceChildren();
}
function paintLocalReviewPicks(note=''){
  const box=$('agent-local-review-group');
  if(!localPermit||workflowServer?.offline!==true){clearLocalReviewPicks();return;}
  box.hidden=!localReviewPicks.size&&!note;
  box.replaceChildren(html('strong','关页后整理两轮证据'));
  if(note)box.append(html('p',note));
  if(!localReviewPicks.size)return;
  const jobs=[...localReviewPicks].map(([turn,run])=>({turn,run}));
  box.append(html('p','已选 '+jobs.length+'/2 轮。授权后仅这两轮可在本机 25 秒内整理。原话和回复不变；只整理待审核证据。'));
  for(const {turn} of jobs)box.append(twinButton('移除对话 #'+turn,()=>{
    localReviewPicks.delete(turn);paintLocalReviewPicks();
  }));
  if(jobs.length!==2)return;
  box.append(twinButton('确认只整理这两轮',async()=>{
    if(localReviewPicks.size!==2||jobs.some(({turn,run})=>localReviewPicks.get(turn)!==run))return;
    const req=++localReviewSend;
    box.replaceChildren(html('p','正在核对这两轮授权…'));
    try{
      const result=await agent('local-review-window',{action:'grant',jobs,confirm:true});
      if(req!==localReviewSend||!localPermit)return;
      localReviewPicks.clear();
      paintLocalReviewPicks(result.state==='queued'?'两轮已排队。你可以关闭网页，但请保持本机程序运行。可回到各轮追查分别查看或撤销。':'管事人已暂停，未授权。');
    }catch(e){if(req===localReviewSend&&localPermit)paintLocalReviewPicks(e.message);}
  }));
}
function dialogueReviewPanel(turn){
  const details=html('details',''),area=html('div','');area.setAttribute('aria-live','polite');
  let busy=false;
  async function localWindow(run,box){
    const req=(action)=>agent('local-review-window',{action,turn,run,...(action==='view'?{}:{confirm:true})});
    try{
      const active=await req('view');
      if(!area.contains(box))return;
      box.replaceChildren();
      if(active.state==='queued'){
        box.append(html('p','本机整理已排队。现在可以关网页，但请保持本机程序运行。只准备候选证据。'),
          twinButton('撤销本机整理许可',async()=>{
            try{await req('revoke');await show();}
            catch(e){box.append(html('p',e.message));}
          }),twinButton('刷新这轮整理',()=>show()));
      }else if(active.state!=='paused'){
        if(active.state==='stopped')box.append(html('p','本机整理未完成。可重新授权或手动核对。'));
        box.append(twinButton('加入本机两轮整理',()=>{
          if(!localPermit||!area.contains(box))return;
          if(!localReviewPicks.has(turn)&&localReviewPicks.size>=2){
            paintLocalReviewPicks('已选两轮，请先移除一轮。');return;
          }
          localReviewPicks.set(turn,run);paintLocalReviewPicks();
          box.append(html('p','已选。回到对话上方确认两轮授权。','muted'));
        }),twinButton('允许关页后整理这轮证据',()=>{
          const approve=twinButton('确认一次本机整理',async()=>{
            approve.disabled=true;
            try{await req('grant');await show();}
            catch(e){box.append(html('p',e.message));}
            finally{approve.disabled=false;}
          });
          box.replaceChildren(html('p','只允许当前本机程序在 25 秒内整理这一轮。不调用模型，不自动裁决或改记忆。'),
            approve,twinButton('不授权',()=>localWindow(run,box)));
        }));
      }
    }catch{if(area.contains(box))box.replaceChildren(html('p','暂时无法核对本机许可。可继续手动整理。','muted'));}
  }
  async function show(action='view',run,clue,decisionPair){
    if(busy)return;
    busy=true;
    const loading=html('p','正在检查追查状态…');area.replaceChildren(loading);
    try{
      const data=await agent('review',{turn,action,run,confirm:action!=='view',...(clue?{clue}:{}),...(decisionPair?{decisionPair}:{})});
      if(!area.contains(loading))return;
      area.replaceChildren();
      if(data.paused){area.append(html('p','管事人已暂停，未查资料。'));return;}
      const r=data.review;
      if(!r||r.state==='expired'){
        area.append(html('p',r?'上一次追查已失效。':'证据不足时不补写结论。可把这条原话交给整理 Agent 核对，再由管事人裁决。'),
          twinButton('发起证据交接',()=>show('prepare')));
        return;
      }
      if(r.state==='changed'){area.append(twinButton('刷新状态',()=>show()));return;}
      if(r.state==='checkpoint'){
        area.append(html('p',r.flow?'已保留对话原话和原回复。整理 Agent 可重查站内并核对准确的版本和行。':'管事人决定先保留原回复，不猜测。可以之后继续，只重新查站内已经保存的资料。'),
          r.flow?curatorClueForm(clue=>show('curate',r.id,clue)):twinButton('按原问题重新查证据',()=>show('resume',r.id)));
        if(r.flow)area.append(handoffDecisionPicker(choice=>show('curate',r.id,undefined,choice)));
        if(r.flow&&workflowServer?.offline===true){
          const box=html('div','');area.append(box);await localWindow(r.id,box);
        }
      }else if(r.state==='proposed')area.append(html('p','已整理 '+r.proposedCount+' 条候选证据，等待管事人裁决。'),
        twinButton('到管事人处核对',()=>openConsultation(turn,r.id)));
      else if(r.state==='approved')area.append(html('p','管事人已允许交回对话。交回前还会复查版本；不会改原回复。'),
        twinButton('交回对话并查看证据',()=>show('resume',r.id)));
      else if(r.state==='rejected'||r.state==='revoked')area.append(html('p',r.state==='rejected'?'管事人未允许交回。原话和回复仍保留。':'这次交接已撤销。原话和回复仍保留。'));
      else if(r.comparison){
        area.append(html('p','这只是你明确选定的决定对照。原回复没有改写。'),renderHandoffDecision(r.comparison,
          ()=>agent('review',{turn,run:r.id,action:'view'})));
      }else{
        area.append(html('p',r.refs.length?'找到了可能相关的原文。原回复保留，下面的资料不代表已确认的结论。':
          r.removed?'先前的证据已删除、更新或不再适用。':'重新查过，还是没有找到可引用的原文。'));
        for(const x of r.refs)area.append(sourceButton(consultationPointerLabel(x)+'核对来源 #'+x.source+' 第 '+x.line+' 行',x.source,x.line));
      }
      area.append(twinButton(r.state==='checked'?'清除追查结果':'取消这次追查',()=>show('discard',r.id)));
    }catch(e){
      if(area.contains(loading))area.replaceChildren(html('p',e.message),twinButton('刷新状态',()=>show()));
    }finally{busy=false;}
  }
  details.append(html('summary','找不到证据？请管事人追查'),area);
  details.addEventListener('toggle',()=>{if(details.open)show();});
  return details;
}
const trial=(action,p={})=>twin('trials',{action,...p});
const trialStates={active:'试行中',expired:'试行已到期',revoked:'已撤销'};
function showTrialPlan(p){
  const section=html('article','','twin-result');
  section.append(html('h3',p.topic+' · '+trialStates[p.state]),
    html('p',p.day+p.slot+' · '+p.weeks+' 周。确认于 '+chronologyDate(p.approvedAt)+'，截止 '+chronologyDate(p.expiresAt)+'。'));
  for(const [i,ref] of p.evidence.entries())section.append(sourceButton('核对第 '+(i+1)+' 条用户原话',ref.source,ref.line));
  return section;
}
let trialsDraw=0;
async function paintTrials(before=null){
  const area=$('trial-result'),seq=++trialsDraw;
  area.replaceChildren(html('p','正在读取已确认的试行计划…'));
  try{
    const r=await trial('list',{before});
    if(seq!==trialsDraw)return;
    area.replaceChildren(html('h3','学习试行计划'));
    if(r.paused){area.append(html('p','管事人已暂停。'));return;}
    area.append(html('p','仅显示你明确确认过的限时尝试。到期不会续期，不改长期画像，也不安排日历或通知。'));
    if(!r.plans.length)area.append(html('p','暂无已确认的试行。可以从符合条件的对话草案发起。'));
    for(const p of r.plans){
      const box=showTrialPlan(p);
      if(p.state==='active')box.append(twinButton('撤销试行',async()=>{
        if(!window.confirm('撤销这条试行？两条原话和历史记录仍会保留。'))return;
        try{await trial('revoke',{turn:p.turn,expected:p.id,confirm:true});await paintTrials(before);}
        catch(e){box.append(html('p',e.message));}
      }));
      area.append(box);
    }
    if(before)area.append(twinButton('回到最新',()=>paintTrials()));
    if(r.next)area.append(twinButton('更早的试行',()=>paintTrials(r.next)));
  }catch(e){if(seq===trialsDraw)area.replaceChildren(html('p',e.message));}
}
$('twin-trials').addEventListener('click',()=>paintTrials());
function trialApprove(turn,entry){
  const status=html('div','');status.setAttribute('aria-live','polite');
  entry.append(twinButton('预览确认试行',async()=>{
    try{
      const r=await trial('preview',{turn});
      if(r.paused){status.replaceChildren(html('p','管事人已暂停。'));return;}
      if(r.plan){status.replaceChildren(showTrialPlan(r.plan));return;}
      status.replaceChildren(html('p','确认后，从现在起保留 '+r.draft.weeks+' 周的试行记录。不会改写画像或写入日历。'),
        twinButton('确认保留为限时试行',async()=>{
          try{
            const saved=await trial('approve',{turn,stamp:r.stamp,confirm:true});
            status.replaceChildren(saved.plan?showTrialPlan(saved.plan):html('p','本次未确认。'));
          }catch(e){status.replaceChildren(html('p',e.message));}
        }));
    }catch(e){status.replaceChildren(html('p',e.message));}
  }),status);
}
function chatSkillCard(skill){
  const section=html('section','','chat-tool-card');
  const labels={applied:'已运行',list:'可用',checklist:'已载入步骤',missing:'未找到',
    'needs-topic':'待提供主题','no-evidence':'暂无可核对原文'};
  section.append(html('strong','Skill · '+skill.label),html('small',labels[skill.status]??'','muted'));
  if(skill.steps?.length){
    const details=html('details',''),list=html('ol','');
    details.append(html('summary','查看步骤'));
    for(const step of skill.steps)list.append(html('li',step));
    details.append(list);section.append(details);
  }
  if(skill.items?.length){
    const list=html('ul','');
    for(const skillItem of skill.items){
      const li=html('li',''),button=html('button',skillItem.label,'secondary');
      button.type='button';
      button.onclick=()=>{
        goToWorkbench('agent');
        const input=$('agent-message');
        input.value='/skill '+skillItem.name+' ';
        input.dispatchEvent(new Event('input'));
        input.focus();
      };
      li.append(button,html('span',' '+skillItem.description));list.append(li);
    }
    section.append(list);
  }
  return section;
}
function chatLookupCard(turn,lookup){
  const card=html('section','','chat-tool-card');
  const title=lookup.kind==='repo'?'公开仓库文档':'公开来源';
  card.append(html('strong',title+(lookup.provider?' · '+lookup.provider:'')));
  if(lookup.query&&['done','empty','running'].includes(lookup.status))card.append(html('p',lookup.query,'muted'));
  if(lookup.status==='done'){
    const list=html('ol','','chat-public-results');
    for(const source of lookup.results??[]){
      let url;try{url=new URL(source.url);}catch{continue;}
      if(url.protocol!=='https:'||url.username||url.password)continue;
      const item=html('li',''),link=html('a',source.title);
      link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';
      item.append(link);
      if(source.snippet)item.append(html('p',source.snippet,'muted'));
      list.append(item);
    }
    card.append(list);
    return card;
  }
  if(lookup.status==='empty'){card.append(html('p','没有找到公开来源。'));return card;}
  if(lookup.status==='running'){
    card.append(html('p','正在核对公开来源…'));
    card.append(twinButton('刷新结果',async()=>{
      const source=await api('/api/source/'+turn);
      if(source.dialogue?.externalLookup)card.replaceWith(chatLookupCard(turn,source.dialogue.externalLookup));
    }));
    return card;
  }
  if(lookup.status==='blocked'){
    card.append(html('p','请另发一条只包含公开关键词的查询。'));
    return card;
  }
  if(lookup.status==='disabled'){
    const control=html('a','打开联网设置','action-link secondary');control.href='/rep-integrations';
    card.append(html('p','本机联网查询已关闭。'),control);
    return card;
  }
  if(['offer','failed','changed'].includes(lookup.status)){
    if(lookup.status==='failed'||lookup.status==='changed')card.append(html('p',
      lookup.status==='changed'?'查询期间权限有变化，请重新核对后再查。':'外部服务暂时未返回可用结果。'));
    const form=html('form','','chat-public-form'),label=html('label','发送给 '+lookup.provider+' 的'+(lookup.kind==='repo'?'仓库名':'公开关键词'));
    const input=html('input'),button=html('button',lookup.status==='offer'?'查公开来源':'重试公开查询','secondary');
    const message=html('p','');
    message.setAttribute('role','status');
    input.type='search';input.required=true;input.maxLength=180;input.value=lookup.query??'';input.autocomplete='off';
    button.type='submit';
    label.append(input);form.append(label,button,message);card.append(form);
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      if(button.disabled||!input.value.trim())return;
      input.disabled=button.disabled=true;
      message.textContent='正在核对公开来源…';
      try{
        const result=await agent('external',{turn,kind:lookup.kind,provider:lookup.provider,query:input.value.trim(),confirm:true});
        card.replaceWith(chatLookupCard(turn,result.externalLookup));
      }catch(error){message.textContent=error.message;}
      finally{input.disabled=button.disabled=false;}
    });
  }
  return card;
}
function versionChangeLine(item,version,other,verb){
  const row=html('div','','change-side'),words=html('p','');
  if(other){
    const text=item.text,limit=Math.min(text.length,other.text.length);
    let left=0,end=0;
    while(left<limit&&text[left]===other.text[left])left++;
    while(end<limit-left&&text[text.length-end-1]===other.text[other.text.length-end-1])end++;
    if(left&&/[\uD800-\uDBFF]/u.test(text[left-1]))left--;
    if(end&&/[\uDC00-\uDFFF]/u.test(text[text.length-end]))end--;
    words.append(html('span',text.slice(0,left)),html('mark',text.slice(left,text.length-end)),html('span',text.slice(text.length-end)));
  }else words.textContent=item.text;
  if(!item.text)words.textContent='（空行）';
  row.append(html('strong',verb+' · v'+version+(item.changed?' · '+item.changed:'')+(item.visual?' · '+item.visual.label:item.cell?' · '+item.sheet+'!'+item.cell:'')),words);
  for(const [index,ref] of [item,...(item.more??[])].entries()){
    row.append(sourceButton((index?'续段':'打开原文')+(ref.visual?' · '+ref.visual.label:ref.page?' · 第 '+ref.page+' 页':'')+' · 第 '+ref.line+' 行',ref.id,ref.line));
  }
  return row;
}

function versionChanges(comparison,preview){
  const details=html('details','','version-changes'),out=html('div',''),state=html('p','','muted');
  const more=html('button','查看更多差异','secondary');
  more.type='button';more.hidden=true;
  state.setAttribute('role','status');
  details.append(html('summary','展开全文差异（'+comparison.total+' 处）'),out,state,more);
  let cursor=0,busy=false;
  async function load(){
    if(cursor===null||busy)return;
    busy=true;more.disabled=true;state.textContent='正在核对两个历史版本…';
    try{
      const params=new URLSearchParams({from:comparison.from,to:comparison.to,offset:cursor});
      const page=await api('/api/version-diff?'+params);
      if(!details.isConnected)return;
      for(const change of page.changes){
        const block=html('section','','version-change '+change.type);
        if(change.old)block.append(versionChangeLine(change.old,page.from,change.next,change.next?'修改前':'删除'));
        if(change.next)block.append(versionChangeLine(change.next,page.to,change.old,change.old?'修改后':'新增'));
        out.append(block);
      }
      cursor=page.next;more.hidden=cursor===null;
      state.textContent='已显示 '+out.children.length+' / '+comparison.total+' 处。';
    }catch(error){
      cursor=0;out.replaceChildren();state.textContent=error.message;more.hidden=false;more.textContent='重新核对';
    }finally{busy=false;more.disabled=false;}
  }
  details.addEventListener('toggle',()=>{
    preview.hidden=details.open;
    if(details.open&&!out.children.length)void load();
  });
  more.addEventListener('click',load);
  return details;
}

function drawTurns(turns){
  const list=$('agent-turns');list.replaceChildren();
  if(!turns.length)list.append(html('p','还没有对话。发第一条消息即可开始。','muted'));
  for(const row of turns){
    const t=html('div','','agent-turn');
    const question=html('div','','turn-question'),answer=html('div','','turn-answer');
    question.append(html('strong','你'),html('p',row.user));
    answer.append(html('strong','分身'),html('p',row.report?.header||row.reply||'原话已保存，回复还未完成。'));
    if(row.report){
      const comparison=row.report.comparison,preview=html('div','','version-preview');
      for(const entry of row.report.rows){
        const block=html('div','','project-quote');
        block.append(html('p',entry.text.replace(/ \[来源 \d+\]$/u,'')));
        if(entry.source)block.append(sourceButton('来源 '+entry.source+' · 第 '+entry.line+' 行',entry.source,entry.line));
        if(comparison&&/^(?:新增|删除|修改前|修改后) · /u.test(entry.text))preview.append(block);
        else answer.append(block);
      }
      if(comparison?.total)answer.append(preview,versionChanges(comparison,preview));
      else if(comparison)answer.append(html('p','可核对的文字没有变化。图片像素和排版未参与比较。','muted'));
    }
    if(row.answerModel)answer.append(html('small',row.answerModel.model,'muted'));
    if(row.project){
      const link=html('a',row.project.label+' · 项目 Wiki','action-link secondary');
      link.href='/wiki?'+new URLSearchParams({project:row.project.key});
      answer.append(link);
      if(row.correction)answer.append(twinButton('更正'+row.correction.field,()=>{
        const input=$('agent-message');
        if(!input.value.trim()){
          input.value=row.correction.prefix;
          input.dispatchEvent(new Event('input'));
        }
        input.focus();
      }));
    }
    t.append(question,answer);
    for(const c of row.archiveHybridCitations??[])t.append(sourceButton('核对历史原文第 '+c.line+' 行',c.source,c.line));
    for(const c of row.archiveAnswerCitations??[])t.append(sourceButton('核对历史回答第 '+c.line+' 行',c.source,c.line));
    const citations=row.report?[]:(row.answerModel?row.citationMap:row.personalCitations)??[];
    for(const c of citations){
      const label=citations.length>1?'来源 '+c.source+' · 第 '+c.line+' 行':'查看当时的原话';
      t.append(sourceButton(label,c.source,c.line));
    }
    if(row.archiveTitleCitation)t.append(sourceButton('打开历史聊天第 '+row.archiveTitleCitation.line+' 行',row.archiveTitleCitation.source,row.archiveTitleCitation.line));
    t.append(sourceButton('查看对话原文',row.id));
    if(row.chatSkill)t.append(chatSkillCard(row.chatSkill));
    if(row.externalLookup)t.append(chatLookupCard(row.id,row.externalLookup));
    if(row.pending){
      const retry=twinButton('仅用站内证据继续',async()=>{
        retry.disabled=true;
        try{
          await agent('recover',{source:row.id,confirm:true});
          await loadAgent();
          agentStatus('原话无需重发。已显示本轮保存的答复；这次恢复没有调用模型。');
        }catch(e){agentStatus(e.message);}
        finally{retry.disabled=false;}
      });
      t.append(retry);
    }
    if(row.draft){
      const d=row.draft,entry=html('details','');
      entry.append(html('summary','待核对试行草案 · '+d.weeks+' 周'),
        html('p',d.day+d.slot+' · '+d.topic+'。只保留为草案，不代表永久偏好。'));
      for(const [i,src] of d.evidence.entries())entry.append(sourceButton('核对第 '+(i+1)+' 条用户原话',src.source,src.line));
      trialApprove(row.id,entry);t.append(entry);
    }
    if(row.reply&&!personalMode)t.append(replyFeedback(row));
    if(row.reviewAvailable&&!personalMode)t.append(dialogueReviewPanel(row.id));
    list.append(t);
  }
  list.scrollTop=list.scrollHeight;
}
let localSession=null,localPermit=false,localPreparing=false,localTicket=0,localTurn=null,localHistory=null,workflowServer=null;
function localStatus(text){$('local-status').textContent=text;}
function paintWorkflowState(){
  if(!workflowServer)return;
  if(personalMode){
    $('workflow-state').textContent=workflowServer.profileEnabled?'自动记忆和原话召回已开启。内容仅在本机处理。':'自动记忆和召回已暂停。新原话仍会保存。';
    return;
  }
  const browser=!workflowServer.profileEnabled?'已暂停':localSession?.ready?'当前设备已准备':typeof Worker==='function'&&typeof WebAssembly==='object'?'当前设备尚未准备':'此浏览器不支持本机模型';
  $('workflow-state').textContent='证据问答：'+(workflowServer.profileEnabled?'可用':'已暂停')+' · 浏览器本机模型：'+browser+
    ' · 云端模型：'+(workflowServer.offline?'独立版禁用':workflowServer.modelReady?'已配置，尚未在此验证可用':'未接通或已暂停')+(workflowServer.offline?' · 关页整理：仅可短期授权本机进程。':' · 云端关页后自动整理：未启用。');
  if(!workflowServer.profileEnabled)$('workflow-coverage-result').replaceChildren();
}
function openWorkflowTool(e,target,outId){
  e.preventDefault();
  for(const id of ['flow-inbox','flow-timeline','flow-study'])$(id).setAttribute('aria-pressed',String($(id)===e.currentTarget));
  memoryReviewSeq++;learningDraw++;timelineRequest++;studyDraw++;
  $('memory-review').hidden=true;$('memory-review-result').replaceChildren();$('twin-stats').textContent='';
  const mode=e.currentTarget.id.slice('flow-'.length);
  $('knowledge-tools').open=false;
  for(const button of $('knowledge-tools').querySelectorAll('[data-memory-tool]'))button.hidden=button.dataset.memoryTool!==mode;
  const names={inbox:'待确认',timeline:'已确认的记忆',study:'复习清单'};
  const main=$('memory-results-title');
  if(main){main.hidden=false;main.textContent=names[mode];}
  for(const id of ['timeline-result','learning-result','twin-ledger'])
    if(id!==outId)$(id).replaceChildren();
  $(target).click?.();
}
$('flow-inbox').addEventListener('click',e=>openWorkflowTool(e,'learning-inbox','learning-result'));
$('flow-timeline').addEventListener('click',e=>openWorkflowTool(e,'cognitive-timeline','timeline-result'));
$('flow-study').addEventListener('click',e=>openWorkflowTool(e,'twin-reviews','twin-ledger'));
$('workflow-coverage').addEventListener('click',async ()=>{
  const area=$('workflow-coverage-result'),button=$('workflow-coverage');
  if(button.disabled)return;
  button.disabled=true;area.replaceChildren(html('p','正在统计本站已入库资料…'));
  try{
    const r=await api('/api/workflow/readiness',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({includeCoverage:true})});
    if(!r.coverage){area.replaceChildren(html('p','管事人已暂停，未读取覆盖统计。'));return;}
    const c=r.coverage;
    area.replaceChildren(html('p',(c.limited?'仅统计最近 '+c.limit+' 个版本范围；数量为范围内下限。':'已统计本站当前保存的资料版本。')+
      '这不是 ChatGPT 或 Dot 账号的完整清单，不含原附件。'),
      html('p','站内对话 '+c.dialogueThreads+' 轮 · 已确认主题 '+c.confirmedTopics+' 个 · 手工笔记 '+c.manualNotes+' 份。'),
      html('p','文档分块 '+c.documentParts+' 个（PDF 文字 '+c.pdfTextParts+'、本机 OCR 文字 '+c.ocrParts+'）。'),
      html('p','聊天档案分块 '+c.archiveParts+' 个；其中新版索引 '+c.indexedArchiveParts+'、标注归档 '+c.archivedMarkedParts+
        '，可按编号归并 '+c.identifiedArchiveChats+' 段新版聊天。另有 '+(c.archiveCopies??0)+' 份不完整节选，不计入原档案。'));
  }catch(e){area.replaceChildren(html('p',e.message));}
  finally{button.disabled=false;}
});
function paintLocal(){
  const offline=workflowServer?.offline===true;
  const canPrepare=localPermit&&typeof Worker==='function'&&typeof WebAssembly==='object'&&!!globalThis.crypto?.subtle;
  const blocked=!canPrepare||localPreparing||!!localSession?.ready;
  $('local-panel').hidden=!canPrepare;
  $('local-hosted-note').hidden=$('local-prepare').hidden=offline;
  $('local-offline-note').hidden=$('local-wasm-choice').hidden=!offline;
  $('local-prepare').disabled=offline||blocked;
  $('local-file').disabled=blocked;
  $('local-wasm').disabled=!offline||blocked;
  const hasGGUF=!!$('local-file').files?.length,hasWASM=!!$('local-wasm').files?.length;
  $('local-prepare-file').disabled=blocked||!hasGGUF||(offline&&!hasWASM);
  const step=$('local-offline-files');
  step.hidden=!offline||localPreparing||!!localSession?.ready;
  if(offline)step.textContent=hasGGUF&&hasWASM?'两份文件已选择，点击准备后才会校验。':
    '尚未选择'+(!hasGGUF&&!hasWASM?' WASM 运行文件和 GGUF 模型文件':!hasGGUF?' GGUF 模型文件':' WASM 运行文件')+'。不选也能直接用证据问答。';
  $('local-stop').disabled=!localPreparing&&!localSession?.ready&&!localTurn;
  const choice=$('agent-use-local');
  $('local-choice').hidden=!localSession?.ready||!localPermit;
  choice.disabled=agentBusy||!localPermit||!localSession?.ready;
  if(!localPermit||!localSession?.ready)choice.checked=false;
  const context=$('agent-local-context');
  const mayUse=choice.checked&&!!localSession?.ready&&localPermit;
  $('local-context-choice').hidden=!mayUse;
  context.disabled=!mayUse||agentBusy;
  if(!mayUse)context.checked=false;
  const history=$('agent-local-history'),canContinue=!personalMode&&mayUse&&(localHistory?.count??0)>0;
  $('local-history-choice').hidden=!canContinue;
  history.disabled=!canContinue||agentBusy;
  if(!canContinue)history.checked=false;
  $('local-clear-history').disabled=!(localHistory?.count||localTurn);
  paintWorkflowState();
}
function discardLocalHistory(){
  localHistory?.clear();
  $('agent-local-history').checked=false;
  const answer=$('agent-local-answer');answer.hidden=true;answer.replaceChildren();
}
function stopLocal(note=workflowServer?.offline?'已停止本机模型。证据问答可继续使用，不会切换到云端。':'已停止本机模型。'){
  localTicket++;localPreparing=false;localTurn?.abort();localSession?.stop();localSession=null;
  $('agent-use-local').checked=$('agent-local-context').checked=false;
  discardLocalHistory();
  localStatus(note);paintLocal();
}
async function prepareLocal(file=null,wasmFile=null){
  if(!localPermit||localPreparing||localSession?.ready)return;
  const ticket=++localTicket;localPreparing=true;paintLocal();
  try{
    const {createLocalSession}=await import('/local/session.mjs');
    if(ticket!==localTicket||!localPermit)return;
    localSession=createLocalSession({offlineOnly:workflowServer?.offline===true,onStage:s=>{if(ticket===localTicket)localStatus(s);}});
    await localSession.prepare({file,wasmFile});
    if(ticket===localTicket){
      if(personalMode){
        $('agent-use-local').checked=$('agent-local-context').checked=true;
        syncComposeScope();
      }
      localStatus(personalMode?'本页后续对话可使用本机模型和相关原话。':'本机模型已准备。你可以按次选择使用。');
    }
  }catch(e){if(ticket===localTicket){localSession=null;localStatus(e.message+(workflowServer?.offline?' 仍可用证据问答，不会切换到云端。':''));}}
  finally{if(ticket===localTicket){localPreparing=false;paintLocal();}}
}
$('local-prepare').addEventListener('click',()=>prepareLocal());
function selectedLocalFiles(){if(workflowServer?.offline&&!localPreparing&&!localSession?.ready)localStatus('');paintLocal();}
$('local-file').addEventListener('change',selectedLocalFiles);
$('local-wasm').addEventListener('change',selectedLocalFiles);
$('local-prepare-file').addEventListener('click',()=>{
  const file=$('local-file').files?.[0], wasmFile=$('local-wasm').files?.[0];
  if(file&&(workflowServer?.offline!==true||wasmFile))prepareLocal(file,wasmFile);
});
$('local-stop').addEventListener('click',()=>stopLocal());
$('local-clear-history').addEventListener('click',()=>{
  localTurn?.abort();discardLocalHistory();paintLocal();
  localStatus('已清空本页本机对话。之前已保存的用户原话未删除。');
});
const localPolicyChannel=typeof window!=='undefined'&&typeof window.BroadcastChannel==='function'?
  new window.BroadcastChannel('private-twin-model-policy'):null;
if(localPolicyChannel)localPolicyChannel.onmessage=({data})=>{
  if(data!=='paused')return;
  clearDialogueDecisions('管事人已暂停分身读取。');clearTurnSource();clearLearningForPause();clearRecoveryCompare();clearLocalReviewPicks();
  localPermit=false;stopLocal('管事人已在另一个页面暂停，本机模型已停。');
  loadAgent().catch(()=>{});
};
if(typeof window!=='undefined')window.addEventListener('pagehide',()=>{clearDialogueDecisions();clearTurnSource();clearLocalReviewPicks();localTurn?.abort();localSession?.stop();discardLocalHistory();});

window.addEventListener('twin:model-settings-changed',()=>void loadAgent().catch(()=>{}));
async function loadAgent(){
  const d=await agent('state');
  workflowServer=d;
  localPermit=d.profileEnabled===true;
  if(!localPermit){clearTurnSource();clearLocalReviewPicks();}
  if(!localPermit&&(localSession||localPreparing||localHistory?.count))stopLocal('管事人已暂停，本机模型已停。');
  if(d.profileEnabled===false){$('agent-model').textContent='管事人已暂停分身调用。还可以记录新对话，暂不检索记忆或调用模型。';}
  else if(personalMode){
    const model=d.personalRuntime?.dialogue;
    const status={ready:'语义索引可用',building:'正在建立语义索引',switching:'索引构建中，继续用原模型检索',updating:'正在补齐新资料的索引',
      'model-unavailable':'向量模型暂不可用，使用文字检索'};
    const label=model?(model.provider==='ollama'?'本机对话模型 '+model.model:'云端可按轮使用'):
      d.personalRuntime?.selectedDialogue?'所选模型暂不可用，使用证据问答':null;
    $('agent-model').textContent=[label,status[d.personalRuntime?.vector],
      '聊天时自动记住明确事实，相关时带上原话。'].filter(Boolean).join(' · ');
  }
  else if(d.offline){$('agent-model').textContent=d.hybridStatus==='available'?'本机混合检索已就绪：关键词和语义一起查历史聊天。':'本机独立版默认使用证据问答。'+(d.hybridStatus==='not-verified'?'混合检索会在提问时检查；未就绪时退回基础检索。':'也可选择两份校验通过的本机文件启用 CPU 模型，不联网。');}
  else if(!d.modelReady){$('agent-model').textContent=d.cloudStatus==='owner-disabled'?'这个空间已关闭云端回复。仍可使用站内证据，或手动准备本机模型。':d.cloudStatus==='model-required'?'已配置凭据，但未指定云端模型。继续使用站内证据或准备浏览器本机模型。':'默认是证据模式。云端模型未接通；也可在下方准备浏览器本机模型。';}
  else{$('agent-model').textContent='默认使用证据模式。已配置云端模型，尚未验证能否连接；只有你允许的这轮才尝试云端回复。';}
  const privateOn=localPermit&&d.hybridStatus==='private-configured';
  $('private-hybrid-choice').hidden=!privateOn;$('agent-private-hybrid').disabled=!privateOn;
  if(!privateOn)$('agent-private-hybrid').checked=false;
  $('agent-options').hidden=!d.modelReady;drawTurns(d.turns);paintLocal();syncComposeScope();
}
const agentStatus=s=>$('agent-status').textContent=s;
$('agent-use-model').addEventListener('change',()=>{
  if($('agent-use-model').checked)$('agent-use-local').checked=$('agent-private-hybrid').checked=false;
  $('agent-use-context').disabled=!$('agent-use-model').checked;
  if($('agent-use-context').disabled)$('agent-use-context').checked=false;
  paintLocal();
});
$('agent-use-local').addEventListener('change',()=>{
  if($('agent-use-local').checked){
    $('agent-use-model').checked=$('agent-use-context').checked=$('agent-private-hybrid').checked=false;$('agent-use-context').disabled=true;
  }
  paintLocal();
});
let scopeChoiceRun=0;
function clearScopeChoice(){
  scopeChoiceRun++;
  $('agent-scope-choice').hidden=true;
  $('agent-scope-options').replaceChildren();
  $('agent-scope-result').replaceChildren();
}
function offerScopeChoice(id,options){
  if(!localPermit||!Array.isArray(options?.titles)||(options.archiveTitle?(options.titles.length<2||options.titles.length>4):options.titles.length!==2)||
     options.titles.some(t=>typeof t!=='string')||typeof options.stamp!=='string')return;
  const box=$('agent-scope-choice'), picks=$('agent-scope-options'), out=$('agent-scope-result');
  const current=++scopeChoiceRun;
  box.hidden=false;
  const buttons=options.titles.map((title,i)=>{
    const button=html('button',title,'secondary');
    button.type='button';
    button.addEventListener('click',async()=>{
      if(!localPermit||scopeChoiceRun!==current||button.disabled)return;
      for(const b of buttons)b.disabled=true;
      out.replaceChildren(html('p','正在核对你选的资料…'));
      try{
        const r=await agent('scope-choice',{id,choice:i+1,stamp:options.stamp,confirm:true});
        if(!localPermit||scopeChoiceRun!==current||box.hidden)return;
        if(r.status==='no-quote'&&options.archiveTitle){
          out.replaceChildren(html('p','找到这段聊天，但没有可核对的原话。你可以另选一条。'));
          for(const b of buttons)b.disabled=false;
          return;
        }
        picks.replaceChildren();
        if(r.status!=='linked'||typeof r.text!=='string'||(r.choiceLabel??r.title)!==title||!Number.isSafeInteger(r.version)||!Number.isSafeInteger(r.line)){
          out.replaceChildren(html('p','资料、版本或权限已变化，或没有可引用的原文。请重新提问。'));return;
        }
        out.replaceChildren(html('strong',r.title),html('p','v'+r.version+' · 第 '+r.line+' 行','muted'),
          html('pre',r.text),...(r.archiveTitle?[...(r.attachmentOmitted?[html('p','原附件未导入。','muted')]:[]),sourceButton('打开第 '+r.line+' 行原话',r.source,r.line)]:[]),
          html('p','只显示这份资料的原文；没有调用模型或写入画像。','muted'));
      }catch(e){
        if(localPermit&&scopeChoiceRun===current&&!box.hidden){
          out.replaceChildren(html('p','没有读取这份资料。请重试。'));
          for(const b of buttons)b.disabled=false;
        }
      }
    });
    return button;
  });
  picks.replaceChildren(...buttons);
}
let turnSourceScope=null,turnSourceRead=0;
function clearTurnSource(){
  clearScopeChoice();
  turnSourceScope=null;turnSourceRead++;
  $('agent-source-inspect').hidden=true;
  $('agent-source-number').value='';$('agent-source-result').replaceChildren();$('agent-source-open').disabled=true;
}
$('agent-source-number').addEventListener('change',()=>{
  turnSourceRead++;$('agent-source-result').replaceChildren();
  $('agent-source-open').disabled=!turnSourceScope||!$('agent-source-number').value;
});
$('agent-source-open').addEventListener('click',async()=>{
  const turn=turnSourceScope,number=Number($('agent-source-number').value);
  if(!turn||!localPermit||![1,2,3].includes(number))return;
  const out=$('agent-source-result'),button=$('agent-source-open'),run=++turnSourceRead;
  const expected=turn.provided?.find(x=>x.number===number);
  if(turn.provided&&!expected){
    out.replaceChildren(html('p','本轮模型没有收到这个编号，未读取其他资料。'));return;
  }
  button.disabled=true;out.replaceChildren(html('p','正在核对这条来源…'));
  const current=()=>turnSourceScope===turn&&turnSourceRead===run&&localPermit&&!$('agent-source-inspect').hidden;
  try{
    const r=await agent('source-inspect',{id:turn.id,number,confirm:true,...(expected?{expected:{source:expected.source,line:expected.line}}:{})});
    if(!current())return;
    if(r.status!=='linked'){
      out.replaceChildren(html('p',r.status==='changed'?'权限或这条来源刚变化，没有显示原话。请重新发出查询核对。':'这轮没有可用的该编号，或核对权限已经到期。'));
      return;
    }
    const roles={user:'用户原话',assistant:'历史助手回复（不是你的原话或决定）',document:'文档',note:'笔记'};
    const state={decided:'已决定',planned:'计划',considering:'考虑中',preference:'偏好'};
    if(r.number!==number||!Object.hasOwn(roles,r.role)||typeof r.text!=='string'||!Number.isSafeInteger(r.line))
      throw Error('无法核对这个编号。');
    out.replaceChildren(html('strong','来源 '+number+' · '+roles[r.role]),
      html('p',r.title+' · v'+r.version+' · 第 '+r.line+' 行','muted'),html('pre',(r.truncatedBefore?'…':'')+r.text+(r.truncatedAfter?'…':'')),
      html('p','这是原文证据，不是模型结论，也不会写入画像。','muted'));
    if(r.kind==='approved-memory')out.append(html('p','本轮编号来自确认记忆（'+(state[r.state]??'状态未知')+'）；这里显示其原始证据。','muted'));
    if(r.attachmentOmitted)out.append(html('p','原附件未导入。','muted'));
  }catch(e){if(current())out.replaceChildren(html('p',e.message));}
  finally{if(current())button.disabled=false;}
});
function syncComposeScope(){
  $('compose-scope').textContent=$('agent-use-model').checked
    ?($('agent-use-context').checked?'本轮云端：发送消息与获准资料':'本轮云端：只发送这条消息')
    :$('agent-use-local').checked?'本轮使用浏览器模型':workflowServer?.personalRuntime?.dialogue?.provider==='ollama'?'本机 Ollama':
      $('agent-private-hybrid').checked?'本轮用私有混合检索':'本轮仅用站内资料';
}
for(const id of ['agent-use-model','agent-use-context','agent-use-local'])
  $(id).addEventListener('change',syncComposeScope);
$('agent-private-hybrid').addEventListener('change',()=>{
  if($('agent-private-hybrid').checked){
    $('agent-use-model').checked=$('agent-use-context').checked=$('agent-use-local').checked=false;
    $('agent-use-context').disabled=true;
  }
  paintLocal();syncComposeScope();
});
let pendingMessage=null, agentBusy=false;
$('agent-message').addEventListener('input',()=>{pendingMessage=null;});
$('agent-message').addEventListener('keydown',event=>{
  if(event.repeat||event.isComposing||event.key!=='Enter'||!(event.metaKey||event.ctrlKey)||event.altKey||event.shiftKey)return;
  event.preventDefault();if(!agentBusy&&event.currentTarget.value.trim())$('agent-form').requestSubmit();
});
$('agent-form').addEventListener('submit',async ev=>{
  ev.preventDefault();if(agentBusy)return;
  const box=$('agent-message'), message=box.value;
  if(!message.trim())return;
  clearTurnSource();
  pendingMessage??={id:crypto.randomUUID(),message};
  const payload={...pendingMessage,useModel:$('agent-use-model').checked,useContext:$('agent-use-context').checked,
    usePrivateHybrid:!$('agent-private-hybrid').disabled&&$('agent-private-hybrid').checked===true};
  $('agent-private-hybrid').checked=false;
  const wantsLocal=$('agent-use-local').checked===true;
  const wantsLocalContext=wantsLocal&&$('agent-local-context').checked===true;
  const wantsLocalHistory=wantsLocal&&$('agent-local-history').checked===true;
  if(!personalMode)$('agent-local-context').checked=false;
  $('agent-local-history').checked=false;
  const localAnswer=$('agent-local-answer');localAnswer.hidden=true;localAnswer.replaceChildren();
  agentBusy=true;box.disabled=$('agent-send').disabled=$('agent-options').disabled=true;paintLocal();
  agentStatus(!wantsLocal&&(workflowServer?.personalRuntime?.dialogue?.provider==='ollama'||payload.useModel)?
    '正在保存原话、查证据并生成答复…':'正在保存原话并查找相关资料…');
  try{
    let local=null,r;
    if(wantsLocal){
      const control=new AbortController();localTurn=control;paintLocal();
      const {turnWithLocalReply,createTransientHistory}=await import('/local/dialogue.mjs');
      localHistory??=createTransientHistory();
      local=await turnWithLocalReply({...pendingMessage,confirmLocal:true,confirmLocalContext:wantsLocalContext,
        confirmLocalHistory:wantsLocalHistory,previousTurns:localHistory.selected(wantsLocalHistory),signal:control.signal},{
        record:p=>agent('chat',personalMode?{...p,skipPersonalModel:true}:p),permit:p=>agent('local-permit',p),
        runLocal:(text,options)=>{
          if(!localPermit||!localSession?.ready)throw Error('本机模型不可用。');
          agentStatus('原话已保存，正在本机生成回复…');return localSession.runLocal(text,options);
        }});
      if(['paused','policy-changed','policy-unavailable'].includes(local.reason))discardLocalHistory();
      r=local.evidence;
    }else r=await agent('chat',payload);
    const savedTurnID=payload.id;
    pendingMessage=null;box.value='';
    if(!personalMode)$('agent-use-local').checked=$('agent-local-context').checked=false;
    $('agent-use-model').checked=$('agent-use-context').checked=false;$('agent-use-context').disabled=true;syncComposeScope();
    const statusMessage=r.clarification?'已保存原话。下方是站内追问或试行草案，没有写入画像。':wantsLocal?(local?.replyKind==='selected-trial-quote'?'已保存这轮提问。下方直接显示你允许续接的原话。':local?.replyKind==='confirmed-decision'?'已保存提问。下方只核对本轮获准的确认记忆，没有调用模型。':local?.reason==='decision-changed'?'核对时确认记忆刚变化，请重新提问；没有显示旧结果。':local?.localReply?'原话已保存，本机回复不会写入站点。':local?.reason==='citation-mismatch'?'原话已保存。本机回复引用了未提供的资料，未显示；保留站内证据。':'原话已保存。本机回复未完成，保留证据模式，未切换到云端。'):r.cloudIssue==='evidence-changed'?'模型使用的资料在核对期间变化，旧草稿未显示；保留原话和站内证据。':r.cloudIssue==='invalid-citation'?'模型回复使用了未提供的引用，已拦截。原话保留，显示站内证据。':r.mode==='fallback'?'云端模型未返回可用答复，已保留原话，并显示证据模式的结果。':'已保存这轮对话。';
    const localEvidenceNotice=local?.reason==='personal-memory'?'已保存这轮对话。':
      local?.reason==='no-evidence'?'已保存原话。本轮没找到可核对的资料，未让模型猜。可以补充项目名或资料里的关键词再问。':
      local?.reason==='evidence-changed'?'已保存原话。生成期间资料发生变化，没有显示旧回复，请重新提问。':
      local?.reason==='uncited-title-draft'?'已找到你点名的资料。本机模型没有给出可核对的引用，只显示原文。':null;
    const personalNotice=r.personalModelIssue?'生成回复暂不可用，已保留原话和可核对的证据。':
      r.retrievalStatus==='semantic'?'已从本机语义索引找回相关原文。':
      r.retrievalStatus==='mixed'?'已结合关键词和本机语义检索找回原文。':
      r.retrievalStatus==='index-pending'?'原话已保存，后台正在更新语义索引。':null;
    agentStatus((personalNotice??localEvidenceNotice??(r.retrievalStatus==='basic-fallback'?'本轮未跑通双路检索，已退回基础证据查找。':r.retrievalStatus==='hybrid'?'本轮已完成关键词和语义检索，引用以当前原文为准。':statusMessage))+(r.choices?'发现 '+r.choices+' 条候选。你可以核对原话，再决定是否写入记忆。':''));
    await loadAgent();
    if(personalMode)window.dispatchEvent(new CustomEvent('twin:projects-changed'));
    if(localPermit&&(!payload.useModel||r.scopeOptions?.archiveTitle)&&!wantsLocal&&r.scopeOptions&&r.mode==='evidence'){
      offerScopeChoice(savedTurnID,r.scopeOptions);
    }else if(!personalMode&&localPermit&&!payload.useModel&&!r.clarification&&r.mode!=='paused'&&!localTurn?.signal.aborted){
      turnSourceScope={id:savedTurnID,provided:wantsLocalContext&&local?.localReply?local.providedReferences:undefined};
      $('agent-source-inspect').hidden=false;
    }
    if(!personalMode&&(local?.localReply||local?.historyEligible)&&localPermit&&!localTurn?.signal.aborted)localHistory?.remember(message);
    if(local?.localReply&&localPermit&&!localTurn?.signal.aborted){
      const exactQuote=local.replyKind==='selected-trial-quote';
      const exactDecision=local.replyKind==='confirmed-decision';
      localAnswer.replaceChildren(html('strong',exactDecision?'已确认决定核对 · 非模型生成 · 仅本页可见':exactQuote?'本页原话 · 非模型生成 · 仅本页可见':'本机回复 · 尚未核实 · 仅本页可见'));
      const conflict=local.weekdayConflict;
      if(exactQuote)localAnswer.append(html('pre',local.localReply),html('p','直接显示你本轮允许续接的一条原话，没有调用模型，也没有写入画像。','muted'));
      else if(conflict?.kind==='trial-weekday-conflict'){
        const original=html('pre',conflict.original);
        const draft=html('details','');
        draft.append(html('summary','查看未核实的模型回复'),html('p',local.localReply));
        localAnswer.append(html('p','星期与原话不符。先以原话为准；系统没有改写回复或记忆。'),
          html('p',conflict.from==='current'?'你在本轮写的原话：':'本轮允许读取的较早原话：'),original,draft);
      }else localAnswer.append(html('p',local.localReply));
      if(wantsLocalContext&&!exactDecision)localAnswer.append(html('p',local.referenceCount?'本轮在本机读取 '+local.referenceCount+' 条参考。模型回复仍可能有误，以原文为准。':'本轮没有找到可用的相关资料。','muted'));
      if(local.historyCount&&!exactQuote)localAnswer.append(html('p',personalMode?'本轮结合了最近 '+local.historyCount+' 条你的原话。':'本轮续接本页 '+local.historyCount+' 条你的原话（每条最多 140 字），没有把旧模型回复交给模型。','muted'));
      if(local.referenceCount&&!local.linkedReferences?.length)localAnswer.append(html('p','这段回复没有给出可点回的来源，不能当作有原文支持的结论。','muted'));
      for(const r of local.linkedReferences??[])localAnswer.append(sourceButton('核对引用 '+r.number,r.source,r.line));
      if(local.providedReferences?.length){
        const inspect=html('details');
        inspect.append(html('summary','核对本轮提供的原文'),html('p','这些是你允许本机读取的摘录。提供了原文不代表它支持回复里的每个结论。','muted'));
        for(const r of local.providedReferences)inspect.append(sourceButton('查看原文 '+r.number,r.source,r.line));
        localAnswer.append(inspect);
      }
      localAnswer.hidden=false;
    }
    if(r.choices&&!personalMode){
      const open=twinButton('核对本轮记忆候选',()=>reviewSourceMemory({id:r.id}));
      $('agent-status').append(open);
    }
    await refresh();
  }catch{
    $('agent-use-model').checked=$('agent-use-context').checked=$('agent-use-local').checked=false;
    $('agent-use-context').disabled=true;
    let receipt;
    try{receipt=await agent('receipt',{id:payload.id});}catch{/* no acknowledgement; do not claim failure to save */}
    if(receipt?.status==='settled'||receipt?.status==='saved'){
      pendingMessage=null;box.value='';
      try{
        await loadAgent();
        agentStatus(receipt.status==='settled'?'答复已保存，可在对话里查看；原话无需重发。':'原话已保存，回复还未完成。可在该轮下方仅用站内证据继续。');
      }catch{agentStatus('原话已保存。刷新后可在最近对话查看，不用重新发送。');}
    }else if(pendingMessage){
      agentStatus('暂未确认原话是否保存。输入框保留原话；直接重试沿用这次编号，默认不调用模型。刷新前请先复制未确认的内容。');
    }else agentStatus('原话和站内答复已保存。刷新后可在最近对话查看。');
  }
  finally{localTurn=null;agentBusy=false;box.disabled=$('agent-send').disabled=$('agent-options').disabled=false;paintLocal();box.focus?.();}
});
loadAgent().catch(e=>agentStatus(e.message));

const governor=(op,p={})=>api('/api/governor/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
const consultationAPI=(action,p={})=>governor('consultation',{action,...p});
let consultationDrawer=0;
function openConsultation(turn,run){
  $('governance').querySelector('details').open=true;
  const queue=$('governor-queue');goToWorkbench(queue.id);queue.open=true;
  return paintConsultations({turn,run});
}
const stageLabel={checkpoint:'待整理',proposed:'待管事人裁决',approved:'已允许，待交回对话',checked:'已交回对话',rejected:'未允许交回',revoked:'已撤销'};
async function paintConsultations(selected=null){
  const area=$('governor-queue-result'),seq=++consultationDrawer;
  area.replaceChildren(html('p','正在读取证据交接…'));
  try{
    const data=await consultationAPI(selected?'view':'list',selected??{});
    if(seq!==consultationDrawer)return;
    if(data.paused){area.replaceChildren(html('p','管事人已暂停，未读取证据。'));return;}
    if(!selected){
      area.replaceChildren(html('p',data.runs.length?'最近的未过期流程（优先显示待裁决和待交回，最多 20 条）。':'没有未过期的证据交接。'));
      for(const t of data.runs)area.append(twinButton('对话 #'+t.turn+' · '+(stageLabel[t.state]??t.state),()=>paintConsultations({turn:t.turn,run:t.id})));
      return;
    }
    const r=data.review;
    area.replaceChildren(twinButton('返回交接队列',()=>paintConsultations()));
    if(!r||r.id!==selected.run||['changed','expired'].includes(r.state)){
      area.append(html('p','这次交接已变化或失效，请回到交接队列。'));return;
    }
    area.append(html('p','对话 #'+selected.turn+' · '+(stageLabel[r.state]??r.state)),sourceButton('核对对话原话',selected.turn));
    if(r.state==='checkpoint'){
      area.append(html('p','尚未核对资料。请先从对话发起整理。'),
        curatorClueForm(async clue=>{
          try{await agent('review',{...selected,action:'curate',confirm:true,...(clue?{clue}:{})});await paintConsultations(selected);}
          catch(e){area.append(html('p',e.message));}
        }));
    }
    if(['proposed','approved','checked'].includes(r.state)){
      area.append(html('p',r.removed?'资料已更新、删除或不再适用；不能沿用旧版本继续交接。':r.refs.length?'下面仅为候选证据，不能据此自动改写记忆。':'没有可引用的原文；交回也只会说明证据不足。'));
      if(r.comparison)area.append(renderHandoffDecision(r.comparison,()=>consultationAPI('view',selected)));
      else for(const x of r.refs)area.append(sourceButton(consultationPointerLabel(x)+'第 '+x.line+' 行 · 版本 '+x.version,x.source,x.line));
    }
    async function act(action,decision){
      if(!window.confirm(action==='revoke'?'撤销交接？原话、原回复和已确认记忆均不变。':
        decision==='reject'?'不允许交回这次整理结果？原回复仍保留。':'允许把本次候选原文交回对话查看？不会把它们确认成记忆。'))return;
      try{await consultationAPI(action,{...selected,decision,confirm:true});await paintConsultations(selected);await loadAgent();}
      catch(e){area.append(html('p',e.message));}
    }
    if(r.state==='proposed'){
      if(!r.removed)area.append(twinButton('管事人：允许交回',()=>act('decide','approve')));
      area.append(twinButton('管事人：不允许交回',()=>act('decide','reject')));
    }
    if(r.state==='approved'&&!r.removed)area.append(twinButton('交回对话并查看原文',async()=>{
      try{await agent('review',{...selected,action:'resume',confirm:true});await paintConsultations(selected);await loadAgent();}
      catch(e){area.append(html('p',e.message));}
    }));
    if(['proposed','approved','checked'].includes(r.state))area.append(twinButton('撤销交接',()=>act('revoke')));
  }catch(e){if(seq===consultationDrawer)area.replaceChildren(html('p',e.message),twinButton('返回交接队列',()=>paintConsultations()));}
}
$('governor-queue-load').addEventListener('click',()=>paintConsultations());
async function paintGovernance(){
  const result=$('governor-result');
  try{
    const {policy,cases,profile,modelConfigured}=await governor('state');
    const action=policy.enabled?'暂停分身调用':'恢复分身调用';
    const button=twinButton(action,async()=>{
      const copy=policy.enabled?'仅保存之后的对话原文，不调用模型、不读取画像。历史资料仍保留。':'对话 Agent 可重新使用已确认记忆；云端传输仍需本轮同意。';
      if(!window.confirm(copy+'确认'+action+'？'))return;
      try{await governor('policy',{enabled:!policy.enabled,expected:policy.revision,confirm:true});if(policy.enabled){clearDialogueDecisions('管事人已暂停分身读取。');clearTurnSource();clearLearningForPause();clearRecoveryCompare();clearLocalReviewPicks();localPermit=false;stopLocal('管事人已暂停，本机模型已停。');localPolicyChannel?.postMessage('paused');}await paintGovernance();await loadAgent();}
      catch(e){result.prepend(html('p',e.message));}
    });
    result.replaceChildren(html('p','分身调用：'+(policy.enabled?'允许':'已暂停')+' · 云端模型：'+(modelConfigured?'已配置':'未配置')),button,html('h3','当前画像（已确认记忆）'));
    const facts=html('ul','');facts.append(...profile.map(memoryEntry));
    result.append(profile.length?facts:html('p','等你确认有证据的记忆，画像才会出现。'));
    const requests=html('ul','');
    for(const c of cases)requests.append(html('li',(c.role==='dialogue'?'对话 Agent':'整理 Agent')+' · '+c.reason+'：'+c.action));
    result.append(html('h3','已处理的问题类型'),cases.length?requests:html('p','暂时没有升级给管事人的问题。'));
  }catch(e){result.replaceChildren(html('p',e.message));}
}
$('governor-load').addEventListener('click',paintGovernance);

const control=(op,p={})=>api('/api/control/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
function relatedFeedbackGroup(turn,citation){
  const wrap=html('details',''),label=html('label','只应用到另一个明确问法'),question=html('input',''),preview=html('div','');
  question.type='text';question.maxLength=100;question.placeholder='例如：看板现在是什么状态？';
  preview.setAttribute('aria-live','polite');
  label.append(question);
  const frameLabel=html('label','','toggle'),frames=html('input','');frames.type='checkbox';
  frameLabel.append(frames,document.createTextNode('也适用于原样问法前加「顺带问一下」「麻烦帮我确认」或「我想再核对一下」（用冒号或逗号隔开）'));
  let sequence=0;
  const invalidate=()=>{sequence++;preview.replaceChildren();};
  question.addEventListener('input',invalidate);frames.addEventListener('change',invalidate);
  const check=twinButton('预览对引用的影响',async()=>{
    const seq=++sequence, input=question.value;
    preview.replaceChildren(html('p','正在对比检索结果…'));
    try{
      const p={turn,citation,phrase:input,frames:frames.checked};
      const r=await control('link',{...p,action:'preview'});
      if(seq!==sequence)return;
      const counts=s=>s.originals.length+' 条原文、'+s.memories.length+' 条已确认记忆';
      const save=twinButton(p.frames?'确认此问法及固定礼貌开头':'确认只对这个问法生效',async()=>{
        if(seq!==sequence||input!==question.value)return;
        try{
          await control('link',{...p,action:'enable',stamp:r.stamp,confirm:true});
          preview.replaceChildren(html('p','已启用所选问法范围，原话和画像不变。可在管事人面板停用。'));
        }catch(e){preview.replaceChildren(html('p',e.message));}
      });
      preview.replaceChildren(html('p','「'+r.phrase+'」：将不再使用引用 #'+citation+'。'),
        html('p','之前：'+counts(r.before)+'；之后：'+counts(r.after)+'。'+(r.after.known?'':'之后没有支持材料，分身会说明不知道。')));
      if(r.example)preview.append(html('p','例如「'+r.example.question+'」：'+counts(r.example.before)+' → '+counts(r.example.after)+'。'));
      if(r.after.originals.length){
        const originals=html('div','','actions');
        for(const item of r.after.originals)originals.append(sourceButton('查看保留的证据 #'+item.id,item.id,item.line));
        preview.append(originals);
      }
      preview.append(save);
    }catch(e){if(seq===sequence)preview.replaceChildren(html('p',e.message));}
  });
  wrap.append(html('summary','让一个其他问法也不用这条引用'),html('p','先对原问题停用这条引用，再输入一个问法。系统不会自动猜测近义问法。'),label,frameLabel,check,preview);
  return wrap;
}
function feedbackVerification(rule){
  const box=html('details',''), out=html('div','');
  out.setAttribute('aria-live','polite');
  const fieldFor=(text,placeholder)=>{
    const label=html('label',text), input=html('input','');
    input.type='text';input.maxLength=100;input.placeholder=placeholder;
    label.append(input);return [label,input];
  };
  const [heldLabel,held]=fieldFor('换一种问法','用你自己的措辞重问同一件事');
  const [controlLabel,negative]=fieldFor('无关对照','问另一件不相关的事');
  let sequence=0;
  for(const field of [held,negative])field.addEventListener('input',()=>{
    sequence++;out.replaceChildren();run.disabled=!held.value.trim()||!negative.value.trim();
  });
  const describe=(title,result)=>{
    const section=html('div',''), links=html('div','','actions');
    section.append(html('p',title+'：'+(result.known?result.originals.length+' 条原文、'+result.memories.length+' 条已确认记忆':'没有匹配的资料')));
    for(const item of result.originals)links.append(sourceButton('原文 #'+item.id+' · 第 '+item.line+' 行',item.id,item.line));
    for(const item of result.memories)links.append(sourceButton('记忆所据原文 #'+item.source+' · 第 '+item.line+' 行',item.source,item.line));
    if(links.childElementCount)section.append(links);
    return section;
  };
  const run=twinButton('对照检索（不保存）',async()=>{
    const seq=++sequence;
    out.replaceChildren(html('p','正在用同一批证据对照…'));run.disabled=true;
    try{
      const input={id:rule.id,heldOut:held.value,control:negative.value};
      const {cases,stamp}=await control('link',{action:'probe',...input});
      if(seq!==sequence)return;
      out.replaceChildren();
      for(const [i,c] of cases.entries()){
        const match=c.matched==='wrapper'?'命中固定礼貌开头':c.matched==='exact'?'命中指定问法':'没有命中这条规则';
        const reason=c.alsoExcluded?'；另有规则仍排除同一来源':'';
        out.append(html('h4',i?'无关对照':'换一种问法'),
          html('p',match+'；'+(c.changed?'引用结果有变化':'引用结果不变')+reason+'。'),
          describe('仅假设移除这条规则',c.without),describe('当前实际检索',c.current));
      }
      const state=html('p',''), save=twinButton('确认仅保存这次统计',async()=>{
        if(seq!==sequence)return;
        try{
          await control('link',{action:'metric-save',...input,stamp,confirm:true});
          if(seq!==sequence)return;
          save.remove();state.textContent='已保存。未保留测试问法、引用原文或原文编号。';
        }catch(e){if(seq===sequence)state.textContent=e.message;}
      });
      out.append(html('p','可另行确认，只保留两组引用数量、结果有没有变化、规则启用版本和时间。保存前会重新核对。','muted'),save,state);
    }catch(e){if(seq===sequence)out.replaceChildren(html('p',e.message));}
    finally{if(seq===sequence)run.disabled=!held.value.trim()||!negative.value.trim();}
  });
  run.disabled=true;
  box.append(html('summary','用两种问题验证这条规则'),
    html('p','只对照对话中的证据检索，不生成回复。两边用同一批证据，只假设移除这一条规则。问题不会保存，也不会扩展这条规则。'),
    heldLabel,controlLabel,run,out);
  return box;
}
async function paintFeedbackRules(){
  const area=$('control-result');
  try{
    const {rules,limited}=await control('link',{action:'list'});
    area.replaceChildren(html('h3','按问法纠正过的引用'),
      html('p','影响站内对话和查证据时的引用。停用规则不会删除任何原话。'));
    if(limited)area.append(html('p','只显示最近 100 条规则状态。'));
    if(!rules.length)area.append(html('p','没有需要管理的规则。'));
    for(const rule of rules){
      const row=html('div','','twin-result');
      row.append(html('p','「'+rule.phrase+'」'+(rule.frames?'（含固定礼貌开头）':'')+' · '+(rule.active?'已生效':'未生效：原问题的规则已变化')),
        sourceButton('查看被排除的原文',rule.source),sourceButton('查看最初的回复',rule.turn),
        twinButton('停用此问法的规则',async()=>{
          try{await control('link',{action:'disable',id:rule.id,confirm:true});await paintFeedbackRules();}
          catch(e){row.append(html('p',e.message));}
        }));
      if(rule.active)row.append(feedbackVerification(rule));
      area.append(row);
    }
  }catch(e){area.replaceChildren(html('p',e.message));}
}
async function paintFeedbackMetrics(){
  const area=$('control-result'),loading=html('p','正在检查历史验证统计…');
  area.replaceChildren(loading);
  try{
    const {receipts}=await control('link',{action:'metric-list'});
    if(!area.contains(loading))return;
    area.replaceChildren(html('h3','已保存的纠错验证统计'),
      html('p','这里是当时两种问法的统计，不证明现在仍有同样效果；不含问法或引用原文。'),
      twinButton('返回问法规则',paintFeedbackRules));
    if(!receipts.length)area.append(html('p','还没有保存过验证统计。'));
    const explain=(title,m)=>html('p',title+'：假设移除规则 '+m.without[0]+' 条原文、'+m.without[1]+' 条记忆；当时实际 '+m.current[0]+
      ' 条原文、'+m.current[1]+' 条记忆；'+(m.changed?'引用结果有变化':'引用结果不变')+'。');
    for(const m of receipts){
      const box=html('article','','twin-result');
      const state={active:'当时结果；对应规则仍生效',paused:'当时结果；读取已暂停',inactive:'当时结果；对应规则已失效或替换'}[m.state];
      box.append(html('h4','规则启用版本 #'+m.activation),html('p',chronologyDate(m.at)+' · '+state,'muted'),
        explain('换一种问法',m.held),explain('无关对照',m.control),twinButton('删除这条历史统计',async()=>{
          if(!window.confirm('删除这条验证统计？规则、原话和画像不受影响。'))return;
          try{await control('link',{action:'metric-remove',id:m.id,confirm:true});await paintFeedbackMetrics();}
          catch(e){box.append(html('p',e.message));}
        }));
      area.append(box);
    }
  }catch(e){if(area.contains(loading))area.replaceChildren(html('p',e.message));}
}
$('control-links').addEventListener('click',paintFeedbackRules);
$('control-metrics').addEventListener('click',paintFeedbackMetrics);
function replyFeedback(row){
  const id=row.id;
  const details=html('details',''), box=html('div','','actions'), report=html('p','');report.setAttribute('role','status');
  details.append(html('summary','这条回复有问题'),box,report);
  for(const [kind,title] of [['evidence','引用不支持答案'],['outdated','记忆过期'],['unhelpful','没有帮助']]){
    const button=twinButton(title,async()=>{
      try{await control('feedback',{source:id,kind});box.replaceChildren();report.textContent='反馈已计入管事人的待改进记录，没有改写原话或画像。';}
      catch(e){report.textContent=e.message;}
    });
    box.append(button);
  }
  const citations=[...new Set([...row.reply.matchAll(/\[来源 (\d{1,14})\]/gu)].map(m=>Number(m[1])))];
  for(const citation of citations){
    const group=html('div','','actions');
    const pointer=(row.citationMap??row.draft?.evidence)?.find(x=>x.source===citation);
    group.append(sourceButton('核对引用 #'+citation+(pointer?' · 第 '+pointer.line+' 行':''),citation,pointer?.line,pointer?.span??undefined),twinButton('下次同一问题不用这条引用',async()=>{
      await control('feedback',{source:id,citation,kind:'evidence'});
      report.textContent='已记录。重问同一个问题时会跳过这条引用；原文和其他问题不受影响。';
    }),twinButton('恢复这条引用',async()=>{
      await control('feedback',{source:id,citation,kind:'evidence',active:false});
      report.textContent='已恢复这条引用。';
    }));
    details.append(group,relatedFeedbackGroup(id,citation));
  }
  return details;
}
$('cloud-curation-status').addEventListener('click',async ()=>{
  const area=$('control-result'),button=$('cloud-curation-status');
  if(button.disabled)return;
  button.disabled=true;
  const loading=html('p','正在检查后台整理状态…');
  area.replaceChildren(loading);
  try{
    const r=await api('/api/workflow/unattended');
    if(!area.contains(loading))return;
    const list=html('ol','');
    list.append(
      html('li','后台身份：未接通。后台任务能访问站点，不等于能证明是你或能读取你的资料。'),
      html('li','资料授权：当前没有关页后的授权入口。将来只能使用你明确选定的聊天档案版本，可撤销；计划限制为 '+r.proposedLimits.maxGrantHours+' 小时内最多 '+r.proposedLimits.maxVersions+' 个版本，每批最多 '+r.proposedLimits.maxVersionsPerBatch+' 个。'),
      html('li','执行与记录：没有启用本站后台任务或写入。将来只允许生成待审核候选，并记录每批处理结果；不会自动确认画像、发送到模型或改动原文。')
    );
    area.replaceChildren(html('h3','关页后的自动整理：未启用'),
      html('p',r.governor==='paused'?'管事人已暂停。':'管事人当前开启，但这不等于允许后台处理。'),list,
      html('p','现在可用的是「整理所选聊天档案」：在本页选定资料并分批处理，关闭页面后不继续。进度汇报不是知识库整理任务。'));
  }catch(e){if(area.contains(loading))area.replaceChildren(html('p',e.message));}
  finally{button.disabled=false;}
});
$('cloud-curation-check').addEventListener('click',async ()=>{
  const area=$('control-result');
  try{
    const r=await control('cloud-dry-run');
    area.replaceChildren(html('h3','后台整理权限演练'),
      html('p',r.passed+' / '+r.total+' 项模拟检查通过。演练只用虚构资料，未读取或改动你的知识库。'),
      html('p','无人值守整理尚未启用。只有本页整理可以使用你已选的真实资料。'));
  }catch(e){area.replaceChildren(html('p',e.message));}
});
$('control-count').addEventListener('click',async ()=>{
  const area=$('control-result');
  try{
    const r=await control('run'), ul=html('ul','');
    for(const x of r.items)ul.append(html('li',x.label+'：'+x.count+' 次 · 最近 '+new Date(x.last).toLocaleString('zh-CN')));
    area.replaceChildren(r.items.length?ul:html('p','尚无运行记录。'));
  }catch(e){area.replaceChildren(html('p',e.message));}
});
$('control-check').addEventListener('click',async ()=>{
  const area=$('control-result');
  try{
    const r=await control('checks'), ul=html('ul','');
    for(const x of r.checks)ul.append(html('li',(x.passed?'通过：':'未通过：')+x.name));
    area.replaceChildren(html('p','规则自检 v'+r.version+'：'+r.checks.filter(x=>x.passed).length+'/'+r.checks.length+' 通过。只检验规则，不代表模型质量。'),ul);
  }catch(e){area.replaceChildren(html('p',e.message));}
});

$('twin-changes').addEventListener('click',async ()=>{
  const area=$('twin-ledger'), loading=html('p','正在检查最近对话…');
  area.replaceChildren(loading);
  try{
    const {paused,scanLimit,changes}=await twin('changes');
    if(!area.contains(loading))return;
    area.replaceChildren(html('h3','对话里的待确认变化'));
    if(paused){area.append(html('p','管事人已暂停读取画像，未检查对话。'));return;}
    area.append(html('p','检查最近 '+scanLimit+' 条已回复的站内对话，只找明确标了主题的原话。不调用模型，不写入画像。'));
    if(!changes.length){area.append(html('p','没找到需要核对的变化。'));return;}
    for(const c of changes){
      const box=html('div','','twin-result');
      const kind={new:'新主题',change:'可能有变化',tentative:'尚在考虑，不取代当前记忆'}[c.kind];
      box.append(html('strong',c.topic+' · '+kind),html('p','新的原话：'+c.quote),sourceButton('查看新的原话',c.source,c.line,c.span));
      if(c.current)box.append(html('p','当前记忆 v'+c.current.revision+'（'+twinLabels[c.current.state]+'）：'+c.current.value),
        sourceButton('查看当前记忆的原话',c.current.source,c.current.line,c.current.span));
      box.append(twinButton('核对并选择是否写入',()=>reviewSourceMemory({id:c.source},c.line)));
      area.append(box);
    }
  }catch(e){if(area.contains(loading))area.replaceChildren(html('p',e.message));}
});

const learning=(op,p={})=>api('/api/learning/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
let learningBackfillCursor=null,learningDraw=0;
function clearLearningForPause(){
  learningDraw++;memoryReviewSeq++;
  $('memory-review-result').replaceChildren();$('memory-review').hidden=true;dismissDialogueProof(false);
  const box=$('learning-result');
  if(box.childNodes.length)box.replaceChildren(html('p','管事人已暂停读取学习记录。'));
}
function inboxChange(c){
  const block=html('details',''),cols=html('div','','timeline-columns memory-comparison');
  const before=html('section','','compare-side current-side'),after=html('section','','compare-side candidate-side');
  block.append(html('summary',c.topic+(c.kind==='tentative'?'：有新想法，不覆盖当前决定':'：与已确认记忆不同')));
  before.append(html('h4','当前已确认'),html('p','v'+c.current.revision+' · '+twinLabels[c.current.state],'muted'),
    html('p',c.current.value,'compare-value'),sourceButton('定位当前记忆的原话',c.current.source,c.current.line,c.current.span));
  after.append(html('h4','新候选 · 未写入'),html('p',twinLabels[c.state]??'未标注','muted'),
    html('blockquote',c.quote,'proof-quote'),sourceButton('定位新原话',c.source,c.line,c.span));
  cols.append(before,after);block.append(cols,html('p','只比较明确同主题的原话。你的画像没有被更改。','muted'));
  return block;
}
async function showLocalChangeCheck(box,seq,data=null){
  try{
    const state=data??await learning('local-check',{action:'view'});
    if(seq!==learningDraw)return;
    box.replaceChildren(html('p','本机差异检查：只核对待审核首批（最多 16 条）里的站内对话和已确认记忆。不改画像，不上传内容。','muted'));
    if(state.state==='paused'){box.append(html('p','管事人已暂停。'));return;}
    if(state.limit===2){
      box.append(html('p','本轮已完成 '+state.checks.length+' / 2 次。结果是当时的数量，不代表全部历史。'));
      for(const [n,tick] of state.checks.entries())box.append(html('p','第 '+(n+1)+' 次 · '+new Date(tick.at).toLocaleTimeString('zh-CN')+' · '+tick.differences+' 项差异'));
      if(state.state==='queued')box.append(html('p','下次约 '+new Date(state.nextAt).toLocaleTimeString('zh-CN')+'；最晚 '+
        new Date(state.expiresAt).toLocaleTimeString('zh-CN')+' 停止。'));
    }else if(state.state==='complete')box.append(html('p','上次检查发现 '+state.differences+' 项差异。只是当时的数量，不代表全部历史。'));
    if(state.state==='failed')box.append(html('p','检查中断，未完成的检查未生成结果。'));
    if(state.state==='expired')box.append(html('p','许可窗口内来不及完成剩余检查，已停止。'));
    if(state.state==='queued'){
      box.append(html('p','已授权，可以关闭页面。本机程序必须保持运行。'),
        twinButton('刷新检查结果',()=>showLocalChangeCheck(box,seq)));
    }else{
      box.append(twinButton('授权关页后检查一次',async()=>{
        if(!confirm('允许当前本机程序做一次短时只读检查？可以关页，退出本机程序会停止检查。'))return;
        await showLocalChangeCheck(box,seq,await learning('local-check',{action:'grant',expected:state.revision,confirm:true}));
      }));
      box.append(twinButton('授权本机分两次检查',async()=>{
        if(!confirm('允许本机程序在接下来 7 分钟内最多做两次只读检查吗？两次相隔约 5 分钟。可以关页，退出、撤销或暂停都会停止，不会自动再开一轮。'))return;
        await showLocalChangeCheck(box,seq,await learning('local-check',{action:'grant-window',expected:state.revision,confirm:true}));
      }));
    }
    if(state.id)box.append(twinButton(state.state==='queued'?'撤销这次检查':'清除这次结果',async()=>{
      await showLocalChangeCheck(box,seq,await learning('local-check',{action:'revoke',id:state.id,confirm:true}));
    }));
  }catch(e){if(seq===learningDraw)box.replaceChildren(html('p',e.message));}
}
async function showPreferencePatterns(box,seq){
  box.replaceChildren(html('p','正在核对近期站内原话…'));
  try{
    const timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone;
    const r=await twin('patterns',{timeZone});
    if(seq!==learningDraw)return;
    box.replaceChildren(html('h3','反复提到的偏好'));
    if(r.paused){box.append(html('p','管事人已暂停。没有核对原话。'));return;}
    box.append(html('p','只看最近 '+r.scanLimit+' 轮有候选的站内对话。相同偏好至少在三个本地日分别表达才会列出；同日重复及原句照抄不另计。这里只供核对，不会改画像。','muted'));
    if(!r.patterns.length)box.append(html('p','在这批对话里没找到符合条件的偏好。'));
    for(const pattern of r.patterns){
      const item=html('div','','twin-result');
      item.append(html('strong',pattern.topic+' · 待核对'),html('p',pattern.value));
      const list=html('ul','','evidence');
      for(const e of pattern.evidence){
        const li=html('li','');
        li.append(html('span',e.day+' · '+e.quote+' '),sourceButton('查看原话',e.source,e.line,e.span));list.append(li);
      }
      item.append(list);
      if(pattern.current){
        const c=pattern.current;
        item.append(html('p','当前记忆（'+twinLabels[c.state]+'）：'+c.value+'。'+(c.sameValue?'':'值不同，当前记忆未改动。')),
          sourceButton('查看当前记忆原话',c.source,c.line,c.span));
      }
      box.append(item);
    }
  }catch(e){if(seq===learningDraw)box.replaceChildren(html('p',e.message));}
}
async function paintLearning({hidden=false,before=null}={}){
  const seq=++learningDraw,listing=$('learning-result');
  listing.replaceChildren(html('p','正在读取待审核项…'));
  try{
    const data=await learning('inbox',{hidden,before});
    if(seq!==learningDraw)return;
    listing.replaceChildren(html('h3',hidden?'已忽略的记忆候选':'待审核记忆'));
    if(data.paused){listing.append(html('p','管事人已暂停读取学习记录。'));return;}
    listing.append(html('p','新站内对话中的明确说法会自动进入这里；历史档案须主动选择整理。你确认前，画像和图谱不变。'));
    const bar=html('div','','actions');
    bar.append(twinButton(hidden?'查看待审核':'查看已忽略',()=>paintLearning({hidden:!hidden})));
    if(!hidden)bar.append(twinButton(learningBackfillCursor?'继续检查旧站内对话':'检查旧站内对话',async()=>{
      const r=await learning('backfill',{confirm:true,before:learningBackfillCursor});
      learningBackfillCursor=r.next??null;
      if(r.paused)twinStatus('管事人已暂停。');
      else twinStatus('检查了 '+r.checked+' 轮站内对话，'+r.added+' 轮新增待核对候选。');
      await paintLearning();
    }));
    listing.append(bar);
    if(!hidden&&!before){
      const patterns=html('div','','twin-result');
      bar.append(twinButton('核对反复提到的偏好',()=>showPreferencePatterns(patterns,seq)));
      listing.append(patterns);
    }
    if(data.localCheckAvailable&&!hidden&&!before){
      const local=html('div','','twin-result');listing.append(local);void showLocalChangeCheck(local,seq);
    }
    if(!data.items.length)listing.append(html('p',hidden?'没有已忽略的候选。':'没有待审核的候选。'));
    for(const c of data.items){
      const box=html('div','','twin-result');
      box.append(html('p',(c.origin==='archive'?'历史档案 · 用户原话：':'站内对话 · 用户原话：')+c.quote),sourceButton('查看原话',c.source,c.line));
      for(const change of c.changes??[])box.append(inboxChange(change));
      if(c.remaining)box.append(html('p','这行还有 '+c.remaining+' 项未确认，可分别核对。','muted'));
      if(!hidden)box.append(twinButton('核对后再写入记忆',()=>reviewSourceMemory({id:c.source},c.line)));
      box.append(twinButton(hidden?'恢复待审核':'忽略候选',async()=>{
        await learning('dismiss',{source:c.source,line:c.line,hidden:!hidden,confirm:true});
        await paintLearning({hidden});
      }));
      listing.append(box);
    }
    if(data.next)listing.append(twinButton('下一页',()=>paintLearning({hidden,before:data.next})));
  }catch(e){if(seq===learningDraw)listing.replaceChildren(html('p',e.message));}
}
const archivePick=new Set();
let archiveQuery='',archiveViewToken=0;
const arcs=p=>learning('archives',p);
let archivePageRun=0;
async function runArchivePage(data,flag){
  const seq=++archivePageRun;
  try{
    let next=data;
    while(next.lease&&next.lease.mode!=='local-process'&&!next.job.done&&archivePageRun===seq&&document.visibilityState!=='hidden'){
      flag.textContent='已处理 '+next.job.cursor+' / '+next.job.total+'，正在处理下一批…';
      next=await arcs({action:'continue-page',job:next.job.id,cursor:next.job.cursor,lease:next.lease.id,confirm:true});
      if(next.paused)break;
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    if(archivePageRun===seq)await paintArchiveCuration();
  }catch(e){if(archivePageRun===seq){await paintArchiveCuration();$('archive-curation-result').append(html('p',e.message));}}
}
if(typeof window!=='undefined')window.addEventListener('pagehide',()=>{archivePageRun++;});
async function paintArchiveCuration(before=null){
  const token=++archiveViewToken,area=$('archive-curation-result');
  area.replaceChildren(html('p','正在读取整理进度…'));
  try{
    const data=await arcs({action:'view',search:archiveQuery,before});
    if(token!==archiveViewToken)return;
    area.replaceChildren(html('h3','整理已选聊天档案'));
    if(data.paused){area.append(html('p','管事人已暂停。未核对档案，进度保留。'));return;}
    if(data.job){
      const j=data.job;
      const localGrant=data.lease?.mode==='local-process';
      area.append(html('p','已处理 '+j.cursor+' / '+j.total+' 份 · '+j.withCandidates+' 份发现候选 · '+j.skipped+' 份不可用或分支未知。'),
        html('p','本页许可随页面停止。'+(data.localProcessAvailable?'独立版也可单独授权当前本机程序处理；关闭页面不影响这份短期许可。':'未完成的进度会保留；云端无人值守任务未接通。')));
      if(localGrant)area.append(twinButton('刷新本机整理进度',()=>paintArchiveCuration()));
      if(!j.done){
        const consultation=html('div','','twin-result');
        async function paintConsultation(action='consult-view',run){
          try{
            const r=await arcs({action,run,job:j.id,cursor:j.cursor,confirm:action!=='consult-view'});
            if(!area.contains(consultation))return;
            if(r.paused){consultation.replaceChildren(html('p','管事人已暂停。'));return;}
            const c=r.consultation;
            if(!c){
              consultation.replaceChildren(localGrant?html('p','要手动处理协调，请先撤销本机后台许可。'):
                twinButton('请管事人核对下一份档案的冲突',()=>paintConsultation('consult-start')));
              return;
            }
            consultation.replaceChildren(html('p',r.revoked?'这次协调的权限已变化，不能续做。':
              c.state==='pending'?'候选已进入「待审核记忆」。当前画像未改动。':'整理 Agent 提交了旧原话与当前记忆的冲突。管事人裁定保留当前记忆，只生成一个待审候选。'),
              sourceButton('核对档案原话',c.next.source,c.next.line,c.next.span),
              sourceButton('核对当前证据',c.prior.source,c.prior.line,c.prior.span));
            if(c.state!=='pending'){
              if(!r.revoked&&!localGrant)consultation.append(twinButton('继续并加入待审核',()=>paintConsultation('consult-resume',c.run)));
              if(!localGrant)consultation.append(twinButton('取消这次协调',()=>paintConsultation('consult-cancel',c.run)));
            }
          }catch(e){if(area.contains(consultation))consultation.append(html('p',e.message));}
        }
        area.append(consultation);await paintConsultation();
        if(token!==archiveViewToken)return;
        const preview=html('p','');preview.setAttribute('role','status');
        area.append(twinButton('仅预览下一批',async()=>{
          try{
            const r=await arcs({action:'preview-batch',job:j.id,cursor:j.cursor,confirm:true});
            if(r.paused){preview.textContent='管事人已暂停。';return;}
            const c=r.preview;
            preview.textContent='下一批 '+c.checked+' 份，其中 '+c.withCandidates+' 份预计发现 '+c.candidates+' 条候选，'+c.skipped+' 份跳过。未写入，也未推进进度。';
          }catch(e){preview.textContent=e.message;}
        }),preview);
      }
      if(!j.done&&!localGrant)area.append(twinButton('继续处理下一批',async()=>{
        try{await arcs({action:'step',job:j.id,cursor:j.cursor,confirm:true});await paintArchiveCuration();}
        catch(e){area.append(html('p',e.message));}
      }));
      if(!j.done){
        const group=html('div','','actions'),status=html('p','');status.setAttribute('role','status');
        if(data.lease){
          const l=data.lease;
          if(localGrant)group.append(html('p',data.localProcessStopped?'本机整理已停止。请撤销本次许可后再核对任务或处理冲突。':
            '本机程序可再处理最多 '+l.remainingBatches+' 批，关闭页面仍可继续。关闭程序、撤销或暂停即不再继续。'));
          else group.append(twinButton('继续已许可的 '+l.remainingBatches+' 批',()=>runArchivePage(data,status)));
          group.append(twinButton(localGrant?'撤销本机后台许可':'撤销本页许可',async()=>{
              archivePageRun++;
              try{await arcs({action:'revoke',lease:l.id,confirm:true});await paintArchiveCuration();}
              catch(e){status.textContent=e.message;}
            }));
          group.append(html('p','许可到期：'+new Date(l.expiresAt).toLocaleTimeString('zh-CN')+'，仅限这一个任务。'));
        }else{
          const selector=document.createElement('select'),label=html('label','最多连续处理几批');
          for(const n of [1,2,3]){const option=html('option',n+' 批');option.value=n;selector.append(option);}
          label.append(selector);
          group.append(label,twinButton('允许本页连续处理',async()=>{
            const batches=Number(selector.value);
            if(!window.confirm('仅当前任务、最多 '+batches+' 批、5 分钟内有效。只生成待审候选。确认吗？'))return;
            try{
              const approved=await arcs({action:'grant',job:j.id,cursor:j.cursor,batches,confirm:true});
              await paintArchiveCuration();
              const line=html('p','');line.setAttribute('role','status');$('archive-curation-result').append(line);
              await runArchivePage(approved,line);
            }catch(e){status.textContent=e.message;}
          }));
          if(data.localProcessAvailable)group.append(twinButton('允许本机程序关页后继续',async()=>{
            if(!window.confirm('只整理本机当前任务，最多处理两批（8 份），两分钟内有效。关网页仍可继续；关程序或重启后必须重新授权。只生成候选，不写画像、不上传。继续？'))return;
            try{await arcs({action:'grant-local',job:j.id,cursor:j.cursor,batches:2,confirm:true});await paintArchiveCuration();}
            catch(e){status.textContent=e.message;}
          }));
        }
        area.append(group,status);
      }
      area.append(twinButton('查看待审核候选',()=>paintLearning()),
        twinButton(j.done?'关闭已完成任务':'结束这次整理',async()=>{
          archivePageRun++;
          try{await arcs({action:'close',job:j.id,confirm:true});archivePick.clear();await paintArchiveCuration();}
          catch(e){area.append(html('p',e.message));}
        }));
      return;
    }
    area.append(html('p','最多选 40 份。这一步才检查所选新版档案，只找当前分支的明确用户原话，不调用模型，也不替你写入画像。'));
    const actions=html('div','','actions'),search=document.createElement('input'), label=html('label','按聊天标题筛选');
    search.maxLength=80;search.value=archiveQuery;label.append(search);
    actions.append(label,twinButton('查找档案标题',()=>{archiveQuery=search.value.trim();return paintArchiveCuration();}));
    const selection=html('p','');
    const start=twinButton('确认所选并建立任务',async()=>{
      try{
        await arcs({action:'start',ids:[...archivePick],confirm:true});archivePick.clear();await paintArchiveCuration();
      }catch(e){area.append(html('p',e.message));}
    });
    const counts=()=>{selection.textContent='已选 '+archivePick.size+' 份';start.disabled=!archivePick.size;};counts();
    area.append(actions,selection);
    for(const item of data.sources??[]){
      const row=html('label',item.title+' · v'+item.rev,'toggle'),check=document.createElement('input');
      check.type='checkbox';check.checked=archivePick.has(item.id);
      check.addEventListener('change',()=>{
        if(check.checked&&archivePick.size>=40){check.checked=false;return;}
        if(check.checked)archivePick.add(item.id);else archivePick.delete(item.id);counts();
      });
      row.prepend(check);area.append(row);
    }
    if(!data.sources?.length)area.append(html('p','没找到符合条件的新版聊天档案。'));
    area.append(start);
    if(before)area.append(twinButton('返回第一页',()=>paintArchiveCuration()));
    if(data.next)area.append(twinButton('下一页',()=>paintArchiveCuration(data.next)));
    if(archivePick.size)area.append(twinButton('清空所选',()=>{archivePick.clear();return paintArchiveCuration(before);}));
  }catch(e){if(token===archiveViewToken)area.replaceChildren(html('p',e.message));}
}
$('archive-curation').addEventListener('click',()=>paintArchiveCuration());
$('learning-inbox').addEventListener('click',()=>paintLearning());
let studyDraw=0;
function localDay(at){return new Date(at).toLocaleDateString('zh-CN',{month:'short',day:'numeric'});}
function rating(x){return x.correct?'答对':'需要再练';}
async function showStudy(filter='all',page=0){
  const token=++studyDraw,area=$('twin-ledger'),loading=html('p','正在载入复习计划…');
  area.replaceChildren(loading);
  try{
    const {cards,summary,limited,hasNext}=await twin('study',{filter,page,timeZone:studyTimeZone()});
    if(token!==studyDraw||!area.contains(loading))return;
    paintLearningStats(summary.recall);
    area.replaceChildren(html('h3','复习计划'));
    area.append(html('p','到期 '+summary.due+' · 难点 '+summary.hard+' · 起初没答对、最近答对 '+summary.improved+' · 共 '+summary.total+' 张卡'));
    area.append(html('p','这是你对原话回忆的自评，不是能力评分。以每天首次看答案前的独立作答为准，重试不改当天间隔：未答对隔 1 天，跨天连续答对按 3、7、14、30 天延后。'+
      (limited?'仅扫描最近 2,400 次记录，没法核实首次作答的截断日期不计入。':''),'muted'));
    const filters=html('div','','actions');
    for(const [key,title] of [['all','全部'],['due','已到期'],['hard','难点']]){
      const item=twinButton(title,()=>showStudy(key));
      item.setAttribute('aria-pressed',String(key===filter));filters.append(item);
    }
    area.append(filters);
    if(!cards.length){area.append(html('p',summary.total?'这个筛选没有卡片。':'还没有卡片。从一条证据开始自测，就会排进这里。'));return;}
    for(const c of cards){
      const box=studyCard(c,c.question||'你能复述这条资料的要点吗？（旧卡可从原文再制题）');
      const states=c.recent.slice().reverse().map(x=>localDay(x.at)+'：'+rating(x)).join(' · ');
      box.prepend(html('p',c.isDue?'今天可以复习':'下次：'+new Date(c.due).toLocaleString('zh-CN')));
      box.append(html('p','第一次计入：'+rating(c.first)+'；最近一次计入：'+rating(c.latest)+'。已练习 '+c.days+' 天。','muted'));
      if(states)box.append(html('p',states,'muted'));
      area.append(box);
    }
    const pages=html('div','','actions');
    if(page>0)pages.append(twinButton('上一页',()=>showStudy(filter,page-1)));
    if(hasNext)pages.append(twinButton('下一页',()=>showStudy(filter,page+1)));
    area.append(pages);
  }catch(e){if(token===studyDraw&&area.contains(loading))area.replaceChildren(html('p',e.message));}
}
$('twin-reviews').addEventListener('click',()=>showStudy());

const restoreFile=$('backup-file'),restoreStatus=$('backup-report'),restoreCheck=$('backup-check');
let backupWorker=null;
function stopBackupCheck(){
  backupWorker?.terminate();backupWorker=null;restoreCheck.disabled=false;
}
restoreFile.addEventListener('change',()=>{stopBackupCheck();restoreStatus.replaceChildren();});
restoreCheck.addEventListener('click',()=>{
  const file=restoreFile.files?.[0];
  if(!file){restoreStatus.replaceChildren(html('p','请先选择一个知识库备份 JSON。'));return;}
  stopBackupCheck();
  let worker;
  try{worker=new Worker('/backup/check-worker.js');}
  catch{restoreStatus.replaceChildren(html('p','这个浏览器没能启动本机校验。也可用本地恢复工具的 --check 模式。'));return;}
  backupWorker=worker;restoreCheck.disabled=true;
  restoreStatus.replaceChildren(html('p','正在本机校验。内容不会上传…'));
  worker.onmessage=({data})=>{
    if(backupWorker!==worker)return;
    stopBackupCheck();
    if(!data?.summary){restoreStatus.replaceChildren(html('p',data?.error??'校验失败。'));return;}
    const {capturedAt,checksum,stats,restore}=data.summary;
    restoreStatus.replaceChildren(html('h3',checksum==='verified'?'备份通过校验':'旧版备份：结构通过校验'),
      html('p',capturedAt?'导出时间：'+new Date(capturedAt).toLocaleString('zh-CN')+'。这是当时的快照，不代表站点当前状态。':
        '导出时间未知。旧版没有校验码，只能核对结构与引用是否完整。'),
      html('p',stats.rows+' 条版本和系统记录 · '+stats.sources+' 个原文来源 · '+stats.dialogue+' 轮对话 · '+stats.memory+' 条已确认记忆 · '+stats.evidence+' 条图谱证据。'),
      html('p','快照中的指定问法纠错：'+stats.activeLinks+' / '+stats.feedbackLinks+' 生效。分身：'+(stats.paused?'已暂停':'允许调用')+'。未改动任何数据。'));
    if(restore?.blocked)restoreStatus.append(html('p','旧档案缺少可核实的说话人标记，有 '+stats.unattributedMemoryVersions+' 条记忆版本不能核实。可以离线查看原文，但不会执行整库恢复。'));
    if(restore?.counts){
      const labels={original:'原文和对话',memory:'已确认记忆',practice:'主动回忆记录',transfer:'证据迁移自评',trial:'限时试行',candidate:'候选及整理进度',other:'其他站内规则与记录'};
      const rows=html('ul','');
      for(const [key,label] of Object.entries(labels)){
        const x=restore.counts[key];
        rows.append(html('li',label+'：'+x.current+' 条最新版本 / '+x.history+' 条历史版本'));
      }
      restoreStatus.append(html('h3','恢复范围预览（未写入）'),rows,
        html('p',(restore.blocked?'上面是文件中看到的版本，不代表可以恢复。':'这些版本可写入新的本地 SQLite 文件。')+'原附件、模型密钥和临时运行授权不在备份中，无法恢复。本机校验不会恢复到线上，也不会合并到现有知识库。'));
    }
  };
  worker.onerror=()=>{if(backupWorker===worker){stopBackupCheck();restoreStatus.replaceChildren(html('p','本机校验未能完成。可用本地恢复工具的 --check 模式。'));}};
  worker.postMessage(file);
});

const planSource=$('backup-plan-source'),planTarget=$('backup-plan-target'),planReport=$('backup-plan-report'),planCheck=$('backup-plan-check');
let planWorker=null;
function clearPlan(){planWorker?.terminate();planWorker=null;planCheck.disabled=false;planReport.replaceChildren();}
planSource.addEventListener('change',clearPlan);planTarget.addEventListener('change',clearPlan);
$('backup-plan').addEventListener('toggle',e=>{if(!e.currentTarget.open){clearPlan();planSource.value=planTarget.value='';}});
planCheck.addEventListener('click',()=>{
  clearPlan();const source=planSource.files?.[0],target=planTarget.files?.[0];
  if(!source||!target){planReport.textContent='请分别选择待恢复备份和目标备份。';return;}
  let worker;try{worker=new Worker('/backup/check-worker.js');}catch{planReport.textContent='无法启动本机比较。未上传文件。';return;}
  planWorker=worker;planCheck.disabled=true;planReport.textContent='正在本机校验和比较两份备份…';
  worker.onmessage=({data})=>{
    if(worker!==planWorker)return;clearPlan();
    if(!data?.comparison){planReport.textContent=data?.error??'比较未完成。';return;}
    const {source,target,histories:h,evidence:e}=data.comparison;
    const snapshot=(label,s)=>label+'：'+s.rows+' 条版本 · '+(s.capturedAt?new Date(s.capturedAt).toLocaleString('zh-CN'):'导出时间未知')+
      (s.checksum==='legacy'?'（旧版没有校验码）':'（校验码一致）')+
      (s.unattributed?' · '+s.unattributed+' 条旧档案记忆无从核实，不能整库恢复':'');
    const rows=html('ul','');
    for(const [label,count] of [['版本完全一致',h.exact],['目标没有相应来源且未发现编号冲突',h.missing],['同一来源的版本数量或范围不同',h.different],
      ['同版内容不同或编号已被占用',h.conflict],['仅目标备份有此来源',h.targetOnly]])rows.append(html('li',label+'：'+count));
    planReport.append(html('h3','两份备份比较结果（未写入）'),html('p',snapshot('待恢复备份',source)),html('p',snapshot('目标备份',target)),rows,
      html('p','待恢复备份的图谱引用：'+e.exact+' 条完全一致，'+e.missing+' 条在目标中不完整，'+e.conflict+' 条与目标记录冲突。'),
      html('p','结果只比较选中的快照，不能保证当前线上站点仍是这个状态。没有合并或覆盖任何资料；整库恢复仍只能写入新的本地数据库。','muted'));
  };
  worker.onerror=()=>{if(worker===planWorker){clearPlan();planReport.textContent='本机比较未完成。未上传文件。';}};
  worker.postMessage({op:'compare',source,target});
});

const recoveryFile=$('single-recovery-file'),recoveryStatus=$('single-recovery-status'),recoveryList=$('single-recovery-list'),
  recoveryPick=$('single-recovery-pick'),recoverySelected=$('single-recovery-selected'),recoveryPreview=$('single-recovery-preview'),
  recoveryQuery=$('single-recovery-query'),recoveryReset=$('single-recovery-reset'),recoveryInspect=$('single-recovery-inspect'),
  recoveryCompare=$('single-recovery-compare'),recoveryComparison=$('single-recovery-compare-result');
let recoveryWorker=null,recoveryTicket=0,recoveryEntry=null,recoveryBusy=false,recoveryMeta='';
let recoveryCompareEpoch=0,recoveryComparePending=null;
function clearRecoveryCompare(){
  recoveryCompareEpoch++;recoveryComparePending=null;recoveryComparison.replaceChildren();
  recoveryCompare.disabled=!recoveryPick.value||recoveryBusy;
}
function clearRecovery({clearFile=false}={}){
  recoveryTicket++;recoveryWorker?.terminate();recoveryWorker=null;recoveryEntry=null;recoveryMeta='';
  recoveryList.hidden=true;recoveryPick.replaceChildren();recoverySelected.replaceChildren();recoveryQuery.value='';clearRecoveryCompare();
  recoveryPreview.disabled=true;recoveryReset.disabled=true;recoveryStatus.textContent='';
  if(clearFile)recoveryFile.value='';
}
function recoveryRequest(op,extra={}){
  if(!recoveryWorker||recoveryBusy)return;
  recoveryEntry=null;recoverySelected.replaceChildren();recoveryPreview.disabled=true;clearRecoveryCompare();
  recoveryCompare.disabled=true;
  const ticket=++recoveryTicket;
  if(op==='compare')recoveryComparePending={ticket,epoch:recoveryCompareEpoch};
  recoveryWorker.postMessage({ticket,op,...extra});
}
function paintRecoveryPreview(item,ticket){
  recoveryEntry=item;
  const panel=html('div','','card'),agree=html('input'),label=html('label','', 'toggle');
  agree.type='checkbox';
  label.append(agree,document.createTextNode(' 我已核对原文，确认仅保存这一条为新资料，不覆盖任何资料。'));
  const submit=html('button','另存为新资料');submit.type='button';submit.disabled=true;
  panel.append(html('h3',item.entry.title),html('p','备份原版本 v'+item.entry.originalRev+' · 尚未上传'),
    html('pre',item.entry.body),label,submit);
  agree.addEventListener('change',()=>{submit.disabled=!agree.checked;});
  submit.addEventListener('click',async()=>{
    if(!agree.checked||recoveryBusy||recoveryEntry!==item||recoveryTicket!==ticket)return;
    recoveryBusy=true;agree.disabled=submit.disabled=true;
    for(const c of [recoveryFile,recoveryInspect,recoveryReset,recoveryPreview,recoveryCompare,recoveryPick,recoveryQuery,$('single-recovery-find')])c.disabled=true;
    recoveryStatus.textContent='正在另存这条资料。提交已发出，请等待确认。';
    try{
      const r=await api('/api/backup/recover-source',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({confirm:true,digest:item.digest,entry:item.entry})});
      recoveryStatus.textContent=r.unchanged?'相同版本已恢复过，没有创建重复副本。':'已保存为新资料。原件、画像和图谱没有改动。';
      recoveryEntry=null;recoverySelected.replaceChildren(sourceButton('打开恢复的资料',r.id));
      await refresh().catch(()=>{});
    }catch(e){
      recoveryStatus.textContent=e.message||'未收到保存确认。可以重试，不会重复创建同一副本。';
      agree.checked=false;agree.disabled=false;
    }finally{
      recoveryBusy=false;
      for(const c of [recoveryFile,recoveryInspect,recoveryReset,recoveryPreview,recoveryCompare,recoveryPick,recoveryQuery,$('single-recovery-find')])c.disabled=false;
    }
  });
  recoverySelected.replaceChildren(panel);
}
$('single-recovery').addEventListener('toggle',e=>{if(!e.currentTarget.open&&!recoveryBusy)clearRecovery({clearFile:true});});
recoveryFile.addEventListener('change',()=>{if(!recoveryBusy)clearRecovery();});
recoveryReset.addEventListener('click',()=>{if(!recoveryBusy){clearRecovery({clearFile:true});recoveryStatus.textContent='已清除。本次没有再发送任何资料。';}});
recoveryInspect.addEventListener('click',()=>{
  if(recoveryBusy)return;
  const file=recoveryFile.files?.[0];clearRecovery();
  if(!file){recoveryStatus.textContent='请先选择备份 JSON。';return;}
  let worker;
  try{worker=new Worker('/backup/recovery-worker.js');}
  catch{recoveryStatus.textContent='浏览器无法启动本机检查。请用下载的本地恢复工具。';return;}
  recoveryWorker=worker;recoveryReset.disabled=false;recoveryStatus.textContent='正在本机校验，未上传文件…';
  worker.onmessage=({data})=>{
    if(recoveryWorker!==worker||data?.ticket!==recoveryTicket)return;
    if(data.error){recoveryStatus.textContent=data.error;recoveryCompare.disabled=!recoveryPick.value;return;}
    if(data.ready){
      const t=data.ready;
      recoveryMeta='可选 '+t.eligible+' 条最新笔记或文档；跳过疑似凭证或格式不适用的 '+t.skipped+' 条。系统记录、聊天和旧版不在选择范围。';
      recoveryList.hidden=false;recoveryRequest('search',{query:''});return;
    }
    if(data.matches){
      recoveryStatus.textContent=recoveryMeta+(data.limited?' 仅展示前 60 条匹配，可按标题或编号缩小范围。':'');
      const hint=html('option',data.matches.length?'请选择一条资料':'没有匹配的资料');hint.value='';
      recoveryPick.replaceChildren(hint);
      for(const row of data.matches){
        const opt=html('option','#'+row.id+' · v'+row.rev+' · '+row.title);opt.value=String(row.id);recoveryPick.append(opt);
      }
      return;
    }
    if(data.preview){recoveryStatus.textContent='只在本机预览这一条。还没有上传。';recoveryPreview.disabled=false;recoveryCompare.disabled=false;paintRecoveryPreview(data.preview,data.ticket);}
    if(data.comparison){
      const ticket=data.ticket,epoch=recoveryComparePending?.epoch;
      if(recoveryComparePending?.ticket!==ticket||epoch!==recoveryCompareEpoch)return;
      recoveryComparePending=null;
      recoveryComparison.textContent='正在核对一条资料的临时校验值…';
      const active=()=>recoveryWorker===worker&&ticket===recoveryTicket&&epoch===recoveryCompareEpoch;
      api('/api/backup/compare-source',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...data.comparison,confirm:true})}).then(r=>{
        if(!active())return;
        const statuses={current:'与站点当前内容完全相同。',historical:'与站点中的一个历史版本内容完全相同。',different:'站点当前内容不同，且在本次范围内未找到相同的历史版本。',unknown:'在本次范围内未能核实。不能据此判断资料不存在。',paused:'管事人已暂停分身读取，未核对。'};
        recoveryComparison.textContent=(statuses[r.state]??'未收到可用结果。')+(r.limit?' 仅核对最近一部分记录，最多 '+r.limit+' 个笔记或文档版本。':'')+' 没有恢复或改写任何资料。';
      }).catch(()=>{if(active())recoveryComparison.textContent='没有完成只读核对。没有恢复或改写任何资料。';})
        .finally(()=>{if(active()){recoveryCompare.disabled=false;recoveryPreview.disabled=false;}});
    }
  };
  worker.onerror=()=>{if(recoveryWorker===worker){clearRecovery();recoveryStatus.textContent='本机检查未完成。请用下载的本地恢复工具。';}};
  recoveryRequest('open',{file});
});
$('single-recovery-find').addEventListener('click',()=>recoveryRequest('search',{query:recoveryQuery.value}));
recoveryPick.addEventListener('change',()=>{
  recoveryTicket++;recoveryEntry=null;recoverySelected.replaceChildren();recoveryPreview.disabled=!recoveryPick.value;clearRecoveryCompare();
});
recoveryCompare.addEventListener('click',()=>{if(recoveryPick.value)recoveryRequest('compare',{id:Number(recoveryPick.value)});});
recoveryPreview.addEventListener('click',()=>{
  if(recoveryPick.value)recoveryRequest('preview',{id:Number(recoveryPick.value)});
});

function archiveSupplement(payload){
  return api('/api/archive/supplements',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
}
async function loadSupplementPanel(source,area,focusLine){
  const loading=html('p','正在核对档案索引…');area.replaceChildren(loading);
  try{
    const data=await archiveSupplement({source});
    if(!area.isConnected||!area.contains(loading))return;
    area.replaceChildren(html('p','这里只列出已核对分支中有附件标记、且未拆分的消息。手动补档保留辅助文字，原件匹配结果见对应消息。','muted'));
    if(!data.anchors.length){area.append(html('p','没有可补档的完整消息。其他分支或拆分片段仍可查原文。'));return;}
    let choices;
    if(data.current){
      const lab=html('label','选择一条缺失附件的消息'), select=html('select');lab.append(select);choices=select;
      for(const anchor of data.anchors){
        const o=html('option','第 '+anchor.line+' 行 · '+(anchor.author==='user'?'用户':'助手')+' · '+anchor.time);
        o.value=String(anchor.line);select.append(o);
      }
      if(data.anchors.some(x=>x.line===focusLine))select.value=String(focusLine);
      area.append(lab,sourceButton('回到所选消息',source,Number(select.value)));
      const jump=area.lastElementChild;select.addEventListener('change',()=>{
        const replacement=sourceButton('回到所选消息',source,Number(select.value));
        const old=area.querySelector('[data-supplement-jump]');
        replacement.dataset.supplementJump='1';old?.replaceWith(replacement);
      });
      jump.dataset.supplementJump='1';
    }else area.append(html('p','这是历史版本：可查原有补档，但不能新增。'));
    if(data.supplements.length){
      const list=html('ul');
      for(const x of data.supplements){
        const item=html('li','原消息第 '+x.line+' 行：');
        item.append(sourceButton('打开补档：'+x.title,x.id),document.createTextNode(' · '),sourceButton('查看原消息',source,x.line));
        list.append(item);
      }
      area.append(list);
    }
    if(data.limited)area.append(html('p','仅显示最近 100 项补档。','muted'));
    if(choices)paintSupplementUpload(source,choices,area);
  }catch(e){if(area.contains(loading))area.replaceChildren(html('p',e.message));}
}
function paintSupplementUpload(source,choices,area){
  const label=html('label','选择本机补档 TXT、Markdown 或 PDF'),file=html('input'),check=html('button','在本机预览补档','secondary'),
    result=html('div'),message=html('p'),cancel=html('button','清除补档预览','secondary');
  file.type='file';file.accept='.txt,.md,.pdf,text/plain,text/markdown,application/pdf';label.append(file);
  check.type=cancel.type='button';cancel.disabled=true;message.setAttribute('role','status');
  area.append(label,check,cancel,message,result);
  let generation=0,busy=false;
  const clear=()=>{
    generation++;result.replaceChildren();message.textContent='尚未发送。';cancel.disabled=true;
  };
  choices.addEventListener('change',clear);
  file.addEventListener('change',clear);
  cancel.addEventListener('click',()=>{if(!busy){file.value='';clear();}});
  check.addEventListener('click',async()=>{
    if(busy)return;
    const selected=file.files?.[0],line=Number(choices.value);clear();const expected=generation;
    const live=()=>expected===generation&&area.isConnected&&area.contains(result);
    try{
      if(!selected||selected.size<1||selected.name.length>90)throw Error('请选择本机 TXT、Markdown 或有文字层的 PDF。');
      const title=selected.name;
      if(title.trim()!==title||/[/\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(title))
        throw Error('文件名包含无法安全保存的字符，请先在本机重命名。');
      const pdf=/^.+\.pdf$/iu.test(title);
      if(archiveSensitiveHints({title,messages:[]}).titleFlagged)throw Error('文件名疑似包含凭证，未预览或发送。');
      const issue=body=>{
        if(!body.trim()||body.length>12000||body.includes('\0'))return '只接受不超过 12,000 字的非空文字。';
        if(archiveSensitiveHints({title,messages:[{text:body}]}).codes.length)return '疑似包含凭证，未预览或发送。';
        return null;
      };
      const view=html('div','');
      function present(body,page=null,pageSelect=null){
        const problem=issue(body);
        if(problem){view.replaceChildren(html('p',problem));return;}
        const consent=html('input'),agree=html('label','','toggle'),submit=html('button','保存补档并关联');
        consent.type='checkbox';submit.type='button';submit.disabled=true;
        agree.append(consent,document.createTextNode(page?
          ' 我确认只保存所选这一页的提取文字。PDF 文件、其他页和原附件本体不会上传。':
          ' 我确认保存这份本机文字并关联到所选消息。原附件身份和内容均未核验。'));
        consent.addEventListener('change',()=>{submit.disabled=!consent.checked;});
        view.replaceChildren(html('p','将关联到原消息第 '+line+' 行。当前仅本机预览。'),
          html('h3',page?title+' · PDF 原文件第 '+page+' 页（提取文字）':title),html('pre',body),agree,submit);
        submit.addEventListener('click',async()=>{
          if(busy||!consent.checked||!live()||!result.contains(submit))return;
          const controls=[file,check,choices,cancel,...(pageSelect?[pageSelect]:[])];
          busy=true;for(const c of [consent,submit,...controls])c.disabled=true;
          message.textContent='正在保存所选文字…';
          try{
            const r=await archiveSupplement({source,line,confirm:true,title,body,...(page?{page}:{})});
            if(!area.contains(submit))return;
            result.replaceChildren(sourceButton('打开刚核对的补档',r.id));
            message.textContent=r.unchanged?'这条消息已关联相同文字，没有新增重复副本。':'补档已保存。原附件仍未导入。';
          }catch(e){
            if(area.contains(submit)){message.textContent=e.message;consent.checked=false;consent.disabled=false;}
          }finally{
            busy=false;for(const c of controls)c.disabled=false;
          }
        });
      }
      cancel.disabled=false;
      if(!pdf){
        if(selected.size>48000||!/^.+\.(?:txt|md)$/iu.test(title))throw Error('TXT 或 Markdown 补档最多 48 KB。');
        const body=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await selected.arrayBuffer());
        if(live()){result.replaceChildren(view);present(body);}
        return;
      }
      if(selected.size>8*1024*1024)throw Error('PDF 最多 8 MB；可先在本机分卷。');
      message.textContent='正在本机读取 PDF 文字层，未上传文件…';
      const {extractPDF}=await import('/pdf/text.mjs');
      if(!live())return;
      const parsed=await extractPDF(selected);
      if(!live())return;
      if(!parsed.pages.length)throw Error('未提取到文字。这可能是扫描件；本入口不做 OCR。');
      const pages=new Map(parsed.pages.map(x=>[x.page,x.text]));
      const pageLabel=html('label','选择一页 PDF 提取文字'),select=html('select');
      const prompt=html('option','请选择原文件页码');prompt.value='';select.append(prompt);
      for(const [page,text] of pages){
        const problem=issue(text);
        const option=html('option','第 '+page+' 页'+(problem?'（不可保存）':''));
        option.value=String(page);option.disabled=!!problem;select.append(option);
      }
      const usable=[...select.options].some(o=>o.value&&!o.disabled);
      select.disabled=!usable;pageLabel.append(select);
      select.addEventListener('change',()=>{
        view.replaceChildren();message.textContent='尚未发送。';const page=Number(select.value);
        if(pages.has(page))present(pages.get(page),page,select);
      });
      message.textContent=usable?'请选择一页并核对。尚未发送。':'有文字的页均超限或疑似含凭证，未预览或发送。';
      result.replaceChildren(html('p','PDF 共 '+parsed.total+' 页，只能保存提取文字。'+
        (parsed.skipped.length?'无文字的页：'+parsed.skipped.join('、')+'。':'')+'不渲染页面或图片，不做 OCR。','muted'),pageLabel,view);
    }catch(e){if(live())message.textContent=e.message;}
  });
}
