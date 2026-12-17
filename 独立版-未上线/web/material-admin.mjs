const get=id=>document.getElementById('material-'+id);
const q=new URLSearchParams(location.search), scope=q.has('spaceId')||q.has('baseId')?{spaceId:q.get('spaceId')??'',baseId:q.get('baseId')??''}:{};
const node=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
const status=text=>get('status').textContent=text;
async function call(action,data={}){
  const r=await fetch('/api/material-admin/'+action,{method:'POST',headers:{'X-Twin-Request':'1','Content-Type':'application/json'},body:JSON.stringify(data)});
  const result=await r.json();if(!r.ok)throw Error(result.error||'暂时无法处理。');return result;
}
const wrap=fn=>(...args)=>Promise.resolve().then(()=>fn(...args)).catch(e=>status(e.message));
const settings=get('settings');
if(Object.keys(scope).length){
  get('versions-panel').hidden=true;
  const back=get('scope-return');back.href='/scoped-knowledge?'+new URLSearchParams(scope);back.textContent='返回当前知识库';
  get('scope-help').hidden=false;
}
async function sync(){
  const r=await call('state',scope);for(const [key,val] of Object.entries(r.profile))settings.elements[key].value=val;
  get('store').textContent='当前原文数据库：'+(r.storage.active==='d1'?'D1':'本机 SQLite')+'。对象存储'+r.storage.objects;
}
settings.onsubmit=e=>{e.preventDefault();void wrap(async()=>{
  const p=settings.elements;await call('settings',{...scope,confirm:true,profile:{parser:p.parser.value,target:p.target.valueAsNumber,overlap:p.overlap.valueAsNumber}});
  await sync();status('设置已保存。');
})();};
get('preview').onsubmit=e=>{e.preventDefault();void wrap(async()=>{
  const r=await call('preview',{...scope,body:e.target.elements.body.value});get('result').replaceChildren(...r.chunks.map(x=>{
    const li=node('li','原文第 '+x.startLine+'–'+x.endLine+' 行');li.append(node('pre',x.text));return li;
  }));status('已预览 '+r.chunks.length+' 个分块，没有写入资料。');
})();};
async function versions(id,before){
  const r=await call('versions',{id,...(before?{before}:{})}), list=get('revisions'), original=get('original');list.replaceChildren();original.textContent='';
  for(const v of r.versions){
    const li=node('li','v'+v.revision+' · '+v.title+' · '+v.at);
    const view=node('button','查看原文');
    view.onclick=wrap(async()=>{const data=await call('revision',{id:v.id});original.textContent=data.body??'此类型不在版本管理页显示原文。';});li.append(' ',view);
    if(v.restorable){const restore=node('button','恢复为新版本');restore.onclick=wrap(async()=>{
      if(!confirm('将 v'+v.revision+' 的原文恢复为一个新版本？当前版本会保留。'))return;
      await call('restore',{id:v.id,current:r.latest,confirm:true});status('已恢复为新版本。');await versions(id);
    });li.append(' ',restore);}
    list.append(li);
  }
  if(r.next){const button=node('button','更早版本');button.onclick=wrap(()=>versions(id,r.next));list.append(button);}
}
get('source').onsubmit=e=>{e.preventDefault();void wrap(()=>versions(e.target.elements.id.valueAsNumber))();};
let parsed=[], sequence=0;
get('file').onchange=wrap(async()=>{
  const run=++sequence, f=get('file').files[0], pick=get('file-part');
  parsed=[];pick.hidden=true;pick.replaceChildren();get('preview').elements.body.value='';
  if(!f)return;
  const {inspectMaterial}=await import('/materials.mjs');
  const material=await inspectMaterial(f,{readPDF:async file=>(await import('/pdf/text.mjs')).extractPDF(file)});
  if(run!==sequence)return;
  if(material.hints.codes.length)throw Error('文件疑似含敏感凭据；尚未把文字发送给站点。');
  parsed=material.parts;
  for(const [index,part] of parsed.entries()){const option=node('option',part.title);option.value=String(index);pick.append(option);}
  pick.hidden=false;pick.onchange();
  status('浏览器已在本地解析文件，尚未发送文字。');
});
get('file-part').onchange=()=>{get('preview').elements.body.value=parsed[Number(get('file-part').value)]?.body??'';};
void wrap(sync)();
