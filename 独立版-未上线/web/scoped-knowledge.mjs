const $=id=>document.getElementById('scope-'+id);
const el=(tag,content)=>{const node=document.createElement(tag);if(content!==undefined)node.textContent=content;return node;};
const status=msg=>{$('status').textContent=msg;};
const value=form=>Object.fromEntries(new FormData(form).entries());
let space=null,base=null,seq=0,busy=false,mode='browse',indexState=null;
const rpc=async (action,params={},endpoint='/api/scoped-knowledge')=>{
  const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json','X-Twin-Request':'1'},
    body:JSON.stringify({action,spaceId:space?.id,baseId:base?.id,...params})});
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'操作未完成。');
  return data;
};
function options(select,items,empty,chosen){
  select.replaceChildren(el('option',empty));select.firstChild.value='';
  for(const item of items){const opt=el('option',item.name);opt.value=item.id;select.append(opt);}
  select.value=items.some(x=>x.id===chosen)?chosen:'';
}
function renderItems(result,stamp){
  $('curation').hidden=!result.recall;
  $('curation-selection').replaceChildren(...result.messages.map(m=>new Option(m.text.replace(/\s+/gu,' ').slice(0,65),m.id)));
  const rootFaq=$('faqs'),rootMsg=$('messages');
  rootFaq.replaceChildren();rootMsg.replaceChildren();
  options($('reference'),result.messages.map(m=>({id:m.id,name:m.text.replace(/\s+/gu,' ').slice(0,65)})),'不引用原文');
  const actionButton=(title,callback)=>{
    const button=el('button',title);button.type='button';button.className='secondary';button.addEventListener('click',callback);return button;
  };
  const remove=async(action,id)=>mutate(async()=>{
    if(stamp!==seq||!window.confirm('确定永久移除此项？已下载的备份不受影响。'))return;
    await rpc(action,{id,confirm:true});await refreshItems();status('已移除。');
  });
  for(const item of result.faqs){
    const article=el('article'),foot=el('footer');
    article.append(el('h4',item.question),el('p',item.answer),foot);
    if(item.source)foot.append(actionButton('查看引用原文',async()=>{
      try{const r=await rpc('source',{id:item.source});if(stamp===seq)article.append(el('p',r.message.text));}
      catch(e){if(stamp===seq)status(e.message);}
    }));
    foot.append(actionButton('移除问答',()=>remove('remove-faq',item.id)));rootFaq.append(article);
  }
  for(const item of result.messages){
    const article=el('article');
    article.append(el('p',item.text),actionButton('移除消息',()=>remove('remove-message',item.id)));
    rootMsg.append(article);
  }
  if(!result.faqs.length)rootFaq.append(el('p','当前库没有匹配的常见问答。'));
  if(!result.messages.length)rootMsg.append(el('p',result.recall?'当前库没有匹配的消息。':'空间原文检索已关闭。'));
}
function paintIndex(data){
  indexState=data;
  $('index-panel').hidden=!data||data.phase==='unavailable';
  $('index-rebuild').disabled=!data||data.phase==='paused'||data.phase==='unavailable';
  const labels={ready:'最近一次构建已应用当前解析设置。',previous:'仍使用上次索引，新设置尚未生效。',failed:'索引构建失败，仍可查原文关键词。',paused:'当前空间已关闭原文检索。','not-indexed':'此库还没有本机混合索引。'};
  $('index-status').textContent=data?.phase?labels[data.phase]??'':'';
  const form=$('model-form'),select=form.elements.model,modelOptions=data?.models??[];
  form.hidden=modelOptions.length<2&&(!data?.desiredModel||modelOptions.some(item=>item.id===data.desiredModel));
  select.replaceChildren(...modelOptions.map(item=>Object.assign(el('option',item.label),{value:item.id})));
  const label=id=>modelOptions.find(item=>item.id===id)?.label??'已停用的本机模型';
  if(data?.desiredModel&&!modelOptions.some(item=>item.id===data.desiredModel))
    select.append(Object.assign(el('option',label(data.desiredModel)),{value:data.desiredModel,disabled:true}));
  if(data?.desiredModel)select.value=data.desiredModel;
  $('index-active-model').textContent=data?.activeModel?'当前索引使用：'+label(data.activeModel)+'。':'当前还没有启用索引。';
  if(data?.desiredModel!==data?.activeModel&&data?.desiredModel)
    $('index-active-model').textContent+=' 保存设置后，需重建此库索引才生效。';
}
async function refreshIndex(stamp){
  try{const r=await rpc('index-status');if(stamp===seq)paintIndex(r);}
  catch{if(stamp===seq)paintIndex(null);}
}
async function refreshItems(){
  const stamp=++seq,opened=base?.id;
  $('pane').hidden=!opened;paintIndex(null);
  const admin=$('material-admin');admin.hidden=!opened;
  if(opened)admin.href='/material-admin?'+new URLSearchParams({spaceId:space.id,baseId:base.id});
  $('heading').textContent=base?.name??'选择知识库';
  $('hint').hidden=!!opened;
  $('hint').textContent=space?'选择一个知识库查看内容，或新建一个。':'先创建一个私有空间，再在里面新建知识库。';
  $('faqs').replaceChildren();$('messages').replaceChildren();$('ask-result').replaceChildren();
  $('curation').hidden=true;$('curation-output').replaceChildren();$('curation-selection').replaceChildren();
  if(!opened)return;
  $('add-message-block').hidden=!space.capture;
  const query=$('query').value.trim();
  const action=mode==='search'&&query?'search':'browse';
  void refreshIndex(stamp);
  try{const r=await rpc(action,{query});if(stamp===seq)renderItems(r,stamp);}
  catch(e){if(stamp===seq)status(e.message);}
}
function resetDrafts(){
  for(const form of ['search','add-faq','add-message','ask'])$(form).reset();
  mode='browse';
}
async function selectSpace(id,baseId){
  ++seq;space=null;base=null;resetDrafts();
  $('pane').hidden=true;$('policy').hidden=true;$('base-create').hidden=true;$('access').hidden=true;
  options($('base'),[],'选择知识库');if(!id){await refreshItems();return;}
  const stamp=seq;
  const response=await rpc('bases',{spaceId:id});
  if(stamp!==seq)return;
  space=response.space;$('capture').checked=space.capture;$('recall').checked=space.recall;
  $('policy').hidden=false;$('base-create').hidden=false;$('access').hidden=false;
  options($('base'),response.bases,'选择知识库',baseId);
  base=response.bases.find(b=>b.id===$('base').value)??null;
  $('base')._scopeOptions=response.bases;
  await refreshItems();
  await refreshGrants();
}
async function loadSpaces(selected,baseId){
  const response=await rpc('list');options($('space'),response.spaces,'选择空间',selected);
  await selectSpace($('space').value,baseId);
}
async function mutate(task){
  if(busy)return;
  busy=true;$('space').disabled=$('base').disabled=true;
  try{status('');await task();}catch(e){status(e.message);}
  finally{busy=false;$('space').disabled=$('base').disabled=false;}
}
const submit=(id,fn)=>$(id).addEventListener('submit',e=>{e.preventDefault();void mutate(()=>fn(e.currentTarget));});
$('select').addEventListener('submit',e=>e.preventDefault());
$('space').addEventListener('change',()=>void mutate(()=>selectSpace($('space').value)));
$('base').addEventListener('change',()=>void mutate(async()=>{
  base=$('base')._scopeOptions?.find(b=>b.id===$('base').value)??null;resetDrafts();await refreshItems();
}));
submit('add-space',async form=>{
  if(!window.confirm('创建仅本人可用的空间？'))return;
  const data=await rpc('create-space',{...value(form),confirm:true});form.reset();await loadSpaces(data.space.id);status('已创建私有空间。');
});
submit('add-base',async form=>{
  if(!space||!window.confirm('在「'+space.name+'」中创建知识库？'))return;
  const data=await rpc('create-base',{...value(form),confirm:true});form.reset();await selectSpace(space.id,data.base.id);status('已创建知识库。');
});
submit('policy-form',async()=>{
  if(!space||!window.confirm('确认更新「'+space.name+'」的消息入库与原文检索权限？'))return;
  space=(await rpc('policy',{revision:space.revision,capture:$('capture').checked,recall:$('recall').checked,confirm:true})).space;
  await refreshItems();status('空间记忆设置已保存。');
});
submit('add-faq',async form=>{
  if(!base||!window.confirm('将问答保存到「'+base.name+'」？'))return;
  const data=value(form);await rpc('create-faq',{...data,source:data.source||null,confirm:true});
  form.reset();await refreshItems();status('问答已保存。');
});
submit('add-message',async form=>{
  if(!base||!window.confirm('将消息原文保存到「'+base.name+'」？'))return;
  await rpc('capture-message',{...value(form),confirm:true});form.reset();await refreshItems();status('消息已入库。');
});
submit('model-form',async form=>{
  const stamp=seq,model=form.elements.model.value;
  if(!base||!indexState||model===indexState.desiredModel)return;
  const r=await rpc('index-model',{model,confirm:true});
  if(stamp===seq)paintIndex(r);
});
$('index-rebuild').addEventListener('click',()=>void mutate(async()=>{
  if(!base||!indexState||!window.confirm('用当前解析设置重建「'+base.name+'」的本机索引？原文不变，也不会发送到云端。'))return;
  const stamp=seq;
  $('index-rebuild').disabled=true;$('index-status').textContent='正在重建当前库索引，两个引擎完成后才切换。';
  try{const r=await rpc('index-rebuild',{revision:indexState.desiredRevision,model:indexState.desiredModel,confirm:true});if(stamp===seq)paintIndex(r);}
  catch(e){if(stamp===seq)await refreshIndex(stamp);throw e;}
}));
submit('ask',async form=>{
  if(!base)return;
  const data=value(form),target=$('ask-result');target.replaceChildren();
  const result=await rpc('ask',{question:data.question,keyword:data.keyword.trim()||null});
  if(result.kind==='faq'){
    target.append(el('h4','来自库内已有 FAQ'),el('p',result.faq.answer));
    if(result.faq.source){
      const cited=await rpc('source',{id:result.faq.source});
      target.append(el('h4','引用原文'),el('p',cited.message.text));
    }
  }else if(result.kind==='hybrid'){
    if(result.indexFallback)target.append(el('p','本机向量检索不可用，本次仅使用当前库的关键词索引。'));
    target.append(el('h4','在当前库找到相关原文，未生成答案'));
    if(result.index?.phase==='previous')target.append(el('p','仍使用上次索引，新设置尚未生效。'));
    const stamp=seq;
    for(const item of result.evidence){
      const article=el('article'), proof=el('div'), button=el('button','核对第 '+item.startLine+'–'+item.endLine+' 行原文');
      const label=button.textContent;
      button.type='button';button.className='secondary';button.setAttribute('aria-expanded','false');
      button.addEventListener('click',async()=>{
        if(button.getAttribute('aria-expanded')==='true'){
          proof.replaceChildren();button.setAttribute('aria-expanded','false');button.textContent=label;return;
        }
        if(button.disabled)return;
        button.disabled=true;
        try{
          const r=await rpc('source',{id:item.source});
          if(stamp!==seq)return;
          const raw=r.message.text;
          if(raw.slice(item.start,item.end)!==item.text){proof.replaceChildren(el('p','原文已变化，请重新提问。'));return;}
          const block=el('pre');block.append(document.createTextNode(raw.slice(0,item.start)),el('mark',item.text),document.createTextNode(raw.slice(item.end)));
          proof.replaceChildren(block);button.setAttribute('aria-expanded','true');button.textContent='收起原文';
        }catch{if(stamp===seq)proof.replaceChildren(el('p','原文已移除或当前不能读取。'));}finally{button.disabled=false;if(stamp===seq&&button.getAttribute('aria-expanded')==='true')button.focus();}
      });
      article.append(el('p',item.text),button,proof);target.append(article);
    }
  }else if(result.kind==='evidence'){
    target.append(el('h4','找到了相关原文，未生成答案'));
    for(const item of result.evidence)target.append(el('article',item.text));
    if(result.indexFallback)target.append(el('p','本机混合索引不可用，本次使用原文关键词。'));
  }else if(result.kind==='ambiguous'){
    target.append(el('p','当前库有多个同名常见问答，请核对列表。'));
  }else target.append(el('p',result.indexFallback?'本机混合索引不可用，原文关键词也未命中。不会改查其他库。':'当前知识库没有可用答案。可换一个更短的原文关键词，不会改查其他知识库。'));
});
submit('search',async()=>{mode='search';await refreshItems();});
$('reset').addEventListener('click',()=>void mutate(async()=>{$('search').reset();mode='browse';await refreshItems();}));
const access=(action,params)=>rpc(action,params,'/api/scoped-viewer');
async function refreshGrants(){
  const display=$('access-grants');display.replaceChildren();
  if(!space)return;
  const selected=space.id, result=await access('grants');
  if(space?.id!==selected)return;
  for(const grant of result.grants){
    const row=el('p'),link=el('a','复制此访客入口的链接'),remove=el('button','撤销授权');
    link.href='/scoped-viewer#space='+encodeURIComponent(selected)+'&grant='+encodeURIComponent(grant.grantId);
    remove.type='button';remove.className='secondary';
    remove.addEventListener('click',()=>void mutate(async()=>{
      if(space?.id!==selected||!window.confirm('撤销这项只读访问授权？'))return;
      await access('revoke',{grantId:grant.grantId,confirm:true});await refreshGrants();status('访问授权已撤销。');
    }));
    row.append(link,el('span',' · '+new Date(grant.issuedAt).toLocaleString()+' '),remove);display.append(row);
  }
  if(!result.grants.length)display.append(el('p','暂无只读授权。'));
}
submit('access-grant',async form=>{
  if(!space||!window.confirm('确认让该回执对应的本站身份只读查看「'+space.name+'」？这不会向对方发出邀请。'))return;
  await access('grant',{receipt:value(form).receipt.trim(),confirm:true});form.reset();await refreshGrants();status('授权已建立。你可以自行复制该访客入口链接。');
});
const openQuery=new URLSearchParams(location.search);
void mutate(()=>loadSpaces(openQuery.get('spaceId'),openQuery.get('baseId')));

$('curation-form').addEventListener('input',()=>$('curation-output').replaceChildren());
function renderCurationItems(parent,items,selectable){
  const boxes=[];
  for(const [i,item] of items.entries()){
    const text='第 '+item.line+' 行'+(item.edge?' · '+item.edge.join(' → '):'');
    if(selectable){
      const line=el('label'),box=el('input');box.type='checkbox';box.value=String(i);
      line.append(box,el('span',' '+text));parent.append(line);boxes.push(box);
    }else parent.append(el('strong',text));
    parent.append(el('blockquote',item.quote));
  }
  return boxes;
}
function renderCurationConflicts(target,conflicts){
  for(const item of (conflicts??[]).slice(0,8))
    target.append(el('p','证据待核对：'+item.subject+'的'+item.relation+'有多个值（'+item.values.join('、')+'）。'));
}
submit('curation-form',async()=>{
  const ids=Array.from($('curation-selection').selectedOptions,o=>o.value),stamp=seq;
  const params={ids,kind:$('curation-kind').value,focus:$('curation-focus').value.trim(),title:$('curation-title').value.trim()};
  $('curation-output').replaceChildren();
  const result=await rpc('curation-preview',params);
  if(stamp!==seq)return;
  const output=$('curation-output');output.append(el('h4',result.title));
  renderCurationConflicts(output,result.conflicts);
  if(!result.items.length){output.append(el('p','没有找到符合条件的证据。'));return;}
  const boxes=renderCurationItems(output,result.items,true);
  if(result.kind==='graph')for(const i of (result.conflicts??[]).flatMap(c=>c.positions))if(boxes[i])boxes[i].disabled=true;
  const button=el('button',result.kind==='wiki'?'保存所选证据为库内草稿':'确认并保存所选关系');
  button.type='button';output.append(button);
  button.addEventListener('click',()=>void mutate(async()=>{
    if(stamp!==seq||!button.isConnected)return;
    const selected=boxes.filter(b=>b.checked).map(b=>Number(b.value));
    if(!selected.length){status('请选择要保存的结果。');return;}
    const saved=await rpc('curation-save',{...params,selected,digest:result.digest,confirm:true});
    if(stamp===seq&&button.isConnected){output.replaceChildren(el('p','已保存 '+saved.saved+' 条证据。'));status('结果仅保存在当前知识库。');}
  }));
});
$('curation-load').addEventListener('click',()=>void mutate(async()=>{
  const stamp=seq,result=await rpc('curation-list');
  if(stamp!==seq)return;
  const output=$('curation-output');output.replaceChildren();
  if(result.unavailableCount)output.append(el('p','有 '+result.unavailableCount+' 条已保存引用的证据发生变化或已移除，不作为当前证据展示。'));
  for(const rec of result.results){
    const card=el('article');
    card.append(el('h4',rec.title),el('p',rec.kind==='wiki'?'库内 Wiki 草稿':'库内已确认关系'));
    if(rec.missingEvidence)card.append(el('p','部分证据已变化，请重新核对。'));
    renderCurationConflicts(card,rec.conflicts);renderCurationItems(card,rec.items,false);output.append(card);
  }
  if(!result.results.length)output.append(el('p','当前库没有可查看的整理结果。'));
}));
