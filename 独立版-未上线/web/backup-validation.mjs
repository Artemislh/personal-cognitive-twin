import {REP_INTEGRATIONS_KEY,REP_INTEGRATIONS_TITLE,parseRepIntegrations} from './rep-integrations-format.mjs';
import {EXTRACT_PREFIX,EXTRACT_TITLE,readExtraction} from './extract-format.mjs';
import {SCOPED_PREFIX,validateScopedTopology} from './scoped-knowledge-format.mjs';
import {SPACE_SETTINGS_KEY,SPACE_SETTINGS_TITLE,readPersonalSpace} from './personal-space-format.mjs';
import {MODEL_CATALOG_KEY,MODEL_CATALOG_TITLE,parseModelSelections} from './model-catalog-format.mjs';
import {MODEL_CONTROL_KEY,MODEL_CONTROL_TITLE,parseModelControl} from './model-control-format.mjs';
import {WIKI_PREFIX,wikiId,readWikiRecord} from './wiki-format.mjs';
import {METRIC_KEY,METRIC_TITLE,probeMetricShape} from './probe-metric-format.mjs';
import {TRANSFER_KEY,consistentCompletedTransfer} from './transfer-format.mjs';
// Pure backup structure and evidence checks, used locally in the browser and by recovery CLI.
import {archiveRecords,ARCHIVE_V2,exactQuoteSpan} from './archive-format.mjs';
import {TRIAL_KEY,consistentTrial,DIALOGUE_USER_HEADER,decodeDialogue} from './trial-format.mjs';
import {ARCHIVE_COPY_KEY,ARCHIVE_COPY_TITLE,readArchiveCopy} from './archive-copy-format.mjs';
import {memoryCandidates} from './memory-clause-format.mjs';
const fail=msg=>{throw new Error(msg);};
const integer=v=>Number.isSafeInteger(v)&&v>=1;
const rowLines=v=>v.split(/\r\n|\n|\r/u);
const value=(v,n)=>typeof v==='string'&&v.length>0&&v.length<=n;
export function validateBackup(input){
  if(![1,2].includes(input?.version)||!Array.isArray(input.records)||input.records.length>10000)fail('文件不是受支持的知识库备份。');
  if(input.version===2&&(typeof input.captured_at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(input.captured_at)||
    !Number.isFinite(Date.parse(input.captured_at))||typeof input.sha256!=='string'||!/^\p{ASCII_Hex_Digit}{64}$/u.test(input.sha256)))fail('快照时间或校验码无效。');
  validateScopedTopology(input.records.filter(r=>typeof r?.source_key==='string'&&r.source_key.startsWith(SCOPED_PREFIX)));
  const ids=new Map(), slots=new Set(), refs=[],learning=[],feedback=[],policyByKey=new Map(),scoped=[],reviews=[],trials=[],transfers=[],dialogs=new Map(),memories=[];
  for(const r of input.records){
    if(!r||!integer(r.id)||ids.has(r.id)||!integer(r.rev)||!value(r.source_key,100)||!value(r.title,120)||!value(r.body,20000)||!Number.isFinite(Date.parse(r.created_at))||!Array.isArray(r.facts)||r.facts.length>80)fail('导出中存在格式不正确或重复的档案。');
    const k=JSON.stringify([r.source_key,r.rev]);
    if(slots.has(k))fail('同一资料的版本重复。');
    const materialSettings=/^~material-config-(?:default|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.test(r.source_key);
    if(r.source_key.startsWith('~')&&!materialSettings&&!r.source_key.startsWith(SCOPED_PREFIX)&&![SPACE_SETTINGS_KEY,MODEL_CONTROL_KEY,MODEL_CATALOG_KEY,REP_INTEGRATIONS_KEY].includes(r.source_key)&&!/^~(?:memory-|dialogue-|review-|case-|reject-|feedback-link-|probe-metric-|study-card-|trial-|transfer-|archive-curation$|learn-|hide-learn-|wiki-|graph-extract-|governance-policy$)/u.test(r.source_key))fail('导出含未知保留记录。');
    if(materialSettings){
      let p;try{p=JSON.parse(r.body);}catch{fail('资料处理设置备份格式无效。');}
      if(!p||r.title!=='资料处理设置'||r.facts.length||Object.keys(p).length!==3||!['paragraphs','lines','markdown'].includes(p.parser)||
        !Number.isInteger(p.target)||p.target<160||p.target>1800||!Number.isInteger(p.overlap)||p.overlap<0||p.overlap>=p.target/2)
        fail('资料处理设置备份格式无效。');
    }
    ids.set(r.id,r);slots.add(k);
    if(r.source_key===SPACE_SETTINGS_KEY&&(r.title!==SPACE_SETTINGS_TITLE||r.facts.length||!readPersonalSpace(r.body)))fail('个人空间设置备份格式无效。');
    if(r.source_key===REP_INTEGRATIONS_KEY&&(r.title!==REP_INTEGRATIONS_TITLE||r.facts.length||!parseRepIntegrations(r.body)))fail('外接工具设置备份格式无效。');
    if(r.source_key===MODEL_CATALOG_KEY&&(r.title!==MODEL_CATALOG_TITLE||r.facts.length||!parseModelSelections(r.body)))fail('模型目录备份格式无效。');
    if(r.source_key===MODEL_CONTROL_KEY&&(r.title!==MODEL_CONTROL_TITLE||r.facts.length||!parseModelControl(r.body)))fail('模型使用设置备份格式无效。');
    if(r.source_key.startsWith(EXTRACT_PREFIX)&&(r.rev!==1||r.title!==EXTRACT_TITLE||r.facts.length||
      !new RegExp('^'+EXTRACT_PREFIX+'[a-f0-9]{40}$','u').test(r.source_key)||!readExtraction(r.body)))fail('图谱提取备份格式无效。');
    if(r.source_key.startsWith(WIKI_PREFIX)){
      const id=r.source_key.slice(WIKI_PREFIX.length), w=readWikiRecord(r.body);
      if(!wikiId(id)||!w||w.title!==r.title||r.facts.length||w.links.includes(id)||
        (r.rev===1&&w.state!=='draft')||(r.rev===2&&w.state==='draft')||(r.rev===3&&w.state!=='withdrawn')||r.rev>3)
        fail('Wiki 备份记录格式无效。');
    }
    if(r.source_key.startsWith(TRANSFER_KEY)){
      let practice;try{practice=JSON.parse(r.body);}catch{fail('证据迁移练习格式无效。');}
      transfers.push({r,practice});
    }
    if(r.source_key.startsWith(TRIAL_KEY)){
      let plan;try{plan=JSON.parse(r.body);}catch{fail('试行计划格式无效。');}
      trials.push({r,plan});
    }
    if(r.source_key.startsWith(ARCHIVE_COPY_KEY)&&(r.facts.length||r.rev!==1||r.title!==ARCHIVE_COPY_TITLE||!readArchiveCopy(r.body)))fail('聊天节选副本格式不一致。');
    if(r.source_key.startsWith('archive-')&&r.body.startsWith(ARCHIVE_V2+'\n')&&!archiveRecords(r.body))
      fail('聊天档案的说话人索引与原文不一致。');
    if(r.source_key.startsWith('~dialogue-')){
      if(!/^~dialogue-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(r.source_key)||
        ![1,2].includes(r.rev)||!r.body.startsWith(DIALOGUE_USER_HEADER)||r.facts.length)fail('站内对话格式无效。');
      const pair=dialogs.get(r.source_key)??[];pair[r.rev]=r;dialogs.set(r.source_key,pair);
    }
    if(r.source_key==='~governance-policy'){
      let policy;try{policy=JSON.parse(r.body);}catch{fail('分身权限记录无效。');}
      if(typeof policy?.enabled!=='boolean'||r.facts.length)fail('分身权限记录无效。');
      if(!policyByKey.has(r.source_key)||policyByKey.get(r.source_key).rev<r.rev)policyByKey.set(r.source_key,{rev:r.rev,enabled:policy.enabled});
    }
    if(r.source_key.startsWith('~reject-')||r.source_key.startsWith('~review-')){
      let d;try{d=JSON.parse(r.body);}catch{fail('反馈或复习记录无效。');}
      if(!d||!integer(d.source)||r.facts.length)fail('反馈或复习记录无效。');
      if(r.source_key.startsWith('~reject-')){
        if(!integer(d.turn)||typeof d.active!=='boolean'||!new RegExp('^~reject-[0-9a-f]{64}-'+d.source+'$','u').test(r.source_key))fail('引用反馈记录无效。');
        scoped.push({...d,key:r.source_key});
      }else{
        if(!integer(d.line??1)||(d.mode===undefined?typeof d.correct!=='boolean':
          !['peek','recall'].includes(d.mode)||(typeof d.correct!=='boolean'&&d.correct!==null)))fail('复习记录无效。');
        reviews.push({...d,line:d.line??1});
      }
    }
    if(r.source_key==='~archive-curation'){
      let j;try{j=JSON.parse(r.body);}catch{fail('归档整理进度无效。');}
      if(!j||typeof j.id!=='string'||!/^[-0-9a-f]{36}$/u.test(j.id)||!Array.isArray(j.ids)||j.ids.length<1||j.ids.length>40||
        j.ids.some(x=>!integer(x))||new Set(j.ids).size!==j.ids.length||![j.cursor,j.withCandidates,j.skipped].every(x=>Number.isSafeInteger(x)&&x>=0)||
        j.cursor>j.ids.length||j.withCandidates+j.skipped>j.cursor||r.rev!==1||r.facts.length)fail('归档整理进度无效。');
      // Sources removed since the checkpoint are skipped on resume, never reconstructed.
    }
    if(r.source_key.startsWith('~study-card-')){
      let d;try{d=JSON.parse(r.body);}catch{fail('回忆练习问题无效。');}
      if(!d||!integer(d.source)||!integer(d.line)||!value(d.question,120)||
        r.source_key!=='~study-card-'+d.source+'-'+d.line||r.facts.length)fail('回忆练习问题无效。');
      reviews.push({source:d.source,line:d.line});
    }
    if(r.source_key.startsWith('~memory-')){
      let memory;try{memory=JSON.parse(r.body);}catch{fail('存在无效记忆记录。');}
      if(!memory||!integer(memory.source)||!integer(memory.line)||!value(memory.topic,55)||!value(memory.value,240)||
         !['decided','considering','planned','preference'].includes(memory.state)||r.facts.length!==1||
         r.facts[0]?.source!==memory.source||r.facts[0]?.line_no!==memory.line||
         JSON.stringify(r.facts[0]?.span??null)!==JSON.stringify(memory.span??null)||
         r.facts[0]?.subject!=='我'||r.facts[0]?.relation!==memory.topic||r.facts[0]?.object!==memory.value)fail('记忆与图谱证据不一致。');
      memories.push(memory);
    }
    if(r.source_key.startsWith('~learn-')||r.source_key.startsWith('~hide-learn-')){
      let marker;try{marker=JSON.parse(r.body);}catch{fail('学习候选索引无效。');}
      if(!marker||!integer(marker.source)||r.facts.length)fail('学习候选索引无效。');
      if(r.source_key.startsWith('~learn-')){
        if(r.source_key!=='~learn-'+marker.source||r.rev!==1||!Array.isArray(marker.lines)||!marker.lines.length||
          marker.lines.length>24||marker.lines.some(x=>!integer(x)||x<2)||new Set(marker.lines).size!==marker.lines.length)fail('学习候选索引无效。');
        learning.push({source:marker.source,lines:marker.lines});
      }else{
        if(r.source_key!=='~hide-learn-'+marker.source+'-'+marker.line||!integer(marker.line)||marker.line<2||
          typeof marker.hidden!=='boolean')fail('学习候选处理记录无效。');
        learning.push({source:marker.source,lines:[marker.line]});
      }
    }
    if(r.source_key.startsWith(METRIC_KEY)){
      let m;try{m=JSON.parse(r.body);}catch{fail('纠错验证统计无效。');}
      if(!probeMetricShape(m)||r.source_key!==METRIC_KEY+m.activation||r.rev!==1||r.title!==METRIC_TITLE||r.facts.length)
        fail('纠错验证统计无效。');
    }
    if(r.source_key.startsWith('~feedback-link-')){
      let f;try{f=JSON.parse(r.body);}catch{fail('引用纠错规则无效。');}
      if(!f||!value(f.phrase,100)||/[\r\n]/u.test(f.phrase)||!integer(f.source)||!integer(f.turn)||!integer(f.basis)||
        typeof f.active!=='boolean'||(f.frames!==undefined&&f.frames!==true)||r.facts.length||!new RegExp('^~reject-[0-9a-f]{64}-'+f.source+'$','u').test(f.root))
        fail('引用纠错规则无效。');
      if(!new RegExp('^~feedback-link-[0-9a-f]{64}-'+f.source+'$','u').test(r.source_key))fail('引用纠错规则与问法不匹配。');
      feedback.push({...f,key:r.source_key});
    }
    for(const x of r.facts){
      if(!x||!integer(x.line_no)||!value(x.subject,100)||!value(x.relation,100)||!value(x.object,r.source_key.startsWith('~memory-')?240:100))fail('导出含无效图谱证据。');
      if(x.source!==undefined&&!r.source_key.startsWith('~memory-'))fail('存在不受支持的跨资料引用。');
      refs.push([x.source??r.id,x.line_no,x.span]);
    }
  }
  const dialogueAt=id=>{
    const row=ids.get(id);
    return row?.source_key.startsWith('~dialogue-')?{...row,original_body:dialogs.get(row.source_key)?.[1]?.body}:row;
  };
  for(const [,first,second] of dialogs.values()){
    if(!first||second&&!decodeDialogue(second.body,second.rev,first.body))fail('站内对话的原话和回复版本不一致。');
  }
  const trialBaselines=new Map(trials.filter(x=>x.r.rev===1).map(x=>[x.r.source_key,x.plan]));
  for(const {r,plan} of trials){
    if(!consistentTrial(plan,r,dialogueAt(plan?.priorSource),dialogueAt(plan?.source),dialogueAt(plan?.turn)))
      fail('试行计划与两条用户原话不一致。');
    if(r.rev===2){
      const base=trialBaselines.get(r.source_key);
      if(!base||JSON.stringify({...plan,state:'active',revokedAt:null})!==JSON.stringify(base))
        fail('试行计划的撤销记录与原确认内容不一致。');
    }
  }
  for(const [id,line,span] of refs){
    const src=ids.get(id);
    if(!src||src.source_key.startsWith(ARCHIVE_COPY_KEY)||line>rowLines(src.body).length||(src.source_key.startsWith('~')&&!src.source_key.startsWith('~dialogue-')))fail('导出含断开的图谱证据。');
    const dialogue=src.source_key.startsWith('~dialogue-');
    const words=dialogue?decodeDialogue(src.body,src.rev,dialogs.get(src.source_key)?.[1]?.body)?.user:null;
    const dialogueLine=typeof words==='string'?rowLines(words)[line-2]:null;
    if(dialogue&&typeof dialogueLine!=='string')fail('导出含断开的站内原话证据。');
    if(span!==undefined){
      let text=dialogue?dialogueLine:rowLines(src.body)[line-1];
      if(src.source_key.startsWith('archive-')){
        const original=archiveRecords(src.body)?.find(m=>m.author==='user'&&m.branch==='selected'&&!m.split&&line>=m.line&&line<m.line+rowLines(m.text).length);
        text=original?rowLines(original.text)[line-original.line]:null;
      }
      if(exactQuoteSpan(text,span)===null)fail('导出的原文片段范围无效。');
    }
  }
  let unattributedMemoryVersions=0;
  const candidateCache=new Map();
  for(const memory of memories){
    const src=ids.get(memory.source),dialogue=src.source_key.startsWith('~dialogue-'),archive=src.source_key.startsWith('archive-');
    if(src.source_key.startsWith('document-'))fail('已确认记忆指向资料，而不是用户可核对的原话。');
    if(archive&&!src.body.startsWith(ARCHIVE_V2+'\n')){unattributedMemoryVersions++;continue;}
    const line=memory.line-(dialogue?1:0);
    function candidates(split){
      const key=src.id+':'+split;
      if(!candidateCache.has(key)){
        const body=dialogue?decodeDialogue(src.body,src.rev,dialogs.get(src.source_key)?.[1]?.body)?.user:src.body;
        // Do not invalidate existing owner-approved snapshots because later versions tightened new candidate admission.
        candidateCache.set(key,typeof body==='string'?memoryCandidates(body,archive,new Set(),split,true):[]);
      }
      return candidateCache.get(key);
    }
    const exact=x=>x.line===line&&x.value===memory.value&&x.state===memory.state&&
      x.span?.start===memory.span?.start&&x.span?.end===memory.span?.end;
    // Earlier snapshots could confirm the whole line before split-clause
    // review existed. Keep it only when the original whole clause matches.
    if(!candidates(true).some(exact)&&(memory.span!==undefined||!candidates(false).some(exact)))
      fail('已确认记忆的内容或状态与引用的用户原话不一致。');
  }
  for(const item of learning){
    const source=ids.get(item.source);
    if(source?.source_key.startsWith('archive-')){
      const segments=archiveRecords(source.body)?.filter(m=>m.author==='user'&&m.branch==='selected'&&!m.split)??[];
      if(item.lines.some(n=>!segments.some(m=>n>=m.line&&n<m.line+rowLines(m.text).length)))fail('归档学习候选行号无效。');
      continue;
    }
    if(!source?.source_key.startsWith('~dialogue-')||source.rev!==2)fail('学习候选原话已缺失。');
    const user=decodeDialogue(source.body,source.rev,dialogs.get(source.source_key)?.[1]?.body)?.user;
    if(typeof user!=='string'||item.lines.some(x=>x>rowLines(user).length+1))fail('学习候选行号无效。');
  }
  for(const f of feedback){
    const evidence=ids.get(f.source),turn=ids.get(f.turn),basis=ids.get(f.basis);
    if(!evidence||!turn?.source_key.startsWith('~dialogue-')||turn.rev!==2||(basis&&basis.source_key!==f.root))
      fail('引用纠错规则引用了无效来源。');
  }
  for(const d of scoped){
    const turn=dialogueAt(d.turn);
    if(!isOriginal(ids.get(d.source))||!turn?.source_key.startsWith('~dialogue-')||turn.rev!==2||
      !decodeDialogue(turn.body,turn.rev,turn.original_body)?.reply.includes('[来源 '+d.source+']'))fail('引用反馈引用了无效来源。');
  }
  for(const {r,practice} of transfers){
    if(!consistentCompletedTransfer(practice,r,ids.get(practice?.priorSource),ids.get(practice?.source)))fail('证据迁移练习的原文或自评不一致。');
  }
  for(const d of reviews){
    const src=ids.get(d.source);
    if(!isOriginal(src)||d.line>rowLines(src.body).length)fail('复习记录引用了无效证据。');
  }
  const latest=new Map();
  for(const r of input.records)if(!latest.has(r.source_key)||latest.get(r.source_key).rev<r.rev)latest.set(r.source_key,r);
  const links=[...latest.values()].filter(r=>r.source_key.startsWith('~feedback-link-')).map(r=>JSON.parse(r.body));
  const activeLinks=links.filter(r=>r.active&&latest.get(r.root)?.id===r.basis&&JSON.parse(latest.get(r.root).body).active).length;
  return {records:input.records,capturedAt:input.version===2?input.captured_at:null,
    list:links.length,activeLinks,feedback,
    stats:{rows:input.records.length,sources:[...latest.values()].filter(isOriginal).length,
      dialogue:dialogs.size,memory:[...latest.values()].filter(r=>r.source_key.startsWith('~memory-')).length,
      evidence:refs.length,unattributedMemoryVersions,feedbackLinks:links.length,activeLinks,
      paused:policyByKey.get('~governance-policy')?.enabled===false}};
}
function isOriginal(r){
  return !!r&&!r.source_key.startsWith(ARCHIVE_COPY_KEY)&&(!r.source_key.startsWith('~')||r.source_key.startsWith('~dialogue-'));
}
export const backupPayload=(capturedAt,records)=>JSON.stringify([2,capturedAt,records]);
export const feedbackMaterial=phrase=>phrase.trim().normalize('NFKC').toLowerCase().replace(/[。？！?!]+$/u,'');
export function verifyBackupDigest(input,digest){
  if(input.version===2&&input.sha256!==digest)fail('快照校验码不匹配，文件可能不完整或已经被修改。');
}
export async function inspectBackup(input,cryptoAPI=crypto){
  const overview=validateBackup(input);
  async function sha(s){return Array.from(new Uint8Array(await cryptoAPI.subtle.digest('SHA-256',new TextEncoder().encode(s))),
    n=>n.toString(16).padStart(2,'0')).join('');}
  if(input.version===2)verifyBackupDigest(input,await sha(backupPayload(input.captured_at,overview.records)));
  for(const r of overview.feedback)if(r.key!=='~feedback-link-'+await sha(feedbackMaterial(r.phrase))+'-'+r.source)
    fail('引用纠错规则与问法不匹配。');
  const highest=new Map();
  for(const r of overview.records)if(!highest.has(r.source_key)||highest.get(r.source_key)<r.rev)highest.set(r.source_key,r.rev);
  const counts={original:{current:0,history:0},memory:{current:0,history:0},practice:{current:0,history:0},transfer:{current:0,history:0},trial:{current:0,history:0},
    candidate:{current:0,history:0},other:{current:0,history:0}};
  for(const r of overview.records){
    const k=r.source_key;
    const group=isOriginal(r)?'original':k.startsWith('~memory-')?'memory':
      /^~(?:review-|study-card-)/u.test(k)?'practice':k.startsWith(TRANSFER_KEY)?'transfer':k.startsWith(TRIAL_KEY)?'trial':
      /^~(?:learn-|hide-learn-|archive-curation$)/u.test(k)?'candidate':'other';
    counts[group][r.rev===highest.get(k)?'current':'history']++;
  }
  return {capturedAt:overview.capturedAt,checksum:input.version===2?'verified':'legacy',stats:overview.stats,
    restore:{localTarget:'new-sqlite-file',hosted:false,blocked:overview.stats.unattributedMemoryVersions>0,counts}};

}
