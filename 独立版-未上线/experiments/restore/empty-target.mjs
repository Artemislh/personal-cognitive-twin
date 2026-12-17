// Isolated SQL experiment only. Intentionally NOT included in the hosted Worker
// or the downloadable CLI. The fixture supplies a fresh database and an identity
// bound by the fixture harness; this does not prove real Site authentication.
import {inspectBackup} from '../../web/backup-validation.mjs';

export async function restoreEmptyTarget({db,owner,backup}){
  if(typeof owner!=='string'||!owner||owner.length>128)throw new Error('verified target owner required');
  if(backup?.version!==2 || !Array.isArray(backup.records) ||
      backup.records.length===0 || backup.records.length>128)throw new Error('requires 1–128 version 2 records');
  if(new TextEncoder().encode(JSON.stringify(backup)).byteLength>512_000)throw new Error('isolated restore size exceeded');
  await inspectBackup(backup);
  async function pack(r){
    const bytes=new TextEncoder().encode(JSON.stringify([r.title,r.body,r.facts]));
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
      x=>x.toString(16).padStart(2,'0')).join('');
    return [r.id,r.source_key,r.title,r.body,JSON.stringify(r.facts),digest,r.created_at,r.rev];
  }
  const payload=JSON.stringify(await Promise.all(backup.records.map(pack)));
  // Do not split this into an emptiness check followed by a write. Force the
  // database-wide guard into the same statement; IDs are not owner-local.
  const r=await db.prepare(`WITH empty_target(ok) AS MATERIALIZED
    (SELECT NOT EXISTS(SELECT 1 FROM note_versions))
  INSERT INTO note_versions(id,owner,source_key,title,body,facts,content_hash,created_at,rev)
  SELECT json_extract(j.value,'$[0]'),?,json_extract(j.value,'$[1]'),json_extract(j.value,'$[2]'),
    json_extract(j.value,'$[3]'),json_extract(j.value,'$[4]'),json_extract(j.value,'$[5]'),
    json_extract(j.value,'$[6]'),json_extract(j.value,'$[7]')
  FROM json_each(?) j CROSS JOIN empty_target e WHERE e.ok`).bind(owner,payload).run();
  if(r.meta?.changes!==backup.records.length)throw new Error('target already has records; nothing imported');
  return r.meta.changes;
}
