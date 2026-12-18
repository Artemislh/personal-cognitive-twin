const PROJECT_GENERATION=5;
const PROJECT_HEADER='我在「{name}」项目的资料里找到了这些原文：';
const PROJECT_DISAGREEMENT='我在「{name}」项目里发现了不同说法。请核对原文，更正时请写明项目名、字段和新值：';
const PROJECT_HEADER_PATTERN=/^我在「([^」]{2,40})」项目(?:的资料里找到了这些原文|里发现了不同说法。请核对原文，更正时请写明项目名、字段和新值)：$/u;
const PROJECT_CORRECTION=/^(?:我)?(?:更正|纠正)\s*[:：，,]\s*/u;
const PROJECT_LABEL=/^[\p{L}\p{N}][\p{L}\p{N} .·_-]{0,38}[\p{L}\p{N}]$/u;
const PROJECT_GENERIC=/^(?:项目|这个|那个|该项|这些|那些|当前|上次|上个|上一个|其他|另外|另一个|某个|个人|同一个|今天|新建|相关|同类|具体|测试|示例|不知道|内部|客户|多个|[这个那该各每本原新旧子某别一两]?)$/u;
const PROJECT_FOLLOW=/^(?:那(?:个项目|这个项目|它|具体|现在|接下来|还|就|先|怎么|什么|何时|要|的|再|呢)?|这个项目|该项目|刚才(?:那个项目)?|接着|继续|补充(?:一下)?|另外)(?=[，,：:\s]|[\p{Script=Han}]|$)/u;
const PROJECT_QUESTION=/(?:[?？]|吗[。.]?$|呢[。.]?$|(?:什么|多少|谁|几次|还是|哪[些个天里位]|怎么|如何|是否|多久|几点|何时|还缺)[^。！]{0,26}$)/u;
const PROJECT_REQUEST=/^(?:请|帮我|查|找|看|给我|总结|介绍|说说|讲讲|回复|我想(?:看|查|了解|知道))/u;
const PROJECT_ARTIFACT=/^(?:部署|架构|需求|接口|研发|开发|设计|实施|发布|上线|环境|测试|运维|巡检|迁移|复盘|变更|规划|方案|总结|进度|纪要|说明|笔记|配置|资料|手册|验收|故障|排查|排期|记录|备份|会议|状态|readme|notes?|design|deploy|report|plan|spec|config|meeting|status|runbook)(?:\b|[\p{Script=Han}_-]|$)/iu;
const PROJECT_OPENER=/^(?:(?:请(?:问|帮我)?|帮我|查一下|查查|查询|查|找一下|找找|我想知道|我想了解|我想查|我正在做|我在做|我在|我要看|说一下|说说|给我|看看|关于|我负责的|我负责|我们做的|我们在做|更新一下|今天把|今天跟进|刚刚把|这周把|同步一下|跟进一下)[\s，,：:]*)+/u;
const PROJECT_FIELD=/^(进度|状态|决定|结论|待办|下一步|风险|阻塞|负责人|截止日期|上线时间|已完成|当前进展|里程碑)\s*[：:]\s*(\S.+)$/u;
const PROJECT_REJECTED_ROLE=/^(?:别|不要|不查|不看|并非|不是|而非|引用|转述|假设|例如|譬如|比如|示例)/u;
const PROJECT_SENSORS=/[\p{Cf}\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u;
const projectKey=label=>norm(label).replace(/\s+/gu,' ');

function projectName(raw){
  const label=raw.trim().normalize('NFKC').replace(/\s+/gu,' ').replace(/项目$/u,'').trim();
  if(!PROJECT_LABEL.test(label)||PROJECT_GENERIC.test(label)||PROJECT_ARTIFACT.test(label)||
    PROJECT_REJECTED_ROLE.test(label)||personalSensitive(label)||/^(?:我(?:的|们|把|要|想|刚|跟|在)|他们的|\d+$)/u.test(label))return null;
  return {key:projectKey(label),label};
}

function declaredProject(text){
  const heading=text.trim().replace(/^(?:#{1,6}\s+|[-*]\s+|\*\*)/u,'');
  const explicit=/^(?:所属项目|项目名称|项目名|项目)\s*[：:]\s*([^，,。！？?!：:]{2,42})$/u.exec(heading);
  const named=/^[「“《]?([\p{L}\p{N} .·_-]{2,40})项目[」”》]?\s*(?:[：:]|$)/u.exec(heading);
  return explicit?projectName(explicit[1].replace(/^[「“《]|[」”》]$/gu,'')):named?projectName(named[1]):null;
}

function projectCue(text){
  const start=text.trim().normalize('NFKC').replace(PROJECT_CORRECTION,'').replace(PROJECT_OPENER,'');
  const declared=declaredProject(start);
  if(declared)return declared;
  const named=/^[「“《]?([\p{L}\p{N} .·_-]{2,40}?)项目[」”》]?/u.exec(start);
  return named?projectName(named[1]):null;
}

function projectTitle(row){
  if(row.source_key.startsWith(CHAT)||row.source_key.startsWith('archive-'))return null;
  const title=row.title.replace(/^\[[^\]]+\]\s*/u,'').replace(/\s+\d+\/\d+$/u,'').replace(/\.[a-z\d]{1,8}$/iu,'');
  const named=/^(.{2,42}?)\s*项目\s*[-—_丨：:]\s*\S/u.exec(title);
  const artifact=/^(.{2,42}?)(?:项目\s*|\s*[-—_丨：:]\s*|\s+)(.+)$/u.exec(title);
  return declaredProject(title)??(named?projectName(named[1]):null)??
    (artifact&&PROJECT_ARTIFACT.test(artifact[2])?projectName(artifact[1]):null);
}

export function originalFileProjects(name,parts){
  const found=new Map();
  const title=projectTitle({title:name,source_key:'document-'});
  if(title)found.set(title.key,{...title,position:0});
  let fence=false;
  for(const [position,part] of parts.entries()){
    const safe=!projectUnsafe(part.body);
    for(const line of lines(part.body)){
      if(/^\s*(?:\x60{3,}|~{3,})/u.test(line)){fence=!fence;continue;}
      if(fence||!safe)continue;
      const mark=declaredProject(line);
      if(mark&&!found.has(mark.key))found.set(mark.key,{...mark,position});
    }
  }
  return [...found.values()];
}

function projectNameHits(text,names){
  const hay=projectKey(text),hits=[];
  for(const name of names)for(const spelling of projectSpellings(name)){
    const literal=projectKey(spelling);
    for(let at=hay.indexOf(literal);at!==-1;at=hay.indexOf(literal,at+literal.length)){
      const end=at+literal.length;
      if(/^[a-z0-9]/u.test(literal)&&/[a-z0-9]/u.test(hay[at-1]??'')||
        /[a-z0-9]$/u.test(literal)&&/[a-z0-9]/u.test(hay[end]??''))continue;
      hits.push({...name,at,end});
    }
  }
  // A longer name wins only where the literal matches overlap.
  const chosen=[];
  for(const hit of hits.sort((a,b)=>(b.end-b.at)-(a.end-a.at)||a.at-b.at)){
    if(!chosen.some(other=>hit.at<other.end&&other.at<hit.end))chosen.push(hit);
  }
  return chosen.sort((a,b)=>a.at-b.at);
}

const uniqueProjects=names=>[...new Map(names.filter(Boolean).map(name=>[name.key,name])).values()];
const projectUnsafe=text=>PROJECT_SENSORS.test(text.replace(/^\uFEFF/u,''))||personalSensitive(text);

async function projectSourceSpans(db,owner,row,includeQuestions=false){
  if(projectUnsafe(row.title)||projectUnsafe(row.body))return [];
  const chat=row.source_key.startsWith(CHAT), archive=row.source_key.startsWith('archive-');
  const copied=chat?await dialogueCopySpans(db,owner,row.id):undefined;
  const validLines=archive?new Set((archiveRecords(row.body)??[])
    .filter(turn=>turn.author==='user'&&turn.branch==='selected'&&!turn.split&&!projectUnsafe(turn.text))
    .flatMap(turn=>lines(turn.text).map((_,index)=>turn.line+index))):null;
  // A request for a brief must not become a new project or a statement in its own Wiki.
  if(chat){
    const user=splitTurn(row).user;
    if(/^(?:如果|假设|比如|举例|转述|引用|玩笑|据说|以上是)/u.test(user.trim()))return [];
    if(fileLinkIntent(user)||versionQuestion(user)||projectChangeIntent(user)||projectReportIntent(user))return [];
    const intent=parseChatToolIntent(user);
    if(intent)return includeQuestions&&intent.skill&&intent.topic?
      [{text:prepareChatTopic(intent,''),author:'user'}]:[];
  }
  let fence=false;
  return benchSpans(row,copied).filter(span=>{
    const text=span.text.trim();
    if(/^(?:`{3,}|~{3,})/u.test(text)){fence=!fence;return false;}
    if(fence)return false;
    return text&&!span.quotedAssistant&&!span.labeledExternalAdvice&&!span.fiction&&
      (!validLines||validLines.has(span.line))&&!PROJECT_SENSORS.test(text)&&
      (span.author!=='user'||!PERSONAL_EXCLUSION.test(text)&&!PERSONAL_REPORT.test(text)&&
        !/^[>「『“"]/u.test(text)&&(includeQuestions||!PROJECT_QUESTION.test(text)));
  });
}

async function projectPredecessor(db,owner,before,createdAt,known=[]){
  const cutoff=new Date(Date.parse(createdAt)-2*60*60*1000).toISOString();
  const {results}=await db.prepare(`SELECT id,source_key,title,body,rev,created_at FROM note_versions
    WHERE owner=? AND source_key GLOB '~dialogue-*' AND rev=1 AND id<? AND created_at>=? AND created_at<=?
    ORDER BY id DESC LIMIT 5`).bind(owner,before,cutoff,createdAt).all();
  for(const row of results){
    const spans=await projectSourceSpans(db,owner,row,true);
    const names=uniqueProjects(spans.flatMap(span=>[projectCanonical(known,projectCue(span.text)),...projectNameHits(span.text,known)]));
    if(names.length===1)return {name:names[0],source:row.id};
    if(names.length>1||!spans.length||!PROJECT_FOLLOW.test(spans[0].text.trim()))break;
  }
  return null;
}

async function indexPersonalProjectSource(db,owner,row,policy){
  const spans=await projectSourceSpans(db,owner,row);
  const title=spans.length?projectTitle(row):null;
  const names=uniqueProjects([title,...spans.map(span=>span.author==='user'?projectCue(span.text):declaredProject(span.text))]);
  const follow=!names.length&&row.source_key.startsWith(CHAT)&&spans.length&&PROJECT_FOLLOW.test(spans[0].text.trim())?
    await projectPredecessor(db,owner,row.id,row.created_at,await knownProjects(db,owner,row.id)):null;
  await db.prepare(`INSERT INTO personal_project_sources(owner,source,generation,names,follow_key,follow_source)
    SELECT ?,?,?,?,?,? WHERE ${currentSettingRevisionSQL}=? AND EXISTS(
      SELECT 1 FROM note_versions n WHERE n.owner=? AND n.id=? AND ${personalVectorSourceSQL})
    AND (? IS NULL OR EXISTS(SELECT 1 FROM note_versions a WHERE a.owner=? AND a.id=? AND a.rev=1 AND a.source_key GLOB '~dialogue-*'))
    ON CONFLICT(owner,source) DO UPDATE SET generation=excluded.generation,names=excluded.names,
      follow_key=excluded.follow_key,follow_source=excluded.follow_source
    WHERE personal_project_sources.generation<>excluded.generation`)
    .bind(owner,row.id,PROJECT_GENERATION,JSON.stringify(names),follow?.name.key??null,follow?.source??null,
      owner,GOVERNANCE_KEY,policy,owner,row.id,follow?.source??null,owner,follow?.source??null).run();
}

async function refreshPersonalProjectSource(env,owner,id){
  if(env.TWIN_PERSONAL_MODE!==true)return;
  const db=env.DB,policy=await governance(db,owner);
  if(!policy.enabled)return;
  const row=await db.prepare(`SELECT n.id,n.source_key,n.title,n.body,n.rev,n.created_at FROM note_versions n
    WHERE n.owner=? AND n.id=? AND ${personalVectorSourceSQL}`).bind(owner,id).first();
  if(row)await indexPersonalProjectSource(db,owner,row,policy.revision);
}

export async function runPersonalProjectsBatch(env,owner){
  if(env.TWIN_PERSONAL_MODE!==true)return false;
  const db=env.DB,policy=await governance(db,owner);
  if(!policy.enabled)return false;
  const {results}=await db.prepare(`SELECT n.id,n.source_key,n.title,n.body,n.rev,n.created_at FROM note_versions n
    WHERE n.owner=? AND ${personalVectorSourceSQL} AND NOT EXISTS(SELECT 1 FROM personal_project_sources s
      WHERE s.owner=n.owner AND s.source=n.id AND s.generation=?) ORDER BY n.id DESC LIMIT 20`)
    .bind(owner,PROJECT_GENERATION).all();
  for(const row of results)await indexPersonalProjectSource(db,owner,row,policy.revision);
  return results.length===20;
}

async function knownProjects(db,owner,before,directory=null){
  directory??=await projectDirectory(db,owner,before);
  const {results}=await db.prepare(`SELECT s.names,${projectFamilySQL} AS family FROM personal_project_sources s
    JOIN note_versions n ON n.owner=s.owner AND n.id=s.source ${projectFileJoin}
    WHERE n.owner=? AND n.id<? AND s.generation=? AND s.names<>'[]' AND ${personalVectorSourceSQL}
    ORDER BY n.id DESC`).bind(owner,before,PROJECT_GENERATION).all();
  const active=results.flatMap(row=>directory.moves.has(row.family)?[]:JSON.parse(row.names).map(directory.resolve));
  for(const change of directory.events){
    if(change.kind!=='move'||directory.moves.get(change.family)===change)active.push(directory.resolve(projectName(change.label)));
  }
  for(const key of directory.moves.keys())active.push(directory.override(key));
  return uniqueProjects(active);
}

async function inferPersonalProject(db,owner,message,before){
  if(PERSONAL_ALLERGY_QUESTION.test(message)||!memoryQuestion(message).length)return null;
  const directory=await projectDirectory(db,owner,before);
  const names=await knownProjects(db,owner,before,directory);
  const safe=memoryQuestion(message).filter(text=>!PERSONAL_EXCLUSION.test(text));
  const cues=safe.map(text=>directory.resolve(projectCue(text)));
  const mentioned=uniqueProjects([...cues,...safe.flatMap(text=>projectNameHits(text,names))]);
  if(mentioned.length>1)return {ambiguous:true};
  const original=safe.find(text=>PROJECT_QUESTION.test(text))??safe[0]??'';
  let name=mentioned[0], inherited=false;
  if(!name&&PROJECT_FOLLOW.test(original)){
    const row=await db.prepare('SELECT created_at FROM note_versions WHERE owner=? AND id=?').bind(owner,before).first();
    const prior=row&&await projectPredecessor(db,owner,before,row.created_at,names);
    if(prior&&names.some(project=>project.key===prior.name.key)){name=prior.name;inherited=true;}
  }
  if(!name)return null;
  name=projectByKey(names,name.key)??{key:name.key,label:name.label};
  let query=projectKey(original).replace(PROJECT_CORRECTION,'').replace(PROJECT_OPENER,'').replace(/^[「“《]/u,'');
  const loc=projectNameHits(query,[name])[0];
  if(loc)query=(query.slice(0,loc.at)+' '+query.slice(loc.end).replace(/^(?:项目)?[」”》]?/u,'')).trim();
  if(inherited)query=query.replace(PROJECT_FOLLOW,'').trim();
  query=query.replace(/^[\s，,：:的]+/u,'');
  const overview=!query||/^(?:(?:最新|目前|现在|整体|当前|概况|进度|项目|状态|最近|给个|帮我|总结|介绍|讲讲|情况|做得|有什么|有何|有哪些|怎么样|怎样|怎么|如何|说说|什么|是什么|复盘|一下|的|[呀吧呢吗?？。！!，,\s]))+$/u.test(query);
  const correction=PROJECT_CORRECTION.test(original)&&!inherited;
  const capture=!PROJECT_QUESTION.test(original)&&!PROJECT_REQUEST.test(original)&&(correction||safe.length>1||
    /[：:]|(?:已|改为|改成|改到|定在|以.+为准|设为|为|是|依赖|写入|投递|准备|打算|完成|接通|决定|确认).+[。.]?$|(?:完成|接通|上线|确认|通过|结束)(?:了)?[。.]?$/u.test(query));
  const normalized=query.replace(/^(?:什么时间|什么时候|何时|哪天|几点)上线[?？。]?$/u,'上线时间')
    .replace(/^(?:由)?谁(?:来)?负责[?？。]?$/u,'负责人');
  const term=personalSearchTopic(normalized
    .replace(/^(?:目前|当前|现在|最近)?(?:还)?(?:有没有|有哪些|有什么|有何|哪些)/u,'')
    .replace(/(?:是|为|有)?(?:多少|多长时间|多久|谁)(?:[?？。])?$/u,''))??'';
  return {name,directory,names:uniqueProjects([...names,name]),query:term,overview,capture};
}

const projectHistorySQL=`(${personalProofSourceSQL} OR (substr(n.source_key,1,1)<>'~' AND n.source_key NOT GLOB 'archive-*'))`;
async function personalProjectScope(db,owner,selection,before,history=false){
  const {name,names}=selection,directory=selection.directory??await projectDirectory(db,owner,before);
  const keys=JSON.stringify(projectSpellings(name).map(projectKey));
  const assigned=JSON.stringify([...directory.moves.keys()].filter(key=>directory.override(key)?.key===name.key));
  const rows=(await db.prepare(`WITH spellings AS (SELECT value AS key FROM json_each(?)),
    family AS (
      SELECT DISTINCT substr(n.source_key,1,50) AS prefix
      FROM personal_project_sources s JOIN note_versions n ON n.owner=s.owner AND n.id=s.source, json_each(s.names) p
      WHERE n.owner=? AND n.id<? AND ${history?'1':'s.generation=?'} AND ${history?projectHistorySQL:personalVectorSourceSQL}
        AND n.source_key GLOB 'document-*' AND json_extract(p.value,'$.key') IN (SELECT key FROM spellings)
    )
    SELECT n.id,n.source_key,n.title,n.body,n.rev,COALESCE(r.rev,n.rev) AS source_version,n.created_at,
      ${projectFamilySQL} AS family,seg.page,r.name AS filename,r.head AS file_head,
      CASE WHEN fig.source IS NULL THEN cc.sheet ELSE json_extract(fig.visual,'$.sheet') END AS sheet,fig.source AS figure,
      CASE WHEN a.id IS NOT NULL THEN s.follow_key END AS follow_key,
      EXISTS(SELECT 1 FROM family WHERE substr(n.source_key,1,50)=prefix) AS in_family,
      CASE WHEN EXISTS(SELECT 1 FROM family WHERE substr(n.source_key,1,50)=prefix) THEN
      (SELECT COUNT(DISTINCT CASE WHEN json_extract(p.value,'$.key') IN (SELECT key FROM spellings)
          THEN '' ELSE json_extract(p.value,'$.key') END)
        FROM personal_project_sources other JOIN note_versions f ON f.owner=other.owner AND f.id=other.source,
          json_each(other.names) p WHERE f.owner=n.owner AND f.id<? AND
          substr(f.source_key,1,50)=substr(n.source_key,1,50) AND f.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=f.owner AND z.source_key=f.source_key)) ELSE 0 END AS family_projects
    FROM note_versions n ${projectFileJoin}
    LEFT JOIN original_file_cells cc ON cc.owner=n.owner AND cc.source=n.id
    LEFT JOIN original_file_figures fig ON fig.owner=n.owner AND fig.source=n.id
    LEFT JOIN personal_project_sources s ON s.owner=n.owner AND s.source=n.id AND s.generation=?
      LEFT JOIN note_versions a ON a.owner=n.owner AND a.id=s.follow_source AND a.id<?
    WHERE n.owner=? AND n.id<? AND ${history?projectHistorySQL:personalVectorSourceSQL}
      AND (EXISTS(SELECT 1 FROM spellings k WHERE instr(lower(n.title),k.key)>0 OR instr(lower(n.body),k.key)>0
             OR (s.follow_key=k.key AND a.id IS NOT NULL))
        OR ${projectFamilySQL} IN (SELECT value FROM json_each(?))
        OR EXISTS(SELECT 1 FROM family WHERE substr(n.source_key,1,50)=prefix)
        OR EXISTS(SELECT 1 FROM json_each(s.names) p WHERE json_extract(p.value,'$.key') IN (SELECT key FROM spellings)))
    ORDER BY n.id DESC`)
    .bind(keys,owner,before,...(history?[]:[PROJECT_GENERATION]),before,PROJECT_GENERATION,before,owner,before,assigned).all()).results;
  // One workbook may contain several unrelated projects. Inherit a project
  // only from an unambiguous heading on the same sheet or page and revision.
  const local=new Map();
  const place=row=>JSON.stringify([row.file_head,row.sheet,row.page]);
  for(const row of rows){
    if(!row.file_head||(!row.sheet&&!row.page)||row.figure||projectUnsafe(row.body)||projectUnsafe(row.title))continue;
    const key=place(row);
    for(const line of lines(row.body)){
      const project=directory.resolve(declaredProject(line));
      if(!project)continue;
      if(!local.has(key))local.set(key,new Set());
      local.get(key).add(project.key);
    }
  }
  const bySource=new Map();
  for(const row of rows){
    const moved=directory.override(row.family);
    if(moved&&moved.key!==name.key)continue;
    const spans=await projectSourceSpans(db,owner,row);
    if(moved){
      row.reassigned=true;
      if(spans.length)bySource.set(row.id,{row,spans,lines:new Set(spans.map(span=>span.line))});
      continue;
    }
    const title=directory.resolve(projectTitle(row)),chat=row.source_key.startsWith(CHAT);
    const marks=spans.map(span=>({span,
      declared:directory.resolve(span.author==='user'?projectCue(span.text):declaredProject(span.text)),
      hits:uniqueProjects(projectNameHits(span.text,names))}));
    const declared=uniqueProjects([title,...marks.map(mark=>mark.declared)]);
    const mentioned=uniqueProjects(marks.flatMap(mark=>mark.hits));
    const single=declared.length===1?declared[0].key:
      !declared.length&&chat&&mentioned.length===1?mentioned[0].key:null;
    const family=row.in_family&&row.family_projects===1?name.key:null;
    const nearby=row.figure?local.get(place(row)):null;
    const inherited=nearby?.size===1?[...nearby][0]:null;
    let context=title?.key??single??projectByKey(names,row.follow_key)?.key??row.follow_key??inherited??family;
    const attributed=[];
    for(const {span,declared:anchored,hits} of marks){
      if(anchored)context=anchored.key;
      const inline=uniqueProjects([anchored,...hits]);
      if(inline.length>1||context&&inline[0]&&inline[0].key!==context||(context??inline[0]?.key)!==name.key)continue;
      attributed.push(span);
    }
    if(attributed.length)bySource.set(row.id,{row,spans:attributed,lines:new Set(attributed.map(span=>span.line))});
  }
  return {bySource,ids:JSON.stringify([...bySource.keys()])};
}

function projectEvidence(source,span){
  const {row}=source;
  return {id:row.id,title:row.title,line:span.line,sourceVersion:row.source_version,recordedAt:row.created_at,
    ...(row.page?{page:row.page}:{}),excerpt:span.text.trim().slice(0,360),author:span.author,attachmentCoverage:span.attachmentCoverage};
}

function projectHighlights(scope,count=10){
  const entries=[];
  for(const source of scope.bySource.values()){
    for(const span of source.spans){
      const text=span.text.trim().replace(/^[-*]\s+/u,'');
      const item=scope.bySpan.get(span);
      if(!item&&(text.length<5||declaredProject(text)))continue;
      const structured=PROJECT_FIELD.exec(text);
      if(!item&&structured&&PROJECT_SINGLES.has(structured[1]))continue;
      const fact=item?.fact??propose(text)[0];
      const status=item?.group.values.size>1?'conflict':item&&item.group.correction===item?'corrected':undefined;
      const rank=status?4:structured||item&&PROJECT_SINGLES.has(fact.relation)?3:fact?2:/^#+\s|^[>|]|^\s*```/u.test(text)?0:1;
      if(rank)entries.push({rank,source,span,fact,structured,status});
    }
  }
  entries.sort((a,b)=>b.rank-a.rank||b.source.row.id-a.source.row.id||a.span.line-b.span.line);
  const seen=new Set();
  return entries.filter(({span})=>{const key=norm(span.text);if(seen.has(key))return false;seen.add(key);return true;}).slice(0,count);
}

function projectGraph(scope,name){
  const edges=[],seen=new Set();
  const sourceLabel=(source,span)=>span.author==='user'?'原话 #'+source.row.id:source.row.title;
  for(const source of scope.bySource.values()){
    const span=source.spans.find(item=>!declaredProject(item.text))??source.spans[0];
    const proof=projectEvidence(source,span);
    const target=sourceLabel(source,span);
    edges.push({subject:name.label,relation:span.author==='user'?'见于原话':'见于资料',object:target,proof});
    if(edges.length>=24)break;
  }
  for(const {source,span,fact,structured,status} of projectHighlights(scope,28)){
    if(!fact&&!structured)continue;
    const edge=fact??{subject:name.label,relation:structured[1],object:structured[2].slice(0,100)};
    const {subject,relation,object}=edge;
    const key=JSON.stringify([subject,relation,object,source.row.id,span.line]);
    if(seen.has(key))continue;
    seen.add(key);
    const proof=projectEvidence(source,span);
    if(fact&&projectKey(subject)!==name.key)edges.push({subject:sourceLabel(source,span),relation:'提及',object:subject,proof});
    edges.push({subject,relation,object,proof,status});
  }
  return edges;
}

async function personalProjectsApi(db,owner,key,history=false){
  const policy=await governance(db,owner);
  if(!policy.enabled)return {paused:true,projects:[]};
  const before=Number.MAX_SAFE_INTEGER,directory=await projectDirectory(db,owner,before);
  const names=await knownProjects(db,owner,before,directory);
  const name=key===null?null:projectByKey(names,projectKey(key));
  const pending=await db.prepare(`SELECT 1 AS pending FROM note_versions n WHERE n.owner=? AND ${personalVectorSourceSQL}
    AND NOT EXISTS(SELECT 1 FROM personal_project_sources s WHERE s.owner=n.owner AND s.source=n.id AND s.generation=?) LIMIT 1`)
    .bind(owner,PROJECT_GENERATION).first();
  const result={projects:names,indexing:!!pending};
  if(key!==null&&!name)result.missing=true;
  if(name){
    const scope=resolveProjectFacts(await personalProjectScope(db,owner,{name,names,directory},before),name);
    result.project={...name,sourceCount:scope.bySource.size,limited:scope.conflicts.length>10,
      conflicts:scope.conflicts.slice(0,10).map(({subject,relation,values})=>({subject,relation,total:values.size,
        proofs:[...values.values()].slice(0,5).map(({source,span})=>projectEvidence(source,span))})),
      points:projectHighlights(scope,40).filter(x=>x.status!=='conflict').slice(0,10)
        .map(({source,span,status})=>({...projectEvidence(source,span),status})),
      edges:projectGraph(scope,name)};
    if(history)result.project.timeline=await projectTimeline(db,owner,{name,names,directory},before);
  }
  const current=await governance(db,owner);
  return current.enabled&&current.revision===policy.revision?result:{paused:true,projects:[]};
}
