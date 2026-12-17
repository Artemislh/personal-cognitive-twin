const $=id=>document.getElementById('viewer-'+id);
const fields=new URLSearchParams(location.hash.slice(1)),spaceId=fields.get('space'),grantId=fields.get('grant');
const el=(tag,value)=>{const node=document.createElement(tag);if(value!==undefined)node.textContent=value;return node;};
let serial=0;
async function request(action,params={}){
  const response=await fetch('/api/scoped-viewer',{method:'POST',headers:{'Content-Type':'application/json','X-Twin-Request':'1'},
    body:JSON.stringify({spaceId,grantId,action,...params})});
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'未能读取授权内容。');
  return data;
}
$('issue').addEventListener('click',async()=>{
  if(!window.confirm('生成一份短期访客身份回执？'))return;
  try{const result=await request('identity-receipt',{confirm:true});$('receipt').textContent=result.receipt;$('status').textContent='回执将在 '+new Date(result.expiresAt).toLocaleTimeString()+' 失效。';}
  catch(e){$('status').textContent=e.message;}
});
async function browse(){
  const stamp=++serial,query=$('query').value.trim(),baseId=$('base').value;
  $('faq').replaceChildren();$('messages').replaceChildren();
  if(!baseId)return;
  try{
    const data=await request(query?'viewer-search':'viewer-browse',{baseId,query});
    if(stamp!==serial)return;
    for(const faq of data.faqs){
      const article=el('article');article.append(el('h4',faq.question),el('p',faq.answer));$('faq').append(article);
      if(faq.source){
        const button=el('button','查看引用原文');button.type='button';
        button.addEventListener('click',async()=>{
          try{const item=await request('viewer-source',{baseId,id:faq.source});if(stamp===serial)article.append(el('p',item.message.text));}
          catch(e){if(stamp===serial){$('status').textContent=e.message;$('faq').replaceChildren();$('messages').replaceChildren();}}
        });
        article.append(button);
      }
    }
    for(const msg of data.messages){const article=el('article',msg.text);$('messages').append(article);}
    if(!data.faqs.length)$('faq').append(el('p','没有匹配的常见问答。'));
    if(!data.messages.length)$('messages').append(el('p',data.recall?'没有匹配的消息。':'此空间已关闭原文检索。'));
  }catch(e){if(stamp===serial)$('status').textContent=e.message;}
}
$('search').addEventListener('submit',e=>{e.preventDefault();void browse();});
$('base').addEventListener('change',()=>{$('query').value='';void browse();});
async function initialize(){
  if(!spaceId||!grantId)return;
  try{const {space,bases}=await request('viewer-bases');
    $('enroll').hidden=true;$('work').hidden=false;$('name').textContent=space.name;$('desc').textContent=space.description;
    for(const base of bases){const opt=el('option',base.name);opt.value=base.id;$('base').append(opt);}
    await browse();
  }catch(e){$('status').textContent=e.message;}
}
void initialize();
