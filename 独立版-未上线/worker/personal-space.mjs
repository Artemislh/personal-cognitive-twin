// This module is concatenated after web/personal-space-format.mjs in the worker.
async function personalSpaceAPI(request,env,owner){
  const db=env.DB;if(!db)fail('数据库尚未就绪。',503);
  if(new URL(request.url).search)return json({error:'找不到这项内容。'},404);
  const latest=()=>db.prepare('SELECT title,body,rev,facts FROM note_versions WHERE owner=? AND source_key=? ORDER BY rev DESC LIMIT 1')
    .bind(owner,SPACE_SETTINGS_KEY).first();
  const publicState=row=>{
    if(!row)return {revision:0,settings:SPACE_DEFAULTS};
    const settings=readPersonalSpace(row.body);
    if(!settings||row.title!==SPACE_SETTINGS_TITLE||row.facts!=='[]')fail('空间设置记录无效，未应用任何更改。',409);
    return {revision:row.rev,settings};
  };
  if(request.method==='GET')return json(publicState(await latest()));
  if(request.method!=='POST')return json({error:'找不到这项内容。'},404);
  const p=await getInput(request);
  if(p.confirm!==true||!Number.isSafeInteger(p.expectedRevision)||p.expectedRevision<0||
      Object.keys(p).length!==3)fail('请核对并确认保存个人空间设置。');
  const settings=personalSpaceShape(p.settings);
  if(!settings)fail('空间设置无效。名称需为 1–40 字，说明最多 240 字，请选择可用的默认打开页面。');
  const previous=publicState(await latest());
  if(previous.revision!==p.expectedRevision)fail('空间设置已在另一页面更新。重新加载后再保存。',409);
  const body=JSON.stringify(settings);
  if(body===JSON.stringify(previous.settings))return json({...previous,unchanged:true});
  const digest=await hash(JSON.stringify([SPACE_SETTINGS_TITLE,body,[]]));
  // Conditional insert checks the revision again inside SQLite, not just in JS.
  const record=await db.prepare(`INSERT INTO note_versions (owner,source_key,title,body,facts,content_hash,created_at,rev)
    SELECT ?,?,?,?,'[]',?,?,? WHERE COALESCE((SELECT MAX(rev) FROM note_versions WHERE owner=? AND source_key=?),0)=?
    RETURNING rev`).bind(owner,SPACE_SETTINGS_KEY,SPACE_SETTINGS_TITLE,body,digest,new Date().toISOString(),previous.revision+1,
      owner,SPACE_SETTINGS_KEY,previous.revision).first();
  if(!record)fail('空间设置已在另一页面更新。重新加载后再保存。',409);
  return json({revision:record.rev,settings},201);
}
