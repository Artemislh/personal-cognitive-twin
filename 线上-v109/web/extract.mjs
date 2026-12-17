const $=id=>document.getElementById(id);
const make=(tag,text)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;return el;};
const status=text=>{$('feedback').textContent=text;};
const wiki='/api/wiki', graph='/api/graph/extract';
let chosen=new Map(),stamp=0,searchSeq=0;
async function api(path,action,input={}){
  const r=await fetch(path,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Twin-Request':'1'},body:JSON.stringify({action,...input})});
  const data=await r.json();if(!r.ok)throw Error(data.error||'暂时不能处理。');return data;
}
function run(fn){return async event=>{event?.preventDefault();const b=event?.submitter??event?.currentTarget;
  if(b?.matches('button'))b.disabled=true;status('');
  try{await fn();}catch(e){status(e.message);}finally{if(b?.matches('button'))b.disabled=false;}
};}
function invalidate(){stamp++;$('contents').replaceChildren();$('results').hidden=true;}
function chosenList(){
  $('chosen').replaceChildren(...[...chosen].map(([id,name])=>{
    const li=make('li',name+' '),button=make('button','移除');button.type='button';
    button.onclick=()=>{chosen.delete(id);chosenList();invalidate();$('source-picker').focus();};
    li.append(button);return li;
  }));
  if(!chosen.size)$('chosen').append(make('li','还未选择资料。'));
}
async function sources(){
  const seq=++searchSeq,{sources}=await api(wiki,'sources',{query:$('query').value.trim()});
  if(seq!==searchSeq)return;
  $('source-picker').replaceChildren(...sources.map(s=>new Option(s.title+' · 版本 '+s.rev,s.id)));
  if(!sources.length)status('没有找到匹配资料。');
}
$('find').onsubmit=run(sources);
$('add').onsubmit=run(()=>{
  const option=$('source-picker').selectedOptions[0];if(!option)return;
  if(chosen.size>=8&&!chosen.has(+option.value))throw Error('一次最多处理 8 份资料。');
  chosen.set(+option.value,option.textContent);chosenList();invalidate();
});
$('configure').addEventListener('input',()=>{
  const isWiki=$('mode').value==='wiki';
  $('wiki-settings').hidden=!isWiki;$('graph-settings').hidden=isWiki;invalidate();
});
$('configure').onsubmit=run(async()=>{
  if(!chosen.size)throw Error('先选至少一份资料。');
  const params={ids:[...chosen.keys()],focus:$('focus').value.trim()},seq=++stamp;
  const isWiki=$('mode').value==='wiki';
  Object.assign(params,isWiki?{granularity:$('granularity').value,requirements:$('requirements').value}:
    {library:$('library').value.trim(),scope:$('scope').value});
  $('results').hidden=true;status('正在预览…');
  const data=await api(isWiki?wiki:graph,isWiki?'suggest':'preview',params);
  if(seq!==stamp)return;
  const out=$('contents');out.replaceChildren();$('results').hidden=false;$('results-title').focus();
  status(data.truncated?'结果过多，显示本次预览的上限；可缩小范围。':'');
  if(isWiki){
    if(!data.pages.length)out.append(make('p','没有找到符合条件的原文；可改提取重点。'));
    for(const p of data.pages){
      const section=make('section'),title=make('h3',p.title),save=make('button','保存这份草稿');section.className='evidence';
      section.append(title);for(const e of p.excerpts)section.append(make('blockquote','第 '+e.line+' 行 · '+e.quote));
      save.onclick=run(async()=>{
        if(save.dataset.saved||seq!==stamp)return;
        const draft=await api(wiki,'draft',{title:p.title,refs:p.refs});
        save.dataset.saved='1';
        const link=make('a','打开草稿并核对');link.href='/wiki#'+draft.id;save.replaceWith(link);link.focus();
      });
      section.append(save);out.append(section);
    }
    return;
  }
  if(!data.edges.length){out.append(make('p','没有找到明确的关系。可改筛选条件或选择更多资料。'));return;}
  const form=make('form'),boxes=[];
  for(const [i,edge] of data.edges.entries()){
    const label=make('label'),box=make('input'),caption=make('span',' '+edge.subject+' → '+edge.relation+' → '+edge.object);
    box.type='checkbox';box.value=String(i);label.append(box,caption);boxes.push(box);
    form.append(label,make('blockquote',edge.title+' · 第 '+edge.line+' 行\n'+edge.quote));
  }
  const button=make('button','确认选中关系并写入图谱');form.append(button);out.append(form);
  form.onsubmit=run(async()=>{
    const selected=boxes.filter(b=>b.checked).map(b=>+b.value);
    if(!selected.length)throw Error('先勾选要写入图谱的关系。');
    if(stamp!==seq)return;
    const saved=await api(graph,'confirm',{...params,digest:data.digest,selected,confirm:true});
    if(stamp!==seq)return;
    const link=make('a','打开知识图谱');link.href='/#knowledge-graph';out.replaceChildren(make('p','已确认 '+saved.saved+' 条关系。'),link);link.focus();
  });
});
chosenList();await run(sources)();
