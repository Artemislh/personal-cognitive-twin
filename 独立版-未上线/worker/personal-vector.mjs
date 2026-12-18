const personalProofSourceSQL=`((n.rev=1 AND n.source_key GLOB '~dialogue-*') OR
  (substr(n.source_key,1,1)<>'~' AND n.source_key NOT GLOB 'archive-copy-*'
    AND n.rev=(SELECT MAX(v.rev) FROM note_versions v WHERE v.owner=n.owner AND v.source_key=n.source_key)))`;
const personalVectorSourceSQL=`${personalProofSourceSQL} AND ${activeOriginalNote('n')} `;
const personalVectorGeneration=entry=>JSON.stringify([1,entry.model,entry.digest]);
const currentSettingRevisionSQL='COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)';
const MODEL_VECTOR_BATCH=12;

async function personalVectorParts(db,owner,row){
  if(personalSensitive(row.title)||personalSensitive(row.body))return [];
  const chat=row.source_key.startsWith(CHAT),archive=row.source_key.startsWith('archive-');
  const copied=chat?await dialogueCopySpans(db,owner,row.id):undefined;
  const groups=[];
  if(archive){
    if(!isIndexedPartKey(row.source_key))return [];
    const eligible=new Set(archiveEvidenceSpans(row.body).filter(e=>!e.fiction&&!e.quotedAssistant&&!e.labeledExternalAdvice).map(e=>e.line));
    for(const turn of archiveRecords(row.body)??[]){
      if(turn.author==='user'&&turn.branch==='selected'&&!turn.split)
        groups.push(lines(turn.text).map((text,i)=>({text,line:turn.line+i,author:'user',attachmentCoverage:turn.attachmentCoverage}))
          .filter(span=>eligible.has(span.line)));
    }
  }else groups.push(benchSpans(row,copied));
  const parts=[];
  for(const group of groups){
    let spans=[],size=0;
    function flush(){if(spans.length)parts.push(spans);spans=[];size=0;}
    for(const span of group){
      if(span.quotedAssistant||span.labeledExternalAdvice||span.fiction||personalSensitive(span.text))continue;
      const excerpts=span.author==='user'?personalEvidenceSpans(span,false,null):[span];
      for(const excerpt of excerpts){
        const chars=Array.from(excerpt.text.trim());
        for(let i=0;i<chars.length;i+=300){
          const text=chars.slice(i,i+300).join('');
          if(size+text.length>440)flush();
          if(text){spans.push({...excerpt,text});size+=text.length+1;}
        }
      }
    }
    flush();
  }
  return parts;
}

function normalizedVectors(result,count){
  if(!Array.isArray(result)||result.length!==count)throw Error('Invalid embedding response length');
  const width=result[0]?.length;
  return result.map(vector=>{
    if(!Array.isArray(vector)||vector.length<2||vector.length>8192||vector.length!==width||
      !vector.every(Number.isFinite))throw Error('Invalid embedding dimensions');
    const length=Math.sqrt(vector.reduce((sum,n)=>sum+n*n,0));
    if(!length||!Number.isFinite(length))throw Error('Invalid embedding norm');
    return vector.map(n=>Math.round(n/length*1e6)/1e6);
  });
}

export async function runPersonalVectorBatch(env,owner){
  if(!env.TWIN_PERSONAL_MODE||!env.TWIN_OLLAMA_RUNTIME)return false;
  const db=env.DB,policy=await governance(db,owner);
  if(!policy.enabled)return false;
  const {embedding,revision}=await selectedPersonalModels(env,owner);
  if(!embedding)return false;
  const generation=personalVectorGeneration(embedding);
  const missing=`n.owner=? AND ${personalVectorSourceSQL}
    AND NOT EXISTS(SELECT 1 FROM personal_vector_sources s WHERE s.owner=n.owner AND s.generation=? AND s.source=n.id)`;
  const row=await db.prepare(`SELECT n.id,n.title,n.body,n.rev,n.source_key,n.created_at FROM note_versions n WHERE ${missing}
    ORDER BY n.id DESC LIMIT 1`).bind(owner,generation).first();
  if(!row){
    const active=await db.prepare(`INSERT INTO personal_vector_active(owner,generation,model,digest)
      SELECT ?,?,?,? WHERE ${currentSettingRevisionSQL}=? AND ${currentSettingRevisionSQL}=?
      AND NOT EXISTS(SELECT 1 FROM note_versions n WHERE ${missing})
      ON CONFLICT(owner) DO UPDATE SET generation=excluded.generation,model=excluded.model,digest=excluded.digest RETURNING generation`)
      .bind(owner,generation,embedding.model,embedding.digest,owner,MODEL_CATALOG_KEY,revision,
        owner,GOVERNANCE_KEY,policy.revision,owner,generation).first();
    if(active)await db.prepare(`DELETE FROM personal_vector_sources WHERE owner=? AND
      ${currentSettingRevisionSQL}=? AND (generation<>? OR NOT EXISTS(SELECT 1 FROM note_versions n WHERE n.id=personal_vector_sources.source AND ${personalVectorSourceSQL}))`)
      .bind(owner,owner,MODEL_CATALOG_KEY,revision,generation).run();
    return !active;
  }
  const parts=await personalVectorParts(db,owner,row),vectors=[];
  for(let i=0;i<parts.length;i+=MODEL_VECTOR_BATCH){
    const texts=parts.slice(i,i+MODEL_VECTOR_BATCH).map(spans=>row.title.slice(0,100)+'\n'+spans.map(span=>span.text).join('\n'));
    const policyNow=await governance(db,owner),modelsNow=await readModelSelections(db,owner);
    if(!policyNow.enabled||policyNow.revision!==policy.revision||modelsNow.revision!==revision)return true;
    if(!await db.prepare(`SELECT n.id FROM note_versions n WHERE n.owner=? AND n.id=? AND ${personalVectorSourceSQL}`)
      .bind(owner,row.id).first())return true;
    vectors.push(...normalizedVectors(await env.TWIN_OLLAMA_RUNTIME.embed(embedding.model,embedding.digest,texts),texts.length));
  }
  if(vectors.some(vector=>vector.length!==vectors[0].length))throw Error('Embedding dimensions changed during indexing');
  if(vectors.length){
    const known=await db.prepare(`SELECT json_array_length(json_extract(vectors,'$[0]')) AS width
      FROM personal_vector_sources WHERE owner=? AND generation=? AND vectors<>'[]' LIMIT 1`).bind(owner,generation).first();
    if(known&&known.width!==vectors[0].length)throw Error('Embedding dimensions changed for an installed model');
  }
  await db.prepare(`INSERT INTO personal_vector_sources(owner,generation,source,vectors)
    SELECT ?,?,?,? WHERE ${currentSettingRevisionSQL}=? AND ${currentSettingRevisionSQL}=?
    AND EXISTS(SELECT 1 FROM note_versions n WHERE n.id=? AND n.owner=? AND ${personalVectorSourceSQL})
    ON CONFLICT(owner,generation,source) DO NOTHING`)
    .bind(owner,generation,row.id,JSON.stringify(vectors),owner,MODEL_CATALOG_KEY,revision,
      owner,GOVERNANCE_KEY,policy.revision,row.id,owner).run();
  return true;
}

async function personalVectorStatus(db,owner,selection,before=Number.MAX_SAFE_INTEGER){
  if(!selection.selected.embedding)return 'disabled';
  if(!selection.embedding)return 'model-unavailable';
  const current=await db.prepare('SELECT generation FROM personal_vector_active WHERE owner=?').bind(owner).first();
  if(current?.generation!==personalVectorGeneration(selection.embedding))return current?'switching':'building';
  const pending=await db.prepare(`SELECT 1 AS pending FROM note_versions n WHERE n.owner=? AND n.id<? AND ${personalVectorSourceSQL}
    AND NOT EXISTS(SELECT 1 FROM personal_vector_sources s WHERE s.owner=n.owner AND s.generation=? AND s.source=n.id) LIMIT 1`)
    .bind(owner,before,current.generation).first();
  return pending?'updating':'ready';
}

async function personalVectorEvidence(env,owner,selection,question,before,excluded,projectScope=null){
  if(!selection?.embedding||PERSONAL_ALLERGY_QUESTION.test(question)||!personalSearchTopic(question))return null;
  const db=env.DB,active=await db.prepare('SELECT generation,model,digest FROM personal_vector_active WHERE owner=?').bind(owner).first();
  if(!active)return null;
  const [target]=normalizedVectors(await env.TWIN_OLLAMA_RUNTIME.embed(active.model,active.digest,[question.slice(0,450)]),1);
  const ranked=[];
  let cursor=before;
  for(;;){
    const {results}=await db.prepare(`SELECT n.id,s.vectors FROM personal_vector_sources s JOIN note_versions n ON n.id=s.source
      WHERE s.owner=? AND n.owner=s.owner AND s.generation=? AND n.id<? AND ${personalVectorSourceSQL}
      ${projectScope?'AND n.id IN (SELECT value FROM json_each(?))':''}
      AND s.vectors<>'[]' ORDER BY n.id DESC LIMIT 32`).bind(owner,active.generation,cursor,...(projectScope?[projectScope.ids]:[])).all();
    if(!results.length)break;
    cursor=results.at(-1).id;
    for(const {id,vectors} of results){
      if(excluded.has(id))continue;
      const scoped=projectScope?.bySource.get(id);
      const parts=scoped?await personalVectorParts(db,owner,scoped.row):null;
      let best=null;
      for(const [part,vector] of JSON.parse(vectors).entries()){
        if(vector.length!==target.length||scoped&&(!parts[part]?.length||!parts[part].every(span=>scoped.lines.has(span.line))))continue;
        const score=vector.reduce((sum,n,i)=>sum+n*target[i],0);
        if(score>=0.61&&(!best||score>best.score))best={id,part,score};
      }
      if(best){
        ranked.push(best);
        ranked.sort((a,b)=>b.score-a.score||b.id-a.id);
        if(ranked.length>3)ranked.pop();
      }
    }
  }
  const evidence=[];
  for(const hit of ranked){
    const row=await db.prepare(`SELECT n.id,n.title,n.body,n.rev,n.source_key,n.created_at FROM note_versions n WHERE n.owner=? AND n.id=? AND ${personalVectorSourceSQL}`)
      .bind(owner,hit.id).first();
    if(!row)continue;
    const part=(await personalVectorParts(db,owner,row))[hit.part],first=part?.[0];
    const conflict=projectScope&&part?.map(span=>projectConflictAt(projectScope,row.id,span.line)).find(Boolean);
    if(conflict){
      if(evidence.length)continue;
      const latest=await readModelSelections(db,owner);
      if(latest.selected.embedding!==selection.selected.embedding)return null;
      return {known:true,memories:[],evidence:projectConflictProofs(conflict),personal:true,
        header:PERSONAL_VECTOR_HEADER,projectConflict:true};
    }
    if(first)evidence.push({id:row.id,line:first.line,title:row.title,excerpt:first.text.slice(0,360),
      modelContext:part.map(span=>span.text).join('\n').slice(0,900),author:first.author,attachmentCoverage:first.attachmentCoverage});
  }
  const latest=await readModelSelections(db,owner);
  return evidence.length&&latest.selected.embedding===selection.selected.embedding?
    {known:true,memories:[],evidence,personal:true,header:PERSONAL_VECTOR_HEADER}:null;
}

function mergePersonalEvidence(lexical,semantic){
  if(lexical?.header!==PERSONAL_ORIGINALS)return semantic;
  if(semantic.projectConflict)return lexical;
  const bySource=new Map();
  for(const [weight,list] of [[2,lexical.evidence],[1,semantic.evidence]]){
    for(const [i,evidence] of list.entries()){
      const item=bySource.get(evidence.id);
      const score=weight/(30+i);
      if(item){
        item.score+=score;
        if(evidence.modelContext)item.evidence={...item.evidence,modelContext:evidence.modelContext};
      }else bySource.set(evidence.id,{evidence,score});
    }
  }
  const evidence=[...bySource.values()].sort((a,b)=>b.score-a.score).slice(0,3).map(item=>item.evidence);
  return {...lexical,evidence,header:PERSONAL_MIXED_HEADER};
}
