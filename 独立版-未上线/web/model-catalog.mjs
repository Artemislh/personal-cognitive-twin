const modelPanel=document.getElementById('model-control');
if(modelPanel){
  const make=(tag,text='')=>{const n=document.createElement(tag);n.textContent=text;return n;};
  const box=make('section'),heading=make('h3','模型目录'),info=make('p','按用途保存首选模型。目录选择不会自动改写对话、资料或外部调用方式。');
  const form=make('form'),status=make('p');status.setAttribute('role','status');
  const reload=make('button','刷新目录');reload.type='button';
  box.append(heading,info,reload,form,status);modelPanel.append(box);
  const labels={dialogue:'对话',embedding:'向量',rerank:'重排',vision:'视觉',speech:'语音'};
  const readiness={'binding-missing':'缺少部署凭据','configured-not-verified':'已配置，未测试','local-unavailable':'本机 Ollama 未启用','local-unverified':'可测试本机 Ollama'};
  async function api(p){
    const r=await fetch('/api/model-catalog',p?{method:'POST',
      headers:{'X-Twin-Request':'1','Content-Type':'application/json'},body:JSON.stringify(p)}:{cache:'no-store'});
    const j=await r.json();if(!r.ok)throw Error(j.error??'目录请求失败。');return j;
  }
  let state,busy=false;
  async function run(job){if(busy)return;busy=true;try{await job();}catch(e){status.textContent=e.message;}finally{busy=false;}}
  function paint(){
    form.replaceChildren();
    if(state.personal){
      info.textContent='对话模型保存后生效。选择向量模型后，系统自动为现有资料构建索引。';
      if(state.entries.some(e=>e.provider==='hosted'))document.body.dataset.cloudAvailable='true';
    }
    for(const [key,label] of Object.entries(labels).filter(([key])=>!state.personal||['dialogue','embedding'].includes(key))){
      const row=make('p'),field=make('label',label+' '),select=make('select');select.name=key;
      const empty=make('option',state.selected[key]&&!state.entries.some(e=>e.id===state.selected[key])?'原选项不可用':
        state.personal?(key==='embedding'?'仅用文字检索':'仅用证据问答'):'不指定');empty.value='';select.append(empty);
      for(const e of state.entries.filter(m=>m.type===key)){
        const option=make('option',e.model+' · '+(readiness[e.status]??'未知'));option.value=e.id;option.selected=state.selected[key]===e.id;select.append(option);
      }
      field.append(select);row.append(field);
      const probe=make('button','测试连接');probe.type='button';
      const sync=()=>{probe.hidden=!state.entries.some(e=>e.id===select.value&&
        (e.status==='local-unverified'||state.personal&&e.provider==='hosted'));};
      select.addEventListener('change',sync);sync();
      probe.addEventListener('click',()=>void run(async()=>{
        const selected=state.entries.find(e=>e.id===select.value),target=selected?.provider==='hosted'?'云端模型':'本机 Ollama';
        if(!window.confirm('只向'+target+'发送固定测试文本。继续？'))return;
        const r=await api({action:'probe',id:select.value,confirm:true});
        status.textContent=r.status==='synthetic-probe-passed'?'连接测试通过。':'未能验证模型连接。';
      }));
      row.append(probe);form.append(row);
    }
    const save=make('button','保存首选模型');save.type='submit';save.disabled=!state.entries.length&&!Object.keys(state.selected).length;form.append(save);
    if(!state.entries.length)status.textContent=state.personal?'当前没有可用模型。启动本机 Ollama 并准备模型后，可以刷新目录。':'部署尚未提供模型目录。';
  }
  reload.addEventListener('click',()=>void run(async()=>{state=await api();paint();}));
  form.addEventListener('submit',e=>{e.preventDefault();void run(async()=>{
    if(!window.confirm('保存这组按用途选择的首选模型？'))return;
    const selected=Object.fromEntries([...new FormData(form)].filter(([,v])=>v));
    state=await api({action:'select',expectedRevision:state.revision,selected,confirm:true});paint();
    status.textContent=state.personal?'模型设置已保存。需要时系统会自动更新语义索引。':'首选模型已保存。';
    if(state.personal)window.dispatchEvent(new Event('twin:model-settings-changed'));
  });});
  void run(async()=>{state=await api();paint();});
}
