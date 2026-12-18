// Keep date-only evidence at day precision. Never promote a filesystem timestamp
// or a scheduled deadline to the date on which a change actually happened.
function versionDate(raw){
  const m=/^((?:19|20)\d\d)[年./-](\d{1,2})[月./-](\d{1,2})(?:日|号)?(?:[ T]+(\d{1,2})[:：](\d\d)(?::(\d\d))?)?$/u.exec(raw.trim().replace(/\s*([年月])\s*/gu,'$1').replace(/\s+(日|号)/gu,'$1'));
  if(!m)return null;
  const [,year,month,day,hour,minute,second]=m;
  const pad=value=>value.padStart(2,'0');
  const date=year+'-'+pad(month)+'-'+pad(day);
  const time=Date.parse(date+'T00:00:00Z');
  if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==date||
    +hour>23||+minute>59||+second>59)return null;
  return date+(hour?' '+pad(hour)+':'+minute+(second?':'+second:''):'');
}

function statedVersionDate(text){
  const line=text.trim().replace(/^[-*#]+\s*/u,'').replace(/\*\*/gu,'').replace(/[。.]$/u,'');
  const m=/^(?:本版|本次|版本)?(?:实际|最后|最近)?(变更|修改|更新|修订|生效)(?:时间|日期|于|日)\s*(?:[:：]|为|是)?\s*(.+)$/u.exec(line);
  if(!m)return null;
  const date=versionDate(m[2]);
  return date?{date,kind:m[1]==='生效'?'生效':'变更'}:null;
}

function versionClock(iso){
  const date=new Date(Date.parse(iso)+8*3600000);
  if(!Number.isFinite(date.getTime()))return '未知';
  return date.toISOString().slice(0,16).replace('T',' ');
}

async function revisionTimings(db,owner,heads,before=Number.MAX_SAFE_INTEGER){
  const wanted=JSON.stringify([...new Set(heads)]);
  const {results}=await db.prepare(`SELECT COALESCE(r.head,n.id) AS head,n.id,n.body,n.title,n.created_at,seg.page,
      f.modified_at,c.turn,c.changed_at
    FROM note_versions n ${projectFileJoin}
    LEFT JOIN original_file_times f ON f.owner=n.owner AND f.source=r.head
    LEFT JOIN original_file_checks chk ON chk.owner=n.owner AND chk.source=r.head
    LEFT JOIN personal_version_times c ON c.owner=n.owner
      AND c.turn=(SELECT MAX(t.turn) FROM personal_version_times t WHERE t.owner=n.owner
        AND t.source IN (COALESCE(r.head,n.id),chk.base) AND t.turn<?)
    WHERE n.owner=? AND n.id<? AND (n.id IN (SELECT value FROM json_each(?)) OR
      seg.revision IN (SELECT id FROM original_file_revisions WHERE owner=? AND head IN (SELECT value FROM json_each(?))))
    ORDER BY n.id`).bind(before,owner,before,wanted,owner,wanted).all();
  const map=new Map();
  for(const row of results){
    let info=map.get(row.head);
    if(!info){
      info={recordedAt:row.created_at,modifiedAt:row.modified_at,dates:[]};
      if(row.turn&&versionDate(row.changed_at))info.dates.push({date:row.changed_at,kind:'更正',id:row.turn,line:2});
      map.set(row.head,info);
    }
    if(projectUnsafe(row.title)||projectUnsafe(row.body))continue;
    let fenced=false;
    for(const [index,line] of lines(row.body).entries()){
      if(/^\s*(?:`{3,}|~{3,})/u.test(line)){fenced=!fenced;continue;}
      if(fenced||line.length>100)continue;
      const stated=statedVersionDate(line);
      if(stated&&(!row.turn||stated.kind==='生效')&&!info.dates.some(x=>x.kind===stated.kind&&x.date===stated.date)&&info.dates.length<8)
        info.dates.push({...stated,id:row.id,line:index+1,page:row.page});
    }
  }
  for(const info of map.values()){
    const actual=info.dates.filter(x=>x.kind!=='生效');
    info.conflict=actual.length>1;
    info.change=actual.length===1?actual[0]:null;
  }
  return map;
}

function versionTimeLabel(info){
  const events=info.change?(info.change.kind==='更正'?'实际变更（你更正）':'原文变更')+' '+info.change.date:
    info.conflict?'原文有多个变更日期，待核对':'实际变更时间未知';
  return [events,...info.dates.filter(x=>x.kind==='生效').map(x=>'生效 '+x.date),
    ...(info.modifiedAt?['文件最后修改 '+versionClock(info.modifiedAt)]:[]),'入库 '+versionClock(info.recordedAt)].join(' · ');
}

function statedEventDate(text){
  if(/(?:预计|预期|计划|可能|准备|拟于|将于|拟定|截止|目标|如果|假如|示例|[?？])/u.test(text))return null;
  const match=/(?:^|于|在|[，,：:\s])((?:19|20)\d{2}[年./-]\d{1,2}[月./-]\d{1,2}(?:日|号)?(?:[ T]\d{1,2}[:：]\d{2}(?::\d{2})?)?)(?=\s*(?:[，,:：]\s*)?(?:正式|已|完成|调整|更改|改为|变更|更新|切换|发布|上线|修改))/u.exec(text);
  return match?versionDate(match[1]):null;
}
