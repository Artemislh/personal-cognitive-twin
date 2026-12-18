// Owner navigation health/coverage. No provider requests and no record text leaves this endpoint.
const INVENTORY_LIMIT=1200;
function runtimeLabel(env,policy,model){
  return {evidence:policy.enabled?'available':'paused',
    cloud:model?.allowCloud===false?'owner-disabled':cloudDialogueConfig(env).status,
    unattended:'not-enabled'};
}
async function workflowReadiness(env,owner,p){
  const db=env.DB, policy=await governance(db,owner);
  const model=await readModelControl(db,owner);
  const status=runtimeLabel(env,policy,model);
  if(p.includeCoverage!==true||!policy.enabled)return {...status,coverage:null};
  const rows=(await db.prepare(`SELECT v.source_key,v.title,
      CASE WHEN substr(v.source_key,1,8)='archive-' THEN substr(v.body,1,?) ELSE '' END AS archive_header,
      v.rev=(SELECT MAX(z.rev) FROM note_versions z WHERE z.owner=v.owner AND z.source_key=v.source_key) AS active
    FROM note_versions v WHERE v.owner=? AND (substr(v.source_key,1,1)<>'~' OR substr(v.source_key,1,10)=? OR substr(v.source_key,1,8)=?)
    ORDER BY v.id DESC LIMIT ?`).bind(ARCHIVE_V2.length+1,owner,CHAT,MEM,INVENTORY_LIMIT+1).all()).results;
  const coverage={sampledVersionRows:Math.min(rows.length,INVENTORY_LIMIT),limit:INVENTORY_LIMIT,limited:rows.length>INVENTORY_LIMIT,
    dialogueThreads:0,documentParts:0,pdfTextParts:0,ocrParts:0,archiveParts:0,archiveCopies:0,indexedArchiveParts:0,archivedMarkedParts:0,
    identifiedArchiveChats:0,manualNotes:0,confirmedTopics:0};
  const archives=new Set();
  for(const r of rows.slice(0,INVENTORY_LIMIT)){
    if(r.active!==1)continue;
    if(r.source_key.startsWith(CHAT))coverage.dialogueThreads++;
    else if(r.source_key.startsWith(MEM))coverage.confirmedTopics++;
    else if(r.source_key.startsWith(ARCHIVE_COPY_KEY))coverage.archiveCopies++;
    else if(r.source_key.startsWith('archive-')){
      coverage.archiveParts++;
      if(r.archive_header===ARCHIVE_V2+'\n'){
        coverage.indexedArchiveParts++;
        if(/^\[ChatGPT·归档\]/u.test(r.title))coverage.archivedMarkedParts++;
        const logical=/^archive-([0-9a-f]{40})-[1-9]\d*$/u.exec(r.source_key);
        if(logical)archives.add(logical[1]);
      }
    }else if(r.source_key.startsWith('document-')){
      coverage.documentParts++;
      if(/^\[PDF 第 \d+ 页\]/u.test(r.title))coverage.pdfTextParts++;
      if(/^\[(?:OCR 待核对 · 第 \d+ 页\]|本机 OCR · )/u.test(r.title))coverage.ocrParts++;
    }else coverage.manualNotes++;
  }
  coverage.identifiedArchiveChats=archives.size;
  const latest=await governance(db,owner);
  if(!latest.enabled||latest.revision!==policy.revision)return {...runtimeLabel(env,latest,model),coverage:null};
  return {...status,coverage};
}

// Report what this build actually supports, not caller-supplied flags, data or
// a dispatch token. Only the governor setting is loaded for the signed-in user.
async function unattendedReadiness(db,owner){
  const policy=await governance(db,owner);
  return {
    enabled:false,governor:policy.enabled?'active':'paused',
    runnerIdentity:'not-connected',freshTaskIdentity:'not-verified',
    ownerGrant:'not-supported-in-this-build',schedule:'not-wired-in-this-build',
    writes:'disabled',
    proposedScope:'approved-archive-versions-to-pending-candidates',
    proposedLimits:{maxGrantHours:24,maxVersions:12,maxVersionsPerBatch:4}
  };
}
