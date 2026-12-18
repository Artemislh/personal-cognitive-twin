const root=document.querySelector('[data-project-view]');
if(root&&document.body.dataset.personal==='true'){
  const kind=root.dataset.projectView;
  const select=root.querySelector('select'),status=root.querySelector('[data-project-status]');
  const contents=root.querySelector('[data-project-results]');
  const initial=new URLSearchParams(location.search).get('project')??'';
  let picked=initial,sequence=0,recheck;
  root.hidden=false;
  const node=(tag,value)=>{
    const element=document.createElement(tag);
    element.textContent=value;
    return element;
  };
  const link=(label,href)=>{
    const a=node('a',label);
    a.href=href;
    return a;
  };
  const proofLink=proof=>link('打开原文 · 第 '+proof.line+' 行',
    '/?'+new URLSearchParams({source:proof.id,line:proof.line})+'#source-detail');
  function paint(project){
    const q=new URLSearchParams({project:project.key});
    const related=kind==='wiki'?link('查看证据图谱','/?'+q+'#knowledge-graph'):link('打开项目 Wiki','/wiki?'+q);
    contents.append(related);
    if(project.aliases?.length)contents.append(node('p','别名和曾用名 · '+project.aliases.join('、')));
    if(kind==='wiki'){
      const timeline=node('details',''),body=node('div','');
      timeline.append(node('summary','查看项目历史变化'),body);
      contents.append(timeline);
      timeline.addEventListener('toggle',async()=>{
        if(!timeline.open||body.childNodes.length)return;
        body.textContent='正在核对各版本的原文…';
        try{
          const response=await fetch('/api/personal-projects?'+q+'&history=1',{credentials:'same-origin'});
          if(!response.ok)throw Error();
          const entries=(await response.json()).project?.timeline;
          if(!entries)throw Error();
          body.replaceChildren();
          if(!entries.length)body.textContent='暂时没有可核对的变化。';
          const more=node('button','查看更早的记录');
          more.type='button';
          const show=()=>{
            more.remove();
            for(const item of entries.splice(-20).reverse()){
              const label={alias:'别名',rename:'改名',move:'归属纠正',chat:'聊天原话'}[item.kind]??
                item.title+' · v'+item.sourceVersion;
              const section=node('section','');
              section.className='evidence';
              section.append(node('h3',label),node('small',(item.changed?'变更 '+item.changed.date+' · ':'实际变更时间未知 · ')+
                (item.modifiedAt?'文件修改 '+new Date(item.modifiedAt).toLocaleString('zh-CN')+' · ':'')+
                '入库 '+new Date(item.recordedAt).toLocaleString('zh-CN')),node('blockquote',item.excerpt),proofLink(item));
              if(item.changed&&(item.changed.id!==item.id||item.changed.line!==item.line)){
                const proof=proofLink(item.changed);
                proof.textContent='核对变更时间';
                section.append(document.createTextNode(' · '),proof);
              }
              body.append(section);
            }
            if(entries.length)body.append(more);
          };
          more.onclick=show;
          show();
        }catch{body.textContent='暂时无法读取项目历史，请刷新后重试。';}
      });
    }
    for(const group of project.conflicts){
      const section=node('section','');
      section.className='evidence';
      section.append(node('h3',group.subject+' · '+group.relation+'有不同说法'));
      for(const proof of group.proofs){
        const label=proof.author==='user'?'聊天原话':proof.title+' · v'+proof.sourceVersion;
        section.append(node('blockquote',proof.excerpt),node('span',label+' · '),proofLink(proof));
      }
      if(group.total>group.proofs.length)section.append(node('p','共 '+group.total+' 种说法，显示前 '+group.proofs.length+' 种。'));
      contents.append(section);
    }
    if(kind==='wiki'){
      for(const point of project.points){
        const section=node('section','');
        section.className='evidence';
        section.append(node('h3',point.status==='corrected'?'按你的更正':point.author==='user'?'聊天原话':point.title+' · v'+point.sourceVersion),node('blockquote',point.excerpt),proofLink(point));
        contents.append(section);
      }
      if(!project.points.length&&!project.conflicts.length)contents.append(node('p','已识别项目，暂时没有可整理的正文。'));
    }else{
      const key=text=>text.trim().normalize('NFKC').toLowerCase();
      const facts=project.edges.map(({subject,relation,object,proof,status})=>({
        subject,relation:relation+(status==='conflict'?'（待核对）':status==='corrected'?'（已更正）':''),object,from:key(subject),to:key(object),
        version_id:proof.id,line_no:proof.line,title:proof.title,rev:proof.sourceVersion,active:1
      }));
      window.dispatchEvent(new CustomEvent('twin:project-graph',{detail:{project:project.label,facts}}));
      if(!facts.length)contents.append(node('p','暂时没有可查证的关系。'));
    }
  }
  async function load(){
    clearTimeout(recheck);
    const seq=++sequence;
    try{
      const query=picked?'?'+new URLSearchParams({project:picked}):'';
      const response=await fetch('/api/personal-projects'+query,{credentials:'same-origin'});
      if(!response.ok)throw Error();
      const data=await response.json();
      if(seq!==sequence)return;
      if(data.indexing&&root.offsetParent!==null)recheck=setTimeout(load,900);
      contents.replaceChildren();
      if(data.project)picked=data.project.key;
      const available=data.projects.some(item=>item.key===picked);
      select.replaceChildren(new Option('选择项目',''),...data.projects.map(item=>new Option(item.label,item.key)));
      select.value=available?picked:'';
      select.disabled=!data.projects.length;
      if(data.project){
        status.textContent=(data.project.limited?'仅展示前 10 项分歧 · ':'')+data.project.sourceCount+' 条来源';
        paint(data.project);
      }else{
        window.dispatchEvent(new CustomEvent('twin:project-graph',{detail:null}));
        status.textContent=data.paused?'自动整理已暂停。':data.indexing?'正在整理已有原文…':data.missing?'该项目当前没有可用来源。':
          !data.projects.length?'发现项目相关的聊天或资料后，这里会自动更新。':'';
        if(!picked&&kind==='wiki'&&data.projects.length){
          picked=data.projects[0].key;
          void load();
        }
      }
    }catch{
      if(seq!==sequence)return;
      contents.replaceChildren();
      window.dispatchEvent(new CustomEvent('twin:project-graph',{detail:null}));
      status.textContent='项目资料暂时无法读取。';
    }
  }
  function selectProject(key){
    picked=key;
    const url=new URL(location.href);
    if(picked)url.searchParams.set('project',picked);
    else url.searchParams.delete('project');
    history.replaceState(null,'',url);
    void load();
  }
  select.addEventListener('change',()=>selectProject(select.value));
  window.addEventListener('twin:project-graph-clear',()=>{
    if(kind==='graph')selectProject('');
  });
  window.addEventListener('focus',load);
  window.addEventListener('twin:projects-changed',load);
  window.addEventListener('hashchange',()=>{if(!root.closest('[hidden]'))void load();});
  void load();
}
