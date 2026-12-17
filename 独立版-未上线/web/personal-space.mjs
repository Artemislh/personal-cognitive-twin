import { SPACE_START_VIEWS, personalSpaceShape } from './personal-space-format.mjs';

const routes={dialogue:'agent',library:'reference-library',graph:'knowledge-graph',memory:'memory',settings:'settings'};
const el=(tag,text)=>{const node=document.createElement(tag);if(text)node.textContent=text;return node;};
const labelFor=(text,field)=>{const label=el('label',text);label.htmlFor=field.id;return label;};
const rpc=async payload=>{
  const response=await fetch('/api/personal-space',payload===undefined?{cache:'no-store'}:{
    method:'POST',headers:{'Content-Type':'application/json','X-Twin-Request':'1'},body:JSON.stringify(payload)});
  const data=await response.json();
  if(!response.ok)throw new Error(data.error||'未能读取空间设置。');
  return data;
};
export function mountPersonalSpace(){
  const pane=document.getElementById('settings');
  const card=document.getElementById('personal-space-settings');
  if(!pane||!card||card.querySelector('form'))return;
  card.classList.add('card');
  const heading=el('h2','常规');heading.id='personal-space-title';card.setAttribute('aria-labelledby',heading.id);
  const details=el('p','空间名称和说明只用于这个工作台，不会分享资料或写入分身记忆。');
  const form=el('form'), name=el('input'),description=el('textarea'),start=el('select');
  name.type='text';name.id='personal-space-name';name.required=true;name.maxLength=40;name.autocomplete='off';
  description.id='personal-space-description';description.maxLength=240;description.rows=2;
  start.id='personal-space-start';
  for(const [key,title] of Object.entries(SPACE_START_VIEWS)){
    const option=el('option',title);option.value=key;start.append(option);
  }
  const actions=el('div');actions.className='actions';
  const review=el('button','保存');review.type='submit';
  const reload=el('button','重置');reload.type='button';reload.className='secondary';
  actions.append(review,reload);
  const status=el('p','正在加载空间设置。');status.setAttribute('role','status');status.className='muted';
  form.append(labelFor('空间名称',name),name,labelFor('空间说明（可选）',description),description,
    labelFor('默认首页',start),start,actions);
  card.append(heading,details,form,status);
  const sidebar=document.querySelector('.workspace-owner');
  const sidebarText=sidebar&&[...sidebar.childNodes].find(n=>n.nodeType===3&&n.textContent.trim());
  let revision=null,busy=false,confirmed=null,usedNavigation=false,loadFailed=false;
  const lock=()=>{
    for(const field of [name,description,start])field.disabled=revision===null||busy;
    const dirty=revision!==null&&JSON.stringify(draft())!==JSON.stringify(confirmed);
    review.disabled=revision===null||busy||!dirty;
    reload.disabled=busy||(!loadFailed&&!dirty);
    reload.textContent=loadFailed?'重试':'取消修改';
  };
  const apply=(data)=>{
    const settings=personalSpaceShape(data.settings);
    if(!settings||!Number.isSafeInteger(data.revision)||data.revision<0)throw Error('空间设置格式无效。');
    revision=data.revision;confirmed=settings;
    name.value=settings.name;description.value=settings.description;start.value=settings.start;
    if(sidebarText)sidebarText.textContent=settings.name;
  };
  const cancelStartup=()=>{usedNavigation=true;};
  const enteredWithoutLink=!location.hash;
  document.addEventListener('click',cancelStartup,{capture:true,once:true});
  document.addEventListener('keydown',cancelStartup,{capture:true,once:true});
  window.addEventListener('hashchange',cancelStartup,{once:true});
  async function load(initial){
    if(busy)return;
    loadFailed=false;busy=true;lock();status.textContent='正在加载空间设置。';
    try{
      apply(await rpc());status.textContent='';
      if(initial&&enteredWithoutLink&&!usedNavigation&&!location.hash&&confirmed.start!=='dialogue'){
        const link=document.querySelector('#app-nav a[href="#'+routes[confirmed.start]+'"]');
        if(link)link.click();
        else if(document.getElementById(routes[confirmed.start]))location.hash=routes[confirmed.start];
      }
    }catch(e){loadFailed=true;status.textContent=e.message||'未能加载空间设置。';}
    finally{busy=false;lock();}
  }
  const draft=()=>personalSpaceShape({name:name.value.trim(),description:description.value.replace(/\r\n?/gu,'\n').trim(),start:start.value});
  form.addEventListener('input',()=>{status.textContent='';lock();});
  reload.addEventListener('click',()=>{
    if(loadFailed){void load(false);return;}
    apply({settings:confirmed,revision});status.textContent='已取消未保存的修改。';lock();
  });
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(busy||revision===null)return;
    const settings=draft();
    if(!settings){status.textContent='名称需为 1–40 字，说明最多 240 字。';return;}
    if(JSON.stringify(settings)===JSON.stringify(confirmed))return;
    busy=true;lock();status.textContent='正在保存…';
    try{apply(await rpc({expectedRevision:revision,settings,confirm:true}));status.textContent='已保存。默认首页只影响下次直接打开工作台。';}
    catch(e){status.textContent=e.message||'未能保存空间设置。';}
    finally{busy=false;lock();name.focus({preventScroll:true});}
  });
  window.addEventListener('beforeunload',event=>{
    if(revision!==null&&JSON.stringify(draft())!==JSON.stringify(confirmed)){event.preventDefault();event.returnValue=true;}
  });
  void load(true);
}

mountPersonalSpace();
