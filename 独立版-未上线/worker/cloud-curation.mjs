// Pure planning contract. No live HTTP writer or production proof adapter is installed.
// The caller must obtain all stored inputs from server-owned records, never the request.
const PLAN_SCOPE='archive-candidate-discovery';
const denyCloud=reason=>({allowed:false,reason});
export async function planCloudCuration({claim,verifyProof,grant,job,policy,site,now,expectedCursor}){
  if(typeof verifyProof!=='function')return denyCloud('proof-adapter-unavailable');
  let identity;
  try{identity=await verifyProof(claim);}catch{return denyCloud('invalid-runner-proof');}
  if(typeof site!=='string'||!site||identity?.type!=='application-runner'||identity.site!==site||
    typeof identity.subject!=='string'||!identity.subject)return denyCloud('invalid-runner-proof');
  if(grant?.mode!=='owner-cloud' || grant.scope!==PLAN_SCOPE||grant.site!==site||grant.runner!==identity.subject||
    grant.revoked!==false||grant.confirmedBy!==job?.owner||typeof job?.owner!=='string'||!job.owner||
    grant.job!==job.id)return denyCloud('no-matching-owner-grant');
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(grant.from)||!Number.isSafeInteger(grant.expires)||
    grant.expires<=now||now<grant.from||grant.expires-grant.from>86400)return denyCloud('grant-expired');
  if(policy?.enabled!==true||!Number.isSafeInteger(policy.revision)||policy.revision!==grant.governorRevision)
    return denyCloud('governor-changed');
  const ids=job.ids;
  if(!Array.isArray(ids)||!ids.length||ids.length>40||new Set(ids).size!==ids.length||ids.some(id=>!Number.isSafeInteger(id)||id<1)||
    grant.datasetSha!==await hash(JSON.stringify([site,job.owner,job.id,ids])))return denyCloud('dataset-changed');
  if(![expectedCursor,job.cursor,grant.start,grant.end].every(x=>Number.isSafeInteger(x)&&x>=0)||
    expectedCursor!==job.cursor||job.cursor<grant.start||job.cursor>=grant.end||grant.end>ids.length||grant.end-grant.start>12)
    return denyCloud('cursor-or-budget-changed');
  const end=Math.min(job.cursor+4,grant.end);
  return {allowed:true,authority:PLAN_SCOPE,cursor:job.cursor,end,sourceVersions:ids.slice(job.cursor,end)};
}
async function cloudCurationFixture(){
  const site='invented-site',owner='invented-owner',now=1000,job={owner,id:'invented-job',ids:[91,92,93,94,95],cursor:0};
  const identity={type:'application-runner',site,subject:'invented-app-proof'};
  const grant={mode:'owner-cloud',scope:PLAN_SCOPE,site,runner:identity.subject,confirmedBy:owner,revoked:false,
    job:job.id,from:900,expires:1100,governorRevision:7,start:0,end:4,datasetSha:await hash(JSON.stringify([site,owner,job.id,job.ids]))};
  const base={verifyProof:async()=>identity,grant,job,policy:{enabled:true,revision:7},site,now,expectedCursor:0};
  const good=await planCloudCuration(base);
  const cases=[
    {verifyProof:undefined},
    {verifyProof:async()=>({type:'platform-dispatch',site})},
    {grant:{...grant,mode:'owner-page'}},
    {grant:{...grant,revoked:true}},
    {grant:{...grant,confirmedBy:'other-owner'}},
    {now:1100},
    {policy:{enabled:false,revision:7}},
    {policy:{enabled:true,revision:8}},
    {job:{...job,ids:[91,92,93,94,111]}},
    {job:{...job,cursor:4},expectedCursor:4},
    {expectedCursor:1}
  ];
  let rejected=0;
  for(const changes of cases)if(!(await planCloudCuration({...base,...changes})).allowed)rejected++;
  const bounded=good.allowed&&good.sourceVersions.length===4&&!good.sourceVersions.includes(95)&&good.end===4;
  return {probe:'twin-curation-contract-v1',fixtureOnly:true,passed:rejected+Number(bounded),total:cases.length+1,
    liveWriterEnabled:false};
}
