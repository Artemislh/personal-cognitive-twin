const by=id=>document.getElementById(id);
const mk=(tag,text)=>{const node=document.createElement(tag);node.textContent=text;return node;};
const panel=by('model-control');
if(panel){
  const msg=by('model-control-message'),summary=by('model-control-readiness'),form=by('model-control-form');
  const allow=by('model-control-allow'),save=by('model-control-save'),review=by('model-control-confirm');
  let current=null,busy=false,preview=null;
  const modes={
    'not-configured':'未配置云端凭据。证据模式可继续使用。',
    'model-required':'已配置凭据，但没有有效的模型名称。',
    'configured-not-verified':'已配置，尚未验证连通性。不会自动发起测试。',
    'offline-disabled':'当前独立版本禁用云端。'
  };
  async function call(payload){
    const out=await fetch('/api/model-control',payload?{
      method:'POST',headers:{'X-Twin-Request':'1','Content-Type':'application/json'},body:JSON.stringify(payload)
    }:{cache:'no-store'});
    const value=await out.json();if(!out.ok)throw Error(value.error??'无法加载模型设置。');return value;
  }
  function paint(r){
    current=r;allow.checked=r.allowCloud;
    const add=(key,text)=>{const box=mk('div','');box.className='setting-fact';box.append(mk('strong',key),mk('p',text));return box;};
    summary.replaceChildren(add('默认回复',r.workspaceEnabled?'站内证据。只查原话与已确认的记忆。':'管事人已暂停，仍可保存原话。'),
      add('本机模型','在对话页准备此设备的模型。需要逐轮选择，不会转发到云端。'),
      add(r.cloudStatus==='not-configured'?'云端 · 未接通':'云端模型',(r.activeModel?'已配置模型：'+r.activeModel+'。':'')+(modes[r.cloudStatus]??'状态未知。')+
        (r.allowCloud?' 配置好后仍需逐轮授权。':' 此空间已禁止云端回复。')));
  }
  function controls(){
    allow.disabled=save.disabled=busy||!current;
    by('model-control-reload').disabled=busy;
  }
  function clear(){preview=null;review.hidden=true;review.replaceChildren();}
  async function load(){
    if(busy)return;busy=true;clear();controls();msg.textContent='正在读取模型状态…';
    try{paint(await call());msg.textContent='';}
    catch(e){msg.textContent=e.message;}
    finally{busy=false;controls();}
  }
  by('model-control-reload').addEventListener('click',()=>void load());
  allow.addEventListener('input',clear);
  form.addEventListener('submit',e=>{
    e.preventDefault();clear();
    if(!current||busy)return;
    if(allow.checked===current.allowCloud){msg.textContent='设置没有变更。';return;}
    preview=allow.checked;
    const btn=mk('button','确认保存');btn.type='button';
    const cancel=mk('button','继续编辑');cancel.type='button';cancel.className='secondary';
    const actions=mk('div','');actions.className='actions';actions.append(btn,cancel);
    review.append(mk('p',preview?'允许在已配置时手动选用云端；不默认上传任何资料。':'关闭后本人的所有新对话都不能调用云端。'),actions);
    review.hidden=false;btn.focus();
    cancel.addEventListener('click',()=>{clear();allow.focus();});
    btn.addEventListener('click',async()=>{
      if(busy||preview===null||allow.checked!==preview)return;
      const payload={confirm:true,allowCloud:preview,expectedRevision:current.revision};
      busy=true;controls();btn.disabled=true;
      try{paint(await call(payload));clear();msg.textContent='模型使用设置已保存。';
        window.dispatchEvent(new Event('twin:model-settings-changed'));save.focus();}
      catch(err){msg.textContent=err.message;}
      finally{busy=false;controls();btn.disabled=false;}
    });
  });
  controls();
  window.addEventListener('twin:section-open',event=>{if(event.detail===panel.id&&!current)void load();});
  if(!panel.hidden&&!panel.closest('[data-pane]').hidden)void load();
}
