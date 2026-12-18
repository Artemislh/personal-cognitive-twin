// The change log refers to native user turns. Re-indexing text never executes commands.
const projectFamilySQL=`CASE WHEN r.name_key IS NOT NULL THEN 'file:'||r.name_key
  WHEN n.source_key GLOB 'document-*' THEN substr(n.source_key,1,50) ELSE n.source_key END`;
const projectFileJoin=`LEFT JOIN original_file_segments seg ON seg.owner=n.owner AND seg.source=n.id
  LEFT JOIN original_file_revisions r ON r.owner=seg.owner AND r.id=seg.revision`;
// Background OCR creates a revision, but is never a new user upload.
const uploadOrderSQL=`COALESCE((SELECT base FROM original_file_checks c WHERE c.owner=n.owner AND c.source=r.head),r.head,n.id)`;
const projectSpellings=name=>[name.label,...(name.aliases??[])];
const projectHasKey=(name,key)=>projectSpellings(name).some(label=>projectKey(label)===key);
const projectByKey=(names,key)=>names.find(name=>projectHasKey(name,key));
const projectCanonical=(names,name)=>name&&(projectByKey(names,name.key)??name);

export function foldProjectChanges(events){
  const groups=new Map(),moves=new Map();
  for(const event of events){
    if(event.kind==='move'){moves.set(event.family,event);continue;}
    const key=projectKey(event.prior);
    const group=groups.get(key)??{label:event.prior,labels:new Map([[key,event.prior]])};
    const other=groups.get(projectKey(event.label));
    if(other&&other!==group){
      for(const [spelling,label] of other.labels){
        group.labels.set(spelling,label);
        groups.set(spelling,group);
      }
    }
    group.labels.set(projectKey(event.label),event.label);
    if(event.kind==='rename')group.label=event.label;
    groups.set(key,group);
    groups.set(projectKey(event.label),group);
  }
  const resolve=raw=>{
    if(!raw)return null;
    const group=groups.get(raw.key);
    if(!group)return raw;
    const label=group.label,key=projectKey(label);
    return {key,label,aliases:[...group.labels].filter(([k])=>k!==key).map(([,value])=>value)};
  };
  return {moves,resolve};
}

async function projectDirectory(db,owner,before=Number.MAX_SAFE_INTEGER){
  const {results:events}=await db.prepare(`SELECT c.*,t.body,t.created_at,${projectFamilySQL} AS family
    FROM personal_project_changes c JOIN note_versions t ON t.id=c.turn AND t.owner=c.owner
    LEFT JOIN note_versions n ON n.id=c.target AND n.owner=c.owner ${projectFileJoin}
    WHERE c.owner=? AND c.turn<? AND t.rev=1 AND t.source_key GLOB '~dialogue-*'
      AND (c.target IS NULL OR n.id IS NOT NULL) ORDER BY c.turn`).bind(owner,before).all();
  const {moves,resolve}=foldProjectChanges(events);
  // Inherit an unambiguous project from a linked original. An explicit move
  // always takes precedence and a withdrawn/deleted anchor stops contributing.
  const {results:linked}=await db.prepare(`SELECT 'file:'||r.name_key AS family,g.project,
      CASE WHEN a.source_key GLOB 'document-*' THEN substr(a.source_key,1,50) ELSE a.source_key END AS origin
    FROM original_file_needs g JOIN note_versions a ON a.owner=g.owner AND a.id=g.source
    JOIN original_file_segments s ON s.owner=g.owner AND s.source=g.target
    JOIN original_file_revisions r ON r.owner=s.owner AND r.id=s.revision
    WHERE g.owner=? AND g.source<? AND g.target<? AND (g.turn IS NULL OR g.turn<?)
      AND (a.source_key GLOB '~dialogue-*' OR NOT EXISTS(SELECT 1 FROM note_versions z
        WHERE z.owner=a.owner AND z.source_key=a.source_key AND z.rev>a.rev))`).bind(owner,before,before,before).all();
  const inherited=new Map();
  for(const row of linked){
    const name=resolve(projectName(moves.get(row.origin)?.label??row.project??''));
    if(!name||moves.has(row.family))continue;
    if(!inherited.has(row.family))inherited.set(row.family,new Map());
    inherited.get(row.family).set(name.key,name);
  }
  for(const [family,labels] of inherited)if(labels.size===1)moves.set(family,labels.values().next().value);
  const override=family=>resolve(projectName(moves.get(family)?.label??''));
  return {events,moves,resolve,override};
}

function projectChangeIntent(raw){
  if(!raw||raw.length>230||/^(?:>|请问|能不能|可不可以|别人说|有人说)|^[「“"‘'『][^」”"’'』]*[」”"’'』][。！!]?$/u.test(raw.trim())||/[\r\n?？]|(?:吗|呢)[。！!]?$|(?:不要|不用|别把|不想|能否|是否|建议|可能|先别|打算|考虑|据说|听说|他说|她说|说过|例如|示例|改名为啥|改名为什么|先不|暂不|不改名|不叫|叫啥)/u.test(raw)||
    PERSONAL_EXCLUSION.test(raw)||PERSONAL_REPORT.test(raw)||projectUnsafe(raw))return null;
  const text=raw.trim().replace(/[。！!]+$/u,'').replace(/^(?:请帮我|帮我|请|更正[：:]|纠正[：:])\s*/u,'');
  const clean=s=>s.trim().replace(/^[《「“"]|[》」”"](?=项目$|$)/gu,'');
  if(/^(?:如果|假如|把这句话|他说|她说|不要|别|禁止|为什么|能不能|可以|请问|听说|帮我问|取消|撤销|介绍|比如|我想|有人说)/u.test(text))return null;
  const same=/^(.{2,44}?)(?:和|与|跟)(.{2,44}?)(?:其实)?是同一个项目$/u.exec(text);
  if(same){
    const prior=projectName(clean(same[1])),next=projectName(clean(same[2]));
    if(prior&&next)return {kind:'alias',prior,next,explicit:true,link:true};
  }
  const rename=/^(?:把|将)?(.{2,44}?)\s*(?:正式)?(?:改名为|改名叫|改名成|改名|更名为|更名|改叫|以后叫|现在叫)\s*(.{2,44})$/u.exec(text);
  const alias=/^(?:给|为)(.{2,44}?)(?:添加|增加|加上|加一个|加个|设置)(?:一个)?别名[：:]?\s*(.{2,44})$/u.exec(text)
    ??/^(?:把|将)?(.{2,44}?)(?:的)?别名(?:设置为|设为|定为)\s*(.{2,44})$/u.exec(text)
    ??/^(.{2,44}?)\s*(?:的?别名(?:是|为|[：:])?|又叫|也叫|又称|简称为|简称叫|简称)\s*(.{2,44})$/u.exec(text);
  const inverse=/^(.{2,44}?)是(.{2,44}?)的(?:别名|简称)$/u.exec(text);
  if(rename||alias||inverse){
    const [,a,b]=rename??alias??inverse;
    const prior=projectName(clean(inverse?b:a)),next=projectName(clean(inverse?a:b));
    if(prior&&next&&!prior.label.includes('项目')&&!next.label.includes('项目')&&!/什么|哪个|怎么|如何|吗$|谁$/u.test(next.label)&&!/(?:准备|计划|考虑|如果|要不要|是否|不|的名称|可能|改成|原来|想)$/u.test(prior.label))return {kind:rename?'rename':'alias',prior,next,explicit:clean(inverse?b:a).endsWith('项目')};
  }
  const move=/^(.{1,135}?)不是.{2,42}?项目的?[，,]\s*(?:而是|是|属于)(.{2,44}?)项目的?$/u.exec(text)
    ??/^(?:把|将)?(.{1,135}?)\s*(?:其实|应该|应该是|应当|重新)?(?:归到|改归到|归入|划入|移到|挪到|放到|归属到|属于|归在|归类到|算到|是)\s*(.{2,44}?)项目(?:下|里|中|的)?$/u.exec(text);
  if(move){
    const next=projectName(clean(move[2]));
    if(/^(?:这|那|他|她|我|这里|那里)$/u.test(move[1])||/什么|哪个|哪里|怎么|如何|谁/u.test(move[2]))return null;
    const target=clean(move[1].replace(/^(?:文件|资料)\s*(?=[《「“"])/u,''));
    if(next&&target&&!/^(?:别|不|禁止|不能|如果|是否|为什么|能不能|请勿)/u.test(target)&&!/(?:不|不应|不能|不是|别|勿)$/u.test(target))
      return {kind:'move',next,target};
  }
  return null;
}

async function projectMoveTargets(db,owner,before,reference){
  const numbered=/^(?:(?:来源|资料|原话|文件)\s*[#＃]?|[#＃])\s*([1-9]\d{0,13})$/u.exec(reference);
  const recent=/^(?:我)?(?:刚才|刚刚|刚|最近|最新|上一份|上一个|这份|这个|上次)(?:我)?(?:上传|导入|拖入|传|发)?(?:的)?(?:那份|那张|那个|这份|这个|一个)?(?:资料|文件|文档|图片|照片)?$/u.test(reference);
  const chat=/^(?:刚才|刚刚|上一条|上条|上一句|刚才那条|这条)(?:我说的|的)?(?:那句|那条)?(?:话|消息|原话|聊天|记录)?$/u.test(reference);
  // "这份资料" refers to the last answer, unless a new file arrived afterwards.
  // An explicit "刚上传" always uses upload order, never a title guessed from the prompt.
  if(/^(?:这份|这个|刚才那份|刚才那个)(?:资料|文件|文档|图片|照片)?$/u.test(reference)){
    const last=await db.prepare(`SELECT v.id,v.rev,v.body,o.body AS original_body FROM note_versions v
      JOIN note_versions o ON o.owner=v.owner AND o.source_key=v.source_key AND o.rev=1
      WHERE v.owner=? AND v.id<? AND v.source_key GLOB '~dialogue-*' AND v.rev=2 ORDER BY v.id DESC LIMIT 1`)
      .bind(owner,before).first();
    if(last){
      const newer=await db.prepare(`SELECT 1 AS newer FROM note_versions n ${projectFileJoin} WHERE n.owner=? AND ${uploadOrderSQL} >? AND n.id<? AND n.source_key GLOB 'document-*' LIMIT 1`)
        .bind(owner,last.id,before).first();
      if(!newer){
        const template=fallbackCitationLines(splitTurn(last).reply);
        if(template?.personal){
          const pinned=new Map();
          for(const id of new Set(template.ids.filter(Boolean))){
            const [source]=await projectMoveTargets(db,owner,before,'#'+id);
            if(source&&!source.source_key.startsWith(CHAT))pinned.set(source.family,source);
          }
          return [...pinned.values()];
        }
      }
    }
  }
  const predicate=numbered?'n.id=?':recent?'(r.id IS NOT NULL OR n.source_key GLOB \'document-*\')':
    chat?"n.source_key GLOB '~dialogue-*' AND n.rev=1":"(r.name=? OR (r.id IS NULL AND n.source_key NOT GLOB '~*' AND instr(n.title,?)>0))";
  const {results}=await db.prepare(`SELECT n.id,n.title,n.body,n.source_key,n.rev,r.name,r.rev AS version,
    ${projectFamilySQL} AS family,s.names FROM note_versions n ${projectFileJoin}
    LEFT JOIN personal_project_sources s ON s.owner=n.owner AND s.source=n.id
    WHERE n.owner=? AND n.id<? AND ${numbered?personalProofSourceSQL:personalVectorSourceSQL}
      AND ${predicate} ORDER BY ${recent?uploadOrderSQL+' DESC, ':''}n.id DESC ${!numbered&&(recent||chat)?'LIMIT 1':''}`)
    .bind(owner,before,...(numbered?[Number(numbered[1])]:recent||chat?[]:[reference,reference])).all();
  const matches=new Map();
  for(const row of results){
    if(!numbered&&!recent&&!chat&&!row.name&&row.title!==reference&&
      row.title.replace(/^\[[^\]]+\]\s*/u,'').replace(/\s+\d+\/\d+$/u,'')!==reference)continue;
    if(row.source_key.startsWith(CHAT)&&!(await projectSourceSpans(db,owner,row)).length)continue;
    if(!matches.has(row.family))matches.set(row.family,row);
  }
  return [...matches.values()];
}

async function applyProjectChange(db,owner,before,command,policy){
  const directory=await projectDirectory(db,owner,before);
  const names=await knownProjects(db,owner,before,directory);
  const {kind}=command;
  let prior=command.prior&&projectByKey(names,command.prior.key),next=command.next,target=null,reply;
  const stop=message=>({known:false,memories:[],evidence:[],scopeReply:'项目归类未改动。'+message});
  if(kind==='move'){
    const matches=await projectMoveTargets(db,owner,before,command.target);
    if(!matches.length)return stop('没有找到这份资料。请用文件全名或回答里的来源编号。');
    if(matches.length>1){
      const options=matches.slice(0,6).map(row=>{
        const labels=directory.override(row.family)?.label??JSON.parse(row.names??'[]').map(n=>directory.resolve(n).label).join('、');
        return '来源 #'+row.id+'（'+(labels||'未归类')+' · v'+(row.version??row.rev)+'）';
      });
      return stop('有同名资料或多个可能的来源，'+options.join('、')+'。请指定编号，例如「把来源 #'+matches[0].id+' 归到'+next.label+'项目」。');
    }
    const row=matches[0];
    target=row.id;
    prior=directory.override(row.family)??directory.resolve(JSON.parse(row.names??'[]')[0]);
    next=directory.resolve(next);
    if(directory.override(row.family)?.key===next.key)return stop('这份资料已经归在「'+next.label+'」项目。');
    reply='已将来源 #'+target+' 归到「'+next.label+'」项目。'+(row.name?'这份文件的所有版本一起归入，原件和引用不变。':'原文和引用不变。');
  }else{
    if(!prior&&!command.explicit)return stop('请提供已有项目名，或明确写出「项目」。');
    prior??=directory.resolve(command.prior);
    const occupied=projectByKey(names,next.key)??(directory.resolve(next).aliases?directory.resolve(next):null);
    if(occupied&&occupied.key!==prior.key&&!command.link)
      return stop('「'+next.label+'」已属于另一个项目，已保留各自的资料。如果确实是同一项目，可以说「'+prior.label+'和'+next.label+'是同一个项目」。');
    if(prior.key===next.key||kind==='alias'&&occupied?.key===prior.key)return stop('这个名称已指向「'+prior.label+'」项目。');
    reply=kind==='rename'?'已将「'+prior.label+'」项目改名为「'+next.label+'」。旧名仍然可以用来查找。':
      '已将「'+next.label+'」设为「'+prior.label+'」项目的别名。';
  }
  const changed=await db.prepare(`INSERT INTO personal_project_changes(owner,turn,kind,prior,label,target)
    SELECT ?,?,?,?,?,? WHERE ${currentSettingRevisionSQL}=? AND EXISTS(
      SELECT 1 FROM note_versions WHERE owner=? AND id=? AND rev=1 AND source_key GLOB '~dialogue-*')
    AND (? IS NULL OR EXISTS(SELECT 1 FROM note_versions WHERE owner=? AND id=?))
    ON CONFLICT(turn) DO NOTHING RETURNING turn`)
    .bind(owner,before,kind,prior?.label??null,next.label,target,owner,GOVERNANCE_KEY,policy,owner,before,target,owner,target).first();
  if(!changed)return stop('指令或资料已变化，请重新核对。');
  return {known:true,memories:[],evidence:[],scopeReply:reply};
}
