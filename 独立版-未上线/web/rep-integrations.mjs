const it=id=>document.getElementById('it-'+id);
const el=(tag,t)=>Object.assign(document.createElement(tag),t===undefined?{}:{textContent:t});
const message=t=>it('message').textContent=t;
async function api(data){
 const response=await fetch('/api/rep-integrations',data?{method:'POST',headers:{'Content-Type':'application/json','X-Twin-Request':'1'},body:JSON.stringify(data)}:{});
 const result=await response.json();if(!response.ok)throw Error(result.error??'暂时不可用。');return result;
}
let state,editName='',pending=false;
function fire(fn){return async e=>{
 e?.preventDefault();if(pending)return;
 pending=true;message('处理中…');
 try{await fn();}catch(err){message(err.message);}finally{pending=false;}
};}
const save=body=>api({...body,expected:state.revision,confirm:true});
function reset(){
 editName='';it('skill').reset();it('name').readOnly=false;it('mcp-share').disabled=true;it('checklist').replaceChildren();
}
function checkable(items){
 const out=it('checklist');out.replaceChildren(...items.map(t=>{
   const li=el('li'),label=el('label'),checkbox=el('input');checkbox.type='checkbox';
   label.append(checkbox,document.createTextNode(t));li.append(label);return li;
 }));
}
function fill(){
 const {settings,searchReady,searchProvider,mcpHosted,mcpChat}=state;
 it('search-enabled').checked=settings.web;
 it('search').hidden=!settings.web||!searchReady;
 it('search-status').textContent=searchReady?(settings.web?'已启用 · '+searchProvider+(searchProvider==='维基百科'?'（仅百科条目）':''):'可用：'+searchProvider+'。手动开启后可使用。'):'搜索服务未配置。站内资料搜索不受影响。';
 it('provider-consent').textContent='只把搜索词发送给'+(searchProvider??'搜索服务')+'，不发送对话或资料';
 it('search-scope').textContent=mcpChat?'允许聊天按需查询公开网页和仓库文档':'允许我手动发起公开网页搜索';
 it('mcp-share-row').hidden=!mcpHosted;
 it('mcp-status').textContent=mcpChat?'在聊天说「用 MCP 查 openai/openai-cookbook 文档目录」。DeepWiki 只接收你输入的公开仓库名。':
   mcpHosted?'通过站点的私有 MCP 应用连接。客户端可读取你授权的 Skill 清单和有限运行状态。':'这个运行环境未启用 MCP。';
 if(mcpChat)it('skill-use').textContent='在聊天发送 /skill 查看内置 Skill，或发送 /skill 名称 主题。首选本机模型可按你保存的步骤整理本机证据。';
 it('skills').replaceChildren(...settings.skills.map(s=>{
   const li=el('li');li.append(el('strong',s.name),document.createTextNode(' · '+(s.active?'已启用':'停用')+(s.mcp?' · MCP 可读':'')+' · '+s.description));
   const edit=el('button','编辑');edit.type='button';edit.className='secondary';
   edit.onclick=()=>{
     editName=s.name;it('name').value=s.name;it('name').readOnly=true;it('description').value=s.description;
     it('steps').value=s.steps.join('\n');it('active').checked=s.active;it('mcp-share').disabled=!s.active;it('mcp-share').checked=s.mcp;
     it('description').focus();
   };
   const run=el('button','打开清单');run.type='button';run.className='secondary';run.disabled=!s.active;
   run.onclick=fire(async()=>{const a=await api({action:'run-skill',name:s.name});checkable(a.checklist);message('已打开步骤清单，没有执行脚本。');});
   const remove=el('button','撤下');remove.type='button';remove.className='secondary';
   remove.onclick=fire(async()=>{if(!window.confirm('撤下 '+s.name+'？连接的 MCP 客户端将不能再读取。')){message('已取消。');return;}
     state=await save({action:'remove-skill',name:s.name});if(editName===s.name)reset();fill();message('已撤下。');
   });
   li.append(edit,run,remove);return li;
 }));
}
it('search-settings').addEventListener('submit',fire(async()=>{
 state=await save({action:'web-settings',enabled:it('search-enabled').checked});fill();message('搜索设置已保存。');
}));
it('search').addEventListener('submit',fire(async()=>{
 it('search-results').replaceChildren();
 const a=await api({action:'search',query:it('query').value.trim(),provider:state.searchProvider,confirm:it('search-consent').checked});
 it('search-consent').checked=false;
 for(const r of a.results){
   const li=el('li'),link=el('a',r.title);
   link.href=r.url;link.target='_blank';link.rel='noopener noreferrer';
   li.append(link,el('p',r.snippet));it('search-results').append(li);
 }
 message(a.results.length?'搜索结果仅供核对，未写入资料库。':'没有找到网页结果。');
}));
it('active').addEventListener('change',()=>{
 it('mcp-share').disabled=!it('active').checked;if(!it('active').checked)it('mcp-share').checked=false;
});
it('clear').addEventListener('click',reset);
it('skill').addEventListener('submit',fire(async()=>{
 const name=it('name').value.trim(),s={name,description:it('description').value.trim(),active:it('active').checked,mcp:it('mcp-share').checked,
   steps:it('steps').value.split(/\r?\n/u).map(v=>v.trim()).filter(Boolean)};
 if(s.mcp&&!window.confirm('允许 MCP 客户端读取这个 Skill 的用途和步骤？其他资料不会发送。')){message('已取消。');return;}
 state=await save({action:'put-skill',skill:s});reset();fill();message('Skill 已保存。');
}));
api().then(r=>{state=r;fill();}).catch(e=>message(e.message));
