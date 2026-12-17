// Single-value operational settings only; multiple dependencies/destinations are not conflicts.
const SCOPED_SINGLE_VALUE=new Set(['刷新间隔','缓存有效期','最大重试次数']);
function scopedSettingConflicts(items,visible=items){
  const slots=new Map(visible.map((x,i)=>[x,i]));
  const groups=new Map();
  for(const x of items){
    const f=x.edge?{subject:x.edge[0],relation:x.edge[1],object:x.edge[2]}:extractionFact({text:x.quote??''});
    const key=f&&norm(f.relation);
    if(!SCOPED_SINGLE_VALUE.has(key))continue;
    const group=JSON.stringify([norm(f.subject),key]);
    if(!groups.has(group))groups.set(group,{subject:f.subject,relation:f.relation,values:new Map(),positions:[]});
    const g=groups.get(group);
    if(slots.has(x))g.positions.push(slots.get(x));g.values.set(norm(f.object),f.object);
  }
  return [...groups.values()].filter(g=>g.values.size>1)
    .map(g=>({subject:g.subject,relation:g.relation,values:[...g.values.values()],positions:g.positions}));
}
const scopedCurationId=hex=>hex.slice(0,8)+'-'+hex.slice(8,12)+'-8'+hex.slice(13,16)+'-8'+hex.slice(17,20)+'-'+hex.slice(20,32);
// Scoped curation works only on saved messages in the selected private library.
async function scopedExtraction(db,owner,space,base,p){
  if(!space.recall)fail('此空间原文检索已关闭。',403);
  const policy=await governance(db,owner);
  if(!policy.enabled)fail('管事人已暂停整理。',403);
  const guard=async()=>{
    const now=await scopedRow(db,owner,'space',space.id),rules=await governance(db,owner);
    if(!now.recall||now.revision!==space.revision||!rules.enabled||rules.revision!==policy.revision)
      fail('空间设置或管事人权限已变化，请刷新。',409);
  };
  async function source(id){
    if(!scopedId(id))scopedOwnerError();
    const key=scopedKey('msg',id);
    const row=await db.prepare('SELECT body,rev,content_hash FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1').bind(owner,key).first();
    const rec=row&&scopedRecord(key,row.body)?.value;
    if(!rec||rec.spaceId!==space.id||rec.baseId!==base.id)scopedOwnerError();
    return {rec,hash:await hash(rec.text),ref:{key,revision:row.rev,hash:row.content_hash}};
  }
  if(p.action==='curation-list'){
    const saved=await scopedList(db,owner,'curation',space.id,base.id,null,30), results=[];
    let unavailableCount=0;
    for(const entry of saved){
      const texts=new Map(),items=[];
      for(const x of entry.items){
        if(!texts.has(x.source)){
          let proof;try{proof=await source(x.source);}catch(e){if(e.status!==404)throw e;}
          texts.set(x.source,proof??null);
        }
        const s=texts.get(x.source), quote=s&&s.hash===x.hash?lines(s.rec.text)[x.line-1]:null;
        if(quote!==null&&quote!==undefined&&!wikiSensitive(quote))items.push({...x,quote});
      }
      const missingEvidence=entry.items.length-items.length;
      unavailableCount+=missingEvidence;
      if(items.length)results.push({id:entry.id,kind:entry.kind,title:entry.title,items,missingEvidence,
        conflicts:scopedSettingConflicts(items)});
    }
    await guard();return {results,unavailableCount};
  }
  if(!['curation-preview','curation-save'].includes(p.action))fail('未知的库内整理操作。',404);
  if(!['wiki','graph'].includes(p.kind)||!Array.isArray(p.ids)||!p.ids.length||p.ids.length>8||!p.ids.every(scopedId)||new Set(p.ids).size!==p.ids.length)
    fail('请明确选择当前库内 1–8 条不同原文。');
  const focus=extractionText(p.focus??'',100),given=p.title??'',title=given.trim?.()|| (p.kind==='wiki'?'库内 Wiki 草稿':'库内已确认关系');
  if(!wikiLabel(title))fail('请提供不含凭据的整理标题。');
  const max=Object.hasOwn({compact:1,balanced:1,detailed:1},p.size)?{compact:2,balanced:4,detailed:6}[p.size]:4;
  const found=[],examined=[],references=[];
  const inputIds=[...p.ids].sort();
  for(const id of inputIds){
    let s;
    try{s=await source(id);}catch(e){
      if(p.action==='curation-save'&&e.status===404)fail('原文已变化，请重新选择并预览。',409);
      throw e;
    }
    references.push(s.ref);
    let fence=false;
    for(const [i,quote] of lines(s.rec.text).entries()){
      if(/^(?:```|~~~)/u.test(quote.trim())){fence=!fence;continue;}
      if(fence||!quote.trim()||quote.length>800||wikiSensitive(quote)||(focus&&!norm(quote).includes(norm(focus))))continue;
      const fact=p.kind==='graph'?extractionFact({text:quote}):null;
      if(p.kind==='graph'&&(!fact||![fact.subject,fact.relation,fact.object].every(wikiLabel)))continue;
      const item={source:id,hash:s.hash,line:i+1,...(fact?{edge:[fact.subject,fact.relation,fact.object]}:{}),quote};
      examined.push(item);if(found.length<(p.kind==='wiki'?max:24))found.push(item);
    }
  }
  const items=found.map(({quote,...ref})=>ref),digest=await hash(JSON.stringify([space.id,space.revision,base.id,policy.revision,p.kind,title,inputIds,focus,items,references]));
  const conflicts=scopedSettingConflicts(examined,found);
  await guard();
  if(p.action==='curation-preview')return {kind:p.kind,title,items:found,digest,conflicts,deterministic:true};
  if(p.confirm!==true||p.digest!==digest||!items.length)fail('请使用当前空间的最新预览并明确确认保存。',409);
  if(!Array.isArray(p.selected)||!p.selected.length||p.selected.length>items.length||new Set(p.selected).size!==p.selected.length||
    !p.selected.every(x=>Number.isSafeInteger(x)&&x>=0&&x<items.length))fail('请选择要保留的结果。');
  if(p.kind==='graph'&&conflicts.some(c=>c.positions.some(i=>p.selected.includes(i))))
    fail('这些原文对同一设置给出了不同值，暂不能确认为关系。请先核对证据。',409);
  const selected=items.filter((_,i)=>p.selected.includes(i));
  const id=scopedCurationId(await hash(JSON.stringify(['scoped-curation-v2',owner,space.id,base.id,p.kind,title,selected]))),record={id,spaceId:space.id,baseId:base.id,kind:p.kind,title,items:selected},body=JSON.stringify(record);
  if(!scopedRecord(scopedKey('curation',id),body))fail('库内整理结果无效。');
  // Pin policies and the exact HEAD of every input used to prepare this preview.
  const stored=await hash(JSON.stringify([SCOPED_RECORD_TITLE,body,[]]));
  const row=await db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,'[]',?,?,1 WHERE (SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?)=?
    AND COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key='~governance-policy'),0)=?
    AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM note_versions n WHERE n.owner=? AND n.source_key=json_extract(j.value,'$.key')
      AND n.content_hash=json_extract(j.value,'$.hash') AND n.rev=json_extract(j.value,'$.revision')
      AND n.rev=(SELECT MAX(h.rev) FROM note_versions h WHERE h.owner=n.owner AND h.source_key=n.source_key)
      AND json_extract(n.body,'$.spaceId')=? AND json_extract(n.body,'$.baseId')=?))
    ON CONFLICT(owner,source_key,rev) DO UPDATE SET source_key=excluded.source_key
      WHERE note_versions.content_hash=excluded.content_hash
    RETURNING id`).bind(owner,scopedKey('curation',id),SCOPED_RECORD_TITLE,body,stored,new Date().toISOString(),
      owner,scopedKey('space',space.id),space.revision,owner,policy.revision,JSON.stringify(references),owner,space.id,base.id).first();
  if(!row)fail('空间权限或资料已变化，请重新预览。',409);
  return {id,saved:selected.length,kind:p.kind};
}
