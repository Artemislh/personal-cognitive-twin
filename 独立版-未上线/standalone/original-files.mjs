import {createHash,randomUUID} from 'node:crypto';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const locationSQL=`FROM original_file_segments s
  JOIN original_file_revisions r ON r.owner=s.owner AND r.id=s.revision
  JOIN original_file_blobs b ON b.owner=r.owner AND b.digest=r.digest
  WHERE s.owner=? AND s.source=?`;
const officeFile=/\.(docx?|xlsx?|pptx?)$/iu;
const scanFile=/\.(pdf|docx|png|jpe?g)$/iu;
const scanGeneration='1-'+(process.env.TWIN_OCR_LANG||(process.platform==='darwin'?'vision':'chi_sim+eng'));
const generationFor=name=>(officeFile.test(name)?'office-images-4-':'')+scanGeneration;
const currentSQL=`NOT EXISTS(SELECT 1 FROM original_file_revisions next
  WHERE next.owner=r.owner AND next.name_key=r.name_key AND next.rev>r.rev)`;

function conflict(){
  throw Object.assign(Error('当前版本已更新。请重新查看版本记录后再操作。'),{status:409});
}

export function createOriginalFileStore(db,identifyProjects=()=>[]){
  const location=db.prepare(`SELECT r.id,r.name,r.name_key,r.rev,r.head,r.digest,r.created_at,
    length(b.bytes) AS size,s.page,${currentSQL} AS current ${locationSQL}`);
  const latest=db.prepare(`SELECT id,name,rev,digest,head FROM original_file_revisions
    WHERE owner=? AND name_key=? ORDER BY rev DESC LIMIT 1`);
  const priorBytes=db.prepare(`SELECT id,name,name_key,rev,digest,head FROM original_file_revisions
    WHERE owner=? AND name_key=? AND digest=? ORDER BY rev DESC LIMIT 1`);
  const byRequest=db.prepare(`SELECT r.id,r.name,r.name_key,r.rev,r.digest,r.head FROM original_file_receipts receipt
    JOIN original_file_revisions r ON r.owner=receipt.owner AND r.id=receipt.revision
    WHERE receipt.owner=? AND receipt.request_id=?`);
  const putReceipt=db.prepare('INSERT INTO original_file_receipts(owner,request_id,revision) VALUES (?,?,?)');
  const putModified=db.prepare('INSERT INTO original_file_times(owner,source,modified_at) VALUES (?,?,?)');
  const originalTime=db.prepare('SELECT modified_at FROM original_file_times WHERE owner=? AND source=?');
  const contents=db.prepare('SELECT bytes FROM original_file_blobs WHERE owner=? AND digest=?');
  const partsForRevision=db.prepare(`SELECT n.id AS source,n.title,n.body,s.page,c.sheet,c.cells,f.visual FROM original_file_segments s
    JOIN note_versions n ON n.id=s.source AND n.owner=s.owner
    LEFT JOIN original_file_cells c ON c.owner=s.owner AND c.source=s.source
    LEFT JOIN original_file_figures f ON f.owner=s.owner AND f.source=s.source
    WHERE s.owner=? AND s.revision=? ORDER BY s.position`);
  const putFigure=db.prepare('INSERT INTO original_file_figures(owner,source,visual,backfilled) VALUES (?,?,?,?)');
  const figureInfo=db.prepare('SELECT visual FROM original_file_figures WHERE owner=? AND source=?');
  function figure(owner,source){
    const row=figureInfo.get(owner,source);
    return row?JSON.parse(row.visual):null;
  }
  const putCells=db.prepare('INSERT INTO original_file_cells(owner,source,sheet,cells) VALUES (?,?,?,?)');
  const updateCells=db.prepare('UPDATE original_file_cells SET cells=? WHERE owner=? AND source=?');
  const cellInfo=db.prepare('SELECT sheet,cells FROM original_file_cells WHERE owner=? AND source=?');
  const successor=db.prepare(`SELECT s.source FROM original_file_segments s
    JOIN original_file_revisions r ON r.id=s.revision AND r.owner=s.owner
    JOIN note_versions n ON n.id=r.head AND n.owner=r.owner
    WHERE s.owner=? AND s.revision=? AND s.position=2 AND trim(n.body)=''`);
  function coordinates(owner,source){
    const visual=figure(owner,source);
    const c=cellInfo.get(owner,source);
    if(visual)return c?{visual,innerSheet:c.sheet,cells:JSON.parse(c.cells)}:{visual};
    return c?{sheet:c.sheet,cells:JSON.parse(c.cells)}:{};
  }
  const sourceIds=db.prepare('SELECT source FROM original_file_segments WHERE owner=? AND revision=? ORDER BY position');
  const putBlob=db.prepare('INSERT OR IGNORE INTO original_file_blobs(owner,digest,bytes) VALUES (?,?,?)');
  const putNote=db.prepare(`INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev)
    VALUES (?,?,?,?,'[]',?,?,1) RETURNING id`);
  const putRevision=db.prepare(`INSERT INTO original_file_revisions(id,owner,name,name_key,rev,digest,head,created_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  const putSegment=db.prepare('INSERT INTO original_file_segments(source,owner,revision,position,page) VALUES (?,?,?,?,?)');
  const history=db.prepare(`SELECT r.head AS source,r.rev AS version,r.created_at AS createdAt,length(b.bytes) AS size,
    EXISTS(SELECT 1 FROM original_file_checks c WHERE c.owner=r.owner AND c.source=r.head AND c.base<>c.source) AS enriched,
    ${currentSQL} AS current,r.digest
    FROM original_file_revisions r JOIN original_file_blobs b ON b.owner=r.owner AND b.digest=r.digest
    WHERE r.owner=? AND r.name_key=? AND r.rev<? ORDER BY r.rev DESC LIMIT 31`);
  const currentGroups=db.prepare(`SELECT r.id,r.name,r.name_key,r.rev,r.digest,r.head FROM original_file_revisions r
    WHERE r.owner=? AND (r.name_key=? OR (r.name_key>=? AND r.name_key<?)) AND ${currentSQL}`);
  const anySibling=db.prepare(`SELECT 1 FROM original_file_revisions
    WHERE owner=? AND name_key>=? AND name_key<? LIMIT 1`);
  const matchingSibling=db.prepare(`SELECT r.id,r.name,r.name_key,r.rev,r.head,r.digest FROM original_file_revisions r
    WHERE r.owner=? AND r.name_key>=? AND r.name_key<? AND r.digest=? AND ${currentSQL}
    ORDER BY r.head DESC LIMIT 1`);

  const checked=db.prepare('SELECT * FROM original_file_checks WHERE owner=? AND source=?');
  const record=db.prepare('INSERT OR REPLACE INTO original_file_checks(owner,source,base,generation,state,attempts,retry_at,checked_at) VALUES (?,?,?,?,?,?,?,?)');
  const eligible="(lower(r.name) LIKE '%.pdf' OR lower(r.name) LIKE '%.docx' OR lower(r.name) LIKE '%.png' OR lower(r.name) LIKE '%.jpg' OR lower(r.name) LIKE '%.jpeg')";
  const officeSQL="(lower(r.name) LIKE '%.docx' OR lower(r.name) LIKE '%.xlsx' OR lower(r.name) LIKE '%.xls' OR lower(r.name) LIKE '%.pptx' OR lower(r.name) LIKE '%.ppt' OR lower(r.name) LIKE '%.doc')";
  const queue=` FROM original_file_revisions r
    LEFT JOIN original_file_checks c ON c.source=r.head AND c.owner=r.owner AND c.generation=(CASE WHEN ${officeSQL} THEN 'office-images-4-' ELSE '' END)||?
    WHERE r.owner=? AND ((${eligible} AND ${currentSQL}) OR ${officeSQL})
      AND NOT (lower(r.name) LIKE '%.docx' AND EXISTS (
        SELECT 1 FROM original_file_checks upgraded WHERE upgraded.owner=r.owner
          AND upgraded.base=r.head AND upgraded.source<>upgraded.base))`;
  const nextCheck=db.prepare(`SELECT r.head,r.name,r.id,r.digest,c.checked_at,c.attempts ${queue}
    AND (c.source IS NULL OR (c.state='retry' AND c.retry_at<=?))
    ORDER BY c.source IS NOT NULL,r.head LIMIT 1`);
  const totals=db.prepare(`SELECT count(*) AS total,count(c.source) AS checked,
      count(CASE WHEN c.base!=c.source OR (${officeSQL} AND c.state='complete' AND
        (EXISTS(SELECT 1 FROM note_versions h WHERE h.id=r.head AND trim(h.body)='') OR
          EXISTS(SELECT 1 FROM original_file_segments s JOIN original_file_figures f ON f.source=s.source
            WHERE s.owner=r.owner AND s.revision=r.id AND f.backfilled=1) OR
          EXISTS(SELECT 1 FROM original_file_segments s JOIN original_file_cells g ON g.source=s.source
            WHERE s.owner=r.owner AND s.revision=r.id AND json_extract(g.cells,'$[0].upgraded')=1))) THEN 1 END) AS updated,
      count(CASE WHEN c.state='retry' THEN 1 END) AS retry,
      count(CASE WHEN c.state='review' THEN 1 END) AS review,
      count(CASE WHEN c.state IN ('sensitive','limited') THEN 1 END) AS withheld ${queue}`);
  const attention=db.prepare(`SELECT r.head AS source,c.state ${queue}
    AND c.state IN ('review','limited','sensitive') ORDER BY r.head DESC LIMIT 20`);
  const policy=db.prepare("SELECT rev,body FROM note_versions WHERE owner=? AND source_key='~governance-policy' ORDER BY rev DESC LIMIT 1");
  function permission(owner){
    const row=policy.get(owner);
    return !row?0:JSON.parse(row.body).enabled===true?row.rev:null;
  }
  const projectSignature=projects=>JSON.stringify(projects.map(project=>project.key).sort());
  const projectLabels=projects=>projects.map(project=>project.label);
  function projectInfo(projects,sources){
    return {projects:projectLabels(projects),projectSources:[...new Set(projects.map(project=>sources[project.position]))].filter(Boolean)};
  }

  function receipt(owner,row,unchanged){
    const sources=sourceIds.all(owner,row.id).map(s=>s.source);
    const projects=identifyProjects(row.name,partsForRevision.all(owner,row.id));
    return {id:row.head,version:row.rev,sources,parts:sources.length,unchanged,...projectInfo(projects,sources)};
  }
  function connect(owner,id,source,position,part,backfilled=false){
    putSegment.run(source,owner,id,position,part.page);
    if(part.visual)putFigure.run(owner,source,typeof part.visual==='string'?part.visual:JSON.stringify(part.visual),Number(backfilled));
    if(part.sheet)putCells.run(owner,source,part.sheet,typeof part.cells==='string'?part.cells:JSON.stringify(part.cells));
  }
  // The blank head can already be cited by a chat, attachment or a version
  // correction. Append evidence under that same revision, leaving its head intact.
  function fillOffice(owner,row,parts){
    if(!officeFile.test(row.name)||!parts.some(p=>p.body.trim())||
       /\.docx$/iu.test(row.name)&&!parts.some(p=>p.visual))return null;
    const prior=partsForRevision.all(owner,row.id);
    // Upgrades and retries can encounter an existing text layer and some
    // already indexed figures. Keep every old source and fill only empty slots.
    const slot=(v,page)=>JSON.stringify([page,v.sheet,v.kind,v.index,v.detail]);
    // Match each row by object, worksheet and address. Historical text and
    // line numbers remain immutable, including old chunks of different sizes.
    const gridId=p=>p.visual?slot(p.visual,p.page):'sheet:'+p.sheet;
    const grids=new Map();
    for(const p of parts.filter(p=>p.cells)){
      const id=gridId(p);
      if(!grids.has(id))grids.set(id,new Map());
      for(const c of p.cells)grids.get(id).set(c.ref,c);
    }
    let upgraded=false;
    for(const old of prior){
      const visual=old.visual?JSON.parse(old.visual):null;
      const grid=grids.get(gridId({...old,visual}));
      if(!grid)continue;
      const saved=old.cells?JSON.parse(old.cells):null;
      const refs=saved?.map(c=>c.ref)??visual?.refs;
      if(!refs?.length)continue;
      const mapped=refs.map(ref=>grid.get(ref));
      for(const ref of refs)grid.delete(ref);
      if(mapped.some(c=>!c))continue;
      if(saved&&!mapped.some((c,i)=>(c.formula||c.spillFrom)&&saved[i].calc?.engine!==4||
        c.external&&!saved[i].external||c.mask&&!saved[i].mask))continue;
      if(saved?.some((c,i)=>c.value!==mapped[i].value||c.formula&&c.formula!==mapped[i].formula))continue;
      const sheet=old.sheet??parts.find(p=>p.cells&&gridId(p)===gridId({...old,visual}))?.sheet;
      if(!sheet)continue;
      const payload=JSON.stringify(mapped.map((c,i)=>i?c:{...c,upgraded:true}));
      if(saved)updateCells.run(payload,owner,old.source);
      else putCells.run(owner,old.source,sheet,payload);
      upgraded=true;
    }
    // Newer decoders may find more labels in a chart that already has a
    // source. Add the missing lines only, without renumbering old evidence.
    const slots=new Map();
    const reviewedWord=new Set(prior.map(p=>Number(/^\[本机 OCR · Word 图 (\d+)/u.exec(p.title)?.[1])).filter(Boolean));
    const key=(line,ref)=>JSON.stringify([ref,line.normalize('NFKC').replace(/\s+/gu,'').replace(/[。.]$/u,'')]);
    for(const p of prior){
      if(!p.visual)continue;
      const visual=JSON.parse(p.visual),id=slot(visual,p.page);
      if(!slots.has(id))slots.set(id,new Set());
      for(const [i,line] of p.body.split('\n').entries())slots.get(id).add(key(line,visual.refs?.[i]));
    }
    const hasText=prior.some(p=>!p.visual&&p.body.trim());
    parts=parts.flatMap(p=>{
      if(p.cells){
        const grid=grids.get(gridId(p)),lines=p.body.split('\n');
        const indices=p.cells.flatMap((c,i)=>grid.has(c.ref)?[i]:[]);
        if(!indices.length)return [];
        const cells=indices.map(i=>p.cells[i]);
        return [{...p,cells,body:indices.map(i=>lines[i]).join('\n'),
          ...(p.visual?{visual:{...p.visual,refs:cells.map(c=>c.ref)}}:{})}];
      }
      if(!p.visual)return !hasText&&p.body.trim()?[p]:[];
      if(p.visual.kind==='image'&&reviewedWord.has(p.visual.wordIndex))return [];
      const seen=slots.get(slot(p.visual,p.page));
      if(!seen)return [p];
      const refs=[];
      const body=p.body.split('\n').filter((line,i)=>{
        const ref=p.visual.refs?.[i];
        if(seen.has(key(line,ref)))return false;
        if(ref)refs.push(ref);
        return true;
      }).join('\n');
      return body.trim()?[{...p,body,visual:{...p.visual,...(refs.length?{refs}:{})}}]:[];
    });
    if(!parts.length&&!upgraded)return null;
    if(prior.length+parts.length>181||[...prior,...parts].reduce((n,p)=>n+p.body.length,0)>1000001)
      throw Object.assign(Error('Office 文字超过处理范围。'),{status:400});
    const prefix='document-'+digest(row.id).slice(0,40);
    const at=location.get(owner,row.head).created_at;
    for(const [i,part] of parts.entries()){
      const position=prior.length+i+1,key=prefix+'-'+String(position).padStart(3,'0');
      const note=putNote.get(owner,key,part.title,part.body,digest(JSON.stringify([part.title,part.body,[]])),at);
      connect(owner,row.id,note.id,position,part,true);
    }
    return {...receipt(owner,row,false),filled:true};
  }
  function append(owner,{name,bytes,requestId,parts,previous,sha,nameKey,projects,modifiedAt}){
    const id=randomUUID(), prefix='document-'+digest(id).slice(0,40);
    const rev=(previous?.rev??0)+1, at=new Date().toISOString();
    if(bytes)putBlob.run(owner,sha,bytes);
    const notes=parts.map(({title,body,page},index)=>{
      const key=prefix+'-'+String(index+1).padStart(3,'0');
      const {id:source}=putNote.get(owner,key,title,body,digest(JSON.stringify([title,body,[]])),at);
      return {source,page};
    });
    putRevision.run(id,owner,name,nameKey,rev,sha,notes[0].source,at);
    if(modifiedAt)putModified.run(owner,notes[0].source,modifiedAt);
    putReceipt.run(owner,requestId,id);
    for(const [index,{source}] of notes.entries())connect(owner,id,source,index+1,parts[index]);
    const sources=notes.map(note=>note.source);
    return {id:sources[0],version:rev,sources,parts:sources.length,unchanged:false,...projectInfo(projects,sources)};
  }
  function effective(projects,directory,key){
    if(!directory?.events.length&&!directory?.moves.size)return projects;
    const moved=directory.override('file:'+key);
    if(moved)return [moved];
    return [...new Map(projects.map(project=>{
      const name=directory.resolve(project);
      return [name.key,name];
    })).values()];
  }
  function versionGroup(owner,name,projects,sha,directory){
    const plain=name.normalize('NFC'),prefix='/file-groups/'+JSON.stringify(plain);
    // In SQLite's binary ordering, 0 follows /. This bounds the query to this filename.
    const from=prefix+'/',to=prefix+'0';
    const legacy=latest.get(owner,plain);
    // The same bytes may reveal a project for the first time after an OCR upgrade.
    if(legacy?.digest===sha)return {key:plain,previous:legacy};
    const exact=matchingSibling.get(owner,from,to,sha);
    if(exact)return {key:exact.name_key,previous:exact};
    if(projects.length){
      // A previously unassigned scan can occupy the plain filename key. Match
      // its current project evidence even if no alias or manual move exists.
      const rows=currentGroups.all(owner,plain,from,to);
      const signature=projectSignature(effective(projects,directory,null));
      const candidates=rows.filter(row=>{
        const prior=identifyProjects(name,partsForRevision.all(owner,row.id));
        return projectSignature(effective(prior,directory,row.name_key))===signature;
      });
      if(candidates.length>1){
        const exact=candidates.filter(row=>projectSignature(identifyProjects(name,partsForRevision.all(owner,row.id)))===projectSignature(projects));
        if(exact.length===1)return {key:exact[0].name_key,previous:exact[0]};
        throw Object.assign(Error('同名资料有多条版本记录，请用不同文件名区分。'),{status:409});
      }
      if(candidates.length===1)return {key:candidates[0].name_key,previous:candidates[0]};
      const key=prefix+'/projects/'+digest(projectSignature(projects));
      return {key,previous:latest.get(owner,key)??null};
    }
    if(anySibling.get(owner,from,to)||legacy&&identifyProjects(name,partsForRevision.all(owner,legacy.id)).length)
      return {key:prefix+'/unassigned/'+sha,previous:null};
    return {key:plain,previous:legacy};
  }
  // Keep text-layer and OCR segments separate, even when they share a page.
  // A background check may only fill an absent slot. Reviewed text always wins.
  function merge(previous,owner,parts,background){
    if(!scanFile.test(previous.name)||parts.some(p=>p.visual))return null;
    const word=/\.docx$/iu.test(previous.name);
    const key=p=>word?Number(/^\[本机 OCR · Word 图 (\d+)/u.exec(p.title)?.[1])||0:p.page;
    const prior=partsForRevision.all(owner,previous.id).filter(p=>p.body.trim());
    const priorOCR=prior.filter(p=>p.title.startsWith('[本机 OCR · '));
    const scanned=parts.filter(p=>p.recognized);
    const replace=new Set();
    for(const id of new Set(scanned.map(key))){
      const old=priorOCR.filter(p=>key(p)===id),fresh=scanned.filter(p=>key(p)===id);
      if(!old.length||!background&&fresh.some(p=>p.corrected)&&
        old.map(p=>p.body).join('')!==fresh.map(p=>p.body).join(''))replace.add(id);
    }
    const added=parts.filter(p=>p.recognized?replace.has(key(p)):
      background&&!prior.some(old=>key(old)===key(p)));
    if(!added.length)return null;
    const combined=[...prior.filter(p=>!priorOCR.includes(p)||!replace.has(key(p))),...added];
    combined.sort((a,b)=>key(a)-key(b));
    if(combined.length>180||combined.reduce((n,p)=>n+p.body.length,0)>1000000)
      throw Object.assign(Error('补充扫描页后文字过多，请分卷。'),{status:400});
    return combined;
  }
  function transaction(work){
    db.exec('BEGIN IMMEDIATE');
    try{
      const result=work();
      db.exec('COMMIT');
      return result;
    }catch(error){
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return Object.freeze({
    checkStatus(owner){
      if(permission(owner)===null)return {paused:true};
      const counts=totals.get(scanGeneration,owner);
      return {...counts,pending:counts.total-counts.checked,attention:attention.all(scanGeneration,owner)};
    },
    // Normal imports have already gone through the same local parser.
    markChecked(owner,source,state='complete'){
      const row=location.get(owner,source);
      if(!row)return;
      if(officeFile.test(row.name)&&!scanFile.test(row.name)){
        if(!partsForRevision.all(owner,row.id).some(part=>part.body.trim()))return;
      }else if(!row.current||!scanFile.test(row.name))return;
      const base=checked.get(owner,row.head)?.base??row.head;
      record.run(owner,row.head,base,generationFor(row.name),state,0,0,Date.now());
    },
    nextCheck(owner,now=Date.now()){
      const revision=permission(owner);
      if(revision===null)return null;
      const row=nextCheck.get(scanGeneration,owner,now);
      if(!row)return null;
      return {...row,revision,parts:partsForRevision.all(owner,row.id),bytes:contents.get(owner,row.digest).bytes};
    },
    finishCheck(owner,job,{state,parts=[],rich=false},now=Date.now()){
      return transaction(()=>{
        const previous=location.get(owner,job.head);
        if(!previous||!previous.current&&!officeFile.test(previous.name)||previous.id!==job.id||previous.digest!==job.digest||
          permission(owner)!==job.revision)return null;
        const old=checked.get(owner,job.head);
        if((old?.generation===generationFor(previous.name)?old.checked_at:null)!==job.checked_at)return null;
        let result=null;
        if(parts.length&&(state==='complete'||state==='review'||state==='retry'&&officeFile.test(previous.name))){
          result=fillOffice(owner,previous,parts);
          const combined=previous.current&&!rich&&!result?merge(previous,owner,parts,true):null;
          if(combined)result=append(owner,{name:previous.name,nameKey:previous.name_key,
            previous,sha:previous.digest,requestId:randomUUID(),parts:combined,
            modifiedAt:originalTime.get(owner,job.head)?.modified_at,projects:identifyProjects(previous.name,combined)});
        }
        const attempts=state==='retry'?(job.attempts??0)+1:0;
        const retryAt=attempts?now+Math.min(3600000,30000*2**Math.min(7,attempts-1)):0;
        record.run(owner,result?.id??job.head,old?.base??job.head,generationFor(previous.name),state,attempts,retryAt,now);
        return result;
      });
    },
    save(owner,{name,bytes,parts,requestId,modifiedAt,basedOn},directory){
      const sha=digest(bytes),projects=identifyProjects(name,parts);
      return transaction(()=>{
        const replay=byRequest.get(owner,requestId);
        if(replay){
          if(replay.name.normalize('NFC')!==name.normalize('NFC')||replay.digest!==sha)conflict();
          return receipt(owner,replay,true);
        }
        const selected=basedOn===undefined?null:location.get(owner,basedOn);
        if(basedOn!==undefined&&(!selected?.current||selected.digest!==sha||selected.name!==name||permission(owner)===null))conflict();
        const {key:nameKey,previous}=selected?{key:selected.name_key,previous:selected}:versionGroup(owner,name,projects,sha,directory);
        // Re-dropping an old attachment must not roll the active document back.
        // Restoring an earlier edition is an explicit action in version history.
        if(previous&&previous.digest!==sha){
          const old=priorBytes.get(owner,nameKey,sha);
          if(old){
            putReceipt.run(owner,requestId,old.id);
            return fillOffice(owner,old,parts)??receipt(owner,old,true);
          }
        }
        if(previous?.digest===sha){
          const combined=merge(previous,owner,parts,false);
          if(combined)return append(owner,{name,nameKey,parts:combined,requestId,modifiedAt:originalTime.get(owner,previous.head)?.modified_at??modifiedAt,previous,sha,projects:identifyProjects(name,combined)});
          putReceipt.run(owner,requestId,previous.id);
          return fillOffice(owner,previous,parts)??receipt(owner,previous,true);
        }
        return append(owner,{name,nameKey,bytes,parts,requestId,modifiedAt,previous,sha,projects});
      });
    },
    location(owner,source,line){
      const row=location.get(owner,source);
      if(!row||!officeFile.test(row.name))return null;
      const visual=figure(owner,source);
      if(visual){
        const {refs,...point}=visual;
        if(refs?.[line-1])point.label+=' · '+refs[line-1];
        return {visual:point,page:row.page};
      }
      if(row.page)return {page:row.page};
      const {sheet,cells}=coordinates(owner,source);
      return cells?.[line-1]?{sheet,cell:cells[line-1].ref}:null;
    },
    info(owner,source,directory){
      const row=location.get(owner,source);
      if(row)return {name:row.name,version:row.rev,current:!!row.current,size:row.size,page:row.page,head:row.head,digest:row.digest,
        ...coordinates(owner,source),
        ...(officeFile.test(row.name)&&row.head===source&&!row.page?
          {supplement:successor.get(owner,row.id)?.source}:{}),
        projects:projectLabels(effective(identifyProjects(row.name,partsForRevision.all(owner,row.id)),directory,row.name_key))};
      return null;
    },
    image(owner,source){
      const visual=figure(owner,source),row=location.get(owner,source);
      if(!row||!['image','vector'].includes(visual?.kind)||!/^[a-f0-9]{64}$/u.test(visual.digest))return null;
      return {name:row.name,bytes:contents.get(owner,row.digest).bytes,digest:visual.digest};
    },
    download(owner,source){
      const row=location.get(owner,source);
      return row?{name:row.name,version:row.rev,bytes:contents.get(owner,row.digest).bytes}:null;
    },
    versions(owner,source,before=Number.MAX_SAFE_INTEGER,directory){
      const row=location.get(owner,source);
      if(!row)return null;
      const versions=history.all(owner,row.name_key,before);
      return {name:row.name,projects:projectLabels(effective(identifyProjects(row.name,partsForRevision.all(owner,row.id)),directory,row.name_key)),
        versions:versions.slice(0,30).map(item=>({...item,current:!!item.current})),
        next:versions.length>30?versions[29].version:null};
    },
    activate(owner,source,requestId,expected){
      return transaction(()=>{
        const picked=location.get(owner,source);
        if(!picked)return null;
        const replay=byRequest.get(owner,requestId);
        if(replay){
          if(replay.name_key!==picked.name_key||replay.digest!==picked.digest)conflict();
          return receipt(owner,replay,true);
        }
        const previous=latest.get(owner,picked.name_key);
        if(previous.rev!==expected)conflict();
        if(previous.id===picked.id){
          putReceipt.run(owner,requestId,previous.id);
          return receipt(owner,previous,true);
        }
        const parts=partsForRevision.all(owner,picked.id);
        return append(owner,{name:picked.name,nameKey:picked.name_key,parts,requestId,previous,sha:picked.digest,
          modifiedAt:originalTime.get(owner,picked.head)?.modified_at,
          projects:identifyProjects(picked.name,parts)});
      });
    },
  });
}
