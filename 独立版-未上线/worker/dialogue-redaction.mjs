// Only deterministic evidence replies use these complete templates. Raw user
// text, imported conversations and free-form replies are not edited.
const CONFIRMED_FALLBACK_HEADER='我找到这些已确认的记忆：';
const EVIDENCE_FALLBACK_HEADER='我没有找到对应的已确认记忆。以下是可能相关的原文，不代表我已经得出结论：';
const MISSING_FALLBACK_QUOTE='（原资料已不可用，这条引用不再显示。）';
function fallbackCitationLines(reply){
  const parts=reply.split('\n'),header=parts.shift();
  if(parts.length<1||parts.length>3)return null;
  const rule=header===CONFIRMED_FALLBACK_HEADER?/^.{1,55}（(?:已决定|考虑中|计划|偏好)）：.+ \[来源 ([1-9][0-9]{0,13})\]$/u:null;
  const evidence=/^(?:资料|用户原话|历史助手回复（非用户决定）|你提出的通用要求（不代表已落地）|适用性仍未决定)：「.*」(?:（原附件未导入）)? \[来源 ([1-9][0-9]{0,13})\]$/u;
  const named=parts.length===1&&/^按你这轮提到的资料全名，找到了原文第 [1-9][0-9]* 行。以下是资料原话，不是已确认记忆：$/u.test(header);
  const archiveTitle=parts.length===1?archiveTitleReplyPattern.exec(header):null;
  const archiveAnswer=header===archiveAnswerHeader||header===archiveAnswerConflict;
  const archiveHybrid=header===hybridHeader;
  const personal=PERSONAL_HEADERS.has(header);
  const numbered=/^第 [1-9][0-9]{0,8} 行：「.*」(?:（原附件未导入）)? \[来源 ([1-9][0-9]{0,13})\]$/u;
  const matcher=archiveHybrid?/^(?:历史助手|用户原话)第 [1-9][0-9]{0,8} 行：「.*」(?:（原附件未导入）)? \[来源 ([1-9][0-9]{0,13})\]$/u:archiveAnswer||personal?numbered:archiveTitle?/^「.*」(?:（原附件未导入）)? \[来源 ([1-9][0-9]{0,13})\]$/u:header===EVIDENCE_FALLBACK_HEADER?evidence:named?/^「.*」 \[来源 ([1-9][0-9]{0,13})\]$/u:rule;
  if(!matcher)return null;
  const ids=parts.map(line=>line===MISSING_FALLBACK_QUOTE?0:Number(matcher.exec(line)?.[1]));
  return ids.every(Number.isSafeInteger)?{header,parts,ids,...(archiveTitle?{archiveTitle:true,line:Number(archiveTitle[2])}:{}),...(archiveAnswer||archiveHybrid||personal?{archiveAnswer,archiveHybrid,personal,lines:parts.map(x=>Number(/^(?:历史助手|用户原话)?第 ([1-9][0-9]*) 行/u.exec(x)?.[1]??0))}:{})}:null;
}
async function maskUnavailableDialogueCitations(db,owner,rows,snapshot){
  const byTurn=new Map(),requested=new Set();
  for(const row of rows){
    if(row.rev!==2||!row.original_body)continue;
    const split=decodeDialogue(row.body,row.rev,row.original_body),template=split&&fallbackCitationLines(split.reply);
    if(!template)continue;
    byTurn.set(row.id,template);
    for(const id of template.ids)if(id)requested.add(id);
  }
  const exists=snapshot?.exists??new Set(),current=snapshot?.current??new Set(),ids=snapshot?[]:[...requested];
  for(let i=0;i<ids.length;i+=80){
    const batch=ids.slice(i,i+80);
    const result=(await db.prepare(`SELECT v.id,(v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key)) AS current
      FROM note_versions v WHERE owner=? AND id IN (${batch.map(()=>'?').join(',')})
      AND (substr(source_key,1,1)<>'~' OR substr(source_key,1,10)=?)`).bind(owner,...batch,CHAT).all()).results;
    for(const row of result){exists.add(row.id);if(row.current)current.add(row.id);}
  }
  return rows.map(row=>{
    const template=byTurn.get(row.id);
    const has=id=>exists.has(id)&&(!(template?.archiveTitle||template?.archiveAnswer||template?.archiveHybrid)||current.has(id));
    if(!template||template.ids.every(id=>!id||has(id)))return row;
    const replacement=[template.header,...template.parts.map((part,i)=>template.ids[i]&&!has(template.ids[i])?MISSING_FALLBACK_QUOTE:part)].join('\n');
    return {...row,body:row.original_body+DIALOGUE_REPLY_HEADER+replacement};
  });
}
