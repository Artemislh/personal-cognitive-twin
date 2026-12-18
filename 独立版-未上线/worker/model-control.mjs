// Site controls only; provider credentials stay in deployment secrets.
async function readModelControl(db,owner){
  const row=await db.prepare('SELECT rev,title,body,facts FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
    .bind(owner,MODEL_CONTROL_KEY).first();
  if(!row)return {revision:0,allowCloud:true};
  const record=parseModelControl(row.body);
  return {revision:row.rev,allowCloud:row.title===MODEL_CONTROL_TITLE&&row.facts==='[]'&&record?.allowCloud===true};
}
async function modelControlApi(request,env,owner){
  if(new URL(request.url).search)return json({error:'找不到这项设置。'},404);
  if(!env.DB)fail('数据库尚未就绪。',503);
  const db=env.DB;
  const state=await readModelControl(db,owner);
  const cloud=env.TWIN_PERSONAL_MODE===true?personalCloudConfig(env):cloudDialogueConfig(env);
  const policy=await governance(db,owner);
  const visible=s=>({...s,cloudStatus:cloud.status,activeModel:cloud.model??null,workspaceEnabled:policy.enabled,
    browserMode:'local-device',evidenceMode:'on-site',externalDefault:false});
  if(request.method==='GET')return json(visible(state));
  if(request.method!=='POST')return json({error:'找不到这项设置。'},404);
  const p=await getInput(request);
  if(Object.keys(p).length!==3||p.confirm!==true||typeof p.allowCloud!=='boolean'||
     !Number.isSafeInteger(p.expectedRevision)||p.expectedRevision<0)fail('请核对并明确确认模型使用设置。');
  if(p.expectedRevision!==state.revision)fail('设置已在另一个页面更新，请刷新。',409);
  if(p.allowCloud===state.allowCloud)return json({...visible(state),unchanged:true});
  const body=JSON.stringify({version:1,allowCloud:p.allowCloud});
  const digest=await hash(JSON.stringify([MODEL_CONTROL_TITLE,body,[]]));
  const n=await db.prepare('INSERT INTO note_versions(owner,source_key,title,body,facts,content_hash,created_at,rev) '+
    "SELECT ?,?,?,?,'[]',?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=? "+
    'ON CONFLICT(owner,source_key,rev) DO NOTHING RETURNING rev')
    .bind(owner,MODEL_CONTROL_KEY,MODEL_CONTROL_TITLE,body,digest,new Date().toISOString(),state.revision+1,owner,MODEL_CONTROL_KEY,state.revision).first();
  if(!n)fail('设置已在另一个页面更新，请刷新。',409);
  return json(visible({revision:n.rev,allowCloud:p.allowCloud}));
}
