const $=id=>document.getElementById(id);
const make=(tag,text,cls)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(cls)el.className=cls;return el;};
const note=text=>{$('message').textContent=text;};
const target=()=>location.hash.slice(1);
let evidence=[],preview=null,view='',focusId='',editorReady=false;
let sourceSeq=0,previewSeq=0,routeSeq=0,listSeq=0,offset=0,hasMore=false,listLoaded=false,activeQuery='',busyList=false;
async function api(action,more={}){
  const r=await fetch('/api/wiki',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Twin-Request':'1'},body:JSON.stringify({action,...more})});
  const data=await r.json();if(!r.ok)throw Error(data.error||'Wiki 暂时无法打开。');return data;
}
function running(fn) {
  return async e=>{
    e?.preventDefault();
    const el=e?.submitter??e?.currentTarget,button=el?.matches?.('button')?el:null;
    if(button?.disabled)return;
    if(button)button.disabled=true;
    note('');
    try{await fn(e);}catch(err){note(err.message);}
    finally{if(button)button.disabled=button.id==='save'&&!evidence.length;}
  };
}
function show(name){view=name;for(const id of ['browser','editor','page'])$(id).hidden=id!==name;}
function pageLink(p,listed=false){
  const a=make('a');a.href='#'+p.id;
  a.append(make('span',p.title,'row-title'));
  if(listed){
    a.id='wiki-row-'+p.id;
    a.append(make('small',p.state==='draft'?'草稿':'已确认','badge'));
    a.addEventListener('click',()=>{focusId=p.id;});
  }
  return a;
}
function selection(focusIndex){
  $('selected-title').textContent='已选证据（'+evidence.length+'/8）';
  $('selection-empty').hidden=evidence.length>0;
  $('save').disabled=!evidence.length;
  const rows=evidence.map((r,i)=>{
    const li=make('li'),top=make('div',undefined,'row'),remove=make('button','移除');
    remove.type='button';remove.setAttribute('aria-label','移除证据 '+(i+1)+'：'+r.label);
    remove.onclick=()=>{evidence.splice(i,1);selection(i);};
    top.append(make('strong',r.label+' · 第 '+r.from+'–'+r.to+' 行'),remove);
    li.append(top,make('blockquote',r.quote));return li;
  });
  $('selected').replaceChildren(...rows);
  if(focusIndex!==undefined)(rows[Math.min(rows.length-1,focusIndex)]?.querySelector('button')??$(preview?'from':'source-query')).focus();
}
async function list(query,reset=true){
  const seq=++listSeq,start=reset?0:offset;
  busyList=true;
  if(reset)$('list-state').textContent='正在查找…';
  try{
    const {pages,more}=await api('list',{query,offset:start});
    if(seq!==listSeq)return;
    if(reset){$('pages').replaceChildren();activeQuery=query;}
    $('pages').append(...pages.map(p=>{const li=make('li',undefined,'page-row');li.append(pageLink(p,true));return li;}));
    offset=start+pages.length;hasMore=more;listLoaded=true;
    $('clear-search').hidden=!query;
    $('more').hidden=!more;
    $('list-state').textContent=offset
      ?(query?'已显示 '+offset+' 条匹配页面':'已显示 '+offset+' 个页面')
      :(query?'没有找到匹配标题。试试更短的关键词，或清除搜索。':'还没有 Wiki 页面。可从资料库的原文创建第一份草稿。');
  }catch(e){
    if(seq===listSeq){$('list-state').textContent='列表暂时不可用。';throw e;}
  }finally{if(seq===listSeq)busyList=false;}
}
function clearPreview(){++previewSeq;preview=null;$('source-preview').hidden=true;$('source-lines').textContent='';}
async function loadSources(){
  const seq=++sourceSeq;
  clearPreview();$('source-picker').hidden=true;$('source-state').textContent='正在查找资料…';
  try{
    const {sources}=await api('sources',{query:$('source-query').value.trim()});
    if(seq!==sourceSeq||!editorReady)return;
    $('sources').replaceChildren(...sources.map(x=>new Option(x.title+' · 版本 '+x.rev,x.id)));
    $('source-state').textContent=sources.length?(sources.length===25?'显示最近 25 条匹配资料，可输入标题缩小范围。':''):'没找到匹配的资料，可试其他标题。';
    $('source-picker').hidden=!sources.length;
  }catch(e){
    if(seq===sourceSeq){$('source-state').textContent='资料暂时不可用。';throw e;}
  }
}
function resetEditor(){
  editorReady=false;++sourceSeq;clearPreview();evidence=[];selection();
  $('draft').reset();$('source-query').value='';$('sources').replaceChildren();$('source-picker').hidden=true;$('source-state').textContent='';
  $('link').replaceChildren(new Option('不关联',''));
}
async function openEditor(){
  show('editor');$('title').focus();
  if(editorReady){if(!$('source-picker').hidden||preview)note('已恢复本页未保存的草稿。');return;}
  editorReady=true;
  const links=async()=>{
    const {pages}=await api('list');
    if(!editorReady)return;
    $('link').replaceChildren(new Option('不关联',''),...pages.filter(p=>p.state==='confirmed').map(p=>new Option(p.title,p.id)));
  };
  await Promise.all([loadSources(),links()]);
}
async function openPage(id,seq){
  show('page');
  const article=$('page'),back=make('a','← 返回 Wiki','back');back.href='#';
  const loading=make('p','正在加载 Wiki 页面…');loading.setAttribute('role','status');article.replaceChildren(back,loading);
  let p;
  try{p=await api('read',{id});}
  catch(e){if(seq===routeSeq){loading.textContent=e.message;back.focus();}return;}
  if(seq!==routeSeq)return;
  const h=make('h1',p.title);h.id='page-title';h.tabIndex=-1;
  article.replaceChildren(back,h,make('p',p.state==='draft'?'草稿 · 核对原文后确认':'已确认 · 第 '+p.revision+' 版'));
  article.append(make('h2','原文证据'));
  const sourceLabels={
    'external-quote':'引用的外部意见（未核实）',
    'quote-label':'用户标明前文是引用',
    'owner-requirement':'用户提出的通用要求（不是已落地事实）',
    'pending-applicability':'是否适用尚未决定',
    'historical-assistant':'历史助手回复（不是用户的决定）'
  };
  for(const x of p.evidence){
    const snippet=make('section',undefined,'evidence');
    if(x.available){
      snippet.append(make('h3',x.title),make('small','版本 '+x.revision+' · 第 '+x.from+'–'+x.to+' 行'),make('blockquote',x.quote));
      if(x.annotations?.length){
        const labels=make('ul',undefined,'evidence-attribution');
        for(const {line,kind} of x.annotations)if(sourceLabels[kind])labels.append(make('li','第 '+line+' 行 · '+sourceLabels[kind]));
        if(labels.childElementCount)snippet.append(labels);
      }
    }
    else snippet.append(make('p','原文已不可用。'));
    article.append(snippet);
  }
  if(p.links.length){
    article.append(make('h2','关联 Wiki'));
    const ul=make('ul');for(const item of p.links){const li=make('li');li.append(pageLink(item));ul.append(li);}article.append(ul);
  }
  const actions=make('div',undefined,'actions');
  if(p.state==='draft'&&p.complete){
    const b=make('button','确认页面','primary');
    b.onclick=running(async()=>{
      await api('confirm',{id:p.id,expected:p.revision,confirm:true});
      const row=$('wiki-row-'+id);if(row)row.querySelector('.badge').textContent='已确认';
      if(target()===id){await openPage(id,++routeSeq);note('Wiki 页面已确认。原文和画像未改动。');}
    });
    actions.append(b);
  }else if(p.state==='draft')actions.append(make('p','需保留完整的原文证据才能确认。'));
  const remove=make('button',p.state==='draft'?'撤下草稿':'撤下页面','secondary');
  remove.onclick=running(async()=>{
    if(!window.confirm('撤下 Wiki 页面？引用的原始资料不受影响。'))return;
    await api('withdraw',{id:p.id,expected:p.revision,confirm:true});
    listLoaded=false;if(target()===id)location.hash='';
  });
  actions.append(remove);article.append(actions);h.focus();
}
async function route(){
  const id=target(),seq=++routeSeq,lastView=view;
  if(id==='new'){await openEditor();return;}
  if(id){await openPage(id,seq);return;}
  show('browser');
  if(!listLoaded)await list(activeQuery);
  if(seq!==routeSeq||!lastView)return;
  ($('wiki-row-'+focusId)??$('pages-title')).focus();
}
$('cancel').onclick=e=>{
  if(($('title').value.trim()||evidence.length||$('link').value)&&!window.confirm('放弃尚未保存的草稿？此操作不影响原文。')){e.preventDefault();return;}
  resetEditor();
};
$('search').onsubmit=running(()=>list($('query').value.trim()));
$('clear-search').onclick=running(async()=>{$('query').value='';await list('');$('query').focus();});
$('more').onclick=running(async()=>{
  if(!busyList&&hasMore){
    const old=offset;await list(activeQuery,false);
    $('pages').children[old]?.querySelector('a')?.focus();
  }
});
$('evidence-search').onsubmit=running(loadSources);
$('sources').onchange=clearPreview;
$('source-picker').onsubmit=running(async()=>{
  const option=$('sources').selectedOptions[0];if(!option?.value)return;
  const id=Number(option.value);clearPreview();const seq=previewSeq;
  const response=await fetch('/api/source/'+id,{credentials:'same-origin'});
  const data=await response.json();if(!response.ok)throw Error(data.error||'无法读取资料。');
  if(seq!==previewSeq||!editorReady)return;
  const lines=String(data.body).split(/\r\n|\n|\r/u);preview={id,label:option.textContent,lines};
  $('preview-label').textContent=preview.label+' · 共 '+lines.length+' 行';
  $('source-lines').textContent=lines.map((line,i)=>(i+1)+': '+line).join('\n');
  for(const id of ['from','to']){$(id).value='1';$(id).max=String(lines.length);}
  $('source-preview').hidden=false;$('source-lines').focus();
});
$('from').addEventListener('input',()=>{if($('from').valueAsNumber>$('to').valueAsNumber)$('to').value=$('from').value;});
$('add-evidence').onsubmit=running(()=>{
  const from=$('from').valueAsNumber,to=$('to').valueAsNumber;
  if(!preview||!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<from||to>preview.lines.length||to-from>7)throw Error('请选择原文中的连续 1–8 行。');
  if(evidence.length>=8)throw Error('每页最多选 8 段证据。');
  if(evidence.some(x=>x.id===preview.id&&x.from===from&&x.to===to))throw Error('已经添加过这段原文。');
  const quote=preview.lines.slice(from-1,to).join('\n');
  if(!quote.trim()||quote.length>1800)throw Error('这段原文为空或超过 1800 字，请调整行范围。');
  evidence.push({id:preview.id,label:preview.label,from,to,quote});selection();note('已添加证据 · 第 '+from+'–'+to+' 行。');
});
$('draft').onsubmit=running(async()=>{
  if(!evidence.length)throw Error('请至少添加一段原文证据。');
  const title=$('title').value.trim();if(!title)throw Error('请填写 Wiki 标题。');
  const {id}=await api('draft',{title,refs:evidence.map(({id,from,to})=>({id,from,to})),links:$('link').value?[$('link').value]:[]});
  resetEditor();listLoaded=false;focusId=id;if(target()==='new')location.hash=id;
});
const openCurrent=running(route);
window.addEventListener('hashchange',openCurrent);
await openCurrent();
