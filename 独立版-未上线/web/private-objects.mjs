const get=id=>document.getElementById(id), endpoint='/api/private-objects/', upload=get('upload');
const status=text=>get('status').textContent=text;
const element=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
const wrap=fn=>(...args)=>Promise.resolve().then(()=>fn(...args)).catch(e=>status(e.message));
async function post(action,data={}){
  const r=await fetch(endpoint+action,{method:'POST',headers:{'X-Twin-Request':'1','Content-Type':'application/json'},body:JSON.stringify(data)});
  const out=await r.json();if(!r.ok)throw Error(out.error??'暂时无法处理。');return out;
}
let next;
async function list(cursor){
  const container=get('files'), r=await post('list',cursor?{cursor}:{});
  if(!cursor)container.replaceChildren();
  for(const f of r.files){
    const row=element('li',''),a=element('a',f.name), b=element('button','删除');
    a.href=endpoint+'download/'+encodeURIComponent(f.id);
    b.onclick=wrap(async()=>{if(!confirm('永久删除此文件？文本资料不会改动。'))return;
      await post('delete',{id:f.id,confirm:true});await list();status('已删除文件。');});
    row.append(a,' · '+f.bytes+' 字节 ',b);container.append(row);
  }
  next=r.next;get('more').hidden=!next;
}
upload.onsubmit=e=>{
  e.preventDefault();
  void wrap(async()=>{
    const file=upload.elements.file.files[0];if(!file||file.size<1||file.size>5*1024*1024)throw Error('请选择不超过 5 MB 的非空文件。');
    const button=upload.querySelector('button');button.disabled=true;
    try{
      const r=await fetch(endpoint+'upload',{method:'POST',headers:{'X-Twin-Request':'1','X-Twin-Filename':encodeURIComponent(file.name),
        'Content-Type':'application/octet-stream'},body:file});
      const out=await r.json();if(!r.ok)throw Error(out.error??'上传未完成。');
      upload.reset();await list();status('文件已保存。');
    }finally{button.disabled=false;}
  })();
};
get('more').onclick=wrap(()=>next&&list(next));
void wrap(async()=>{const r=await post('state');if(!r.configured){status('此部署尚未启用对象存储，可以继续使用已有的文本资料库。');return;}
  upload.hidden=false;await list();status('私人对象存储可用。');})();
