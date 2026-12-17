// Owner export -> new local SQLite only. Never writes to the live Site.
import {openSync,closeSync,readFileSync,statSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
const fail=(msg)=>{throw new Error(msg);};
import {validateBackup, backupPayload, verifyBackupDigest, feedbackMaterial} from '../web/backup-validation.mjs';
const sha=text=>createHash('sha256').update(text).digest('hex');
export function validateExport(input){
  const data=validateBackup(input);
  if(input.version===2)verifyBackupDigest(input,sha(backupPayload(input.captured_at,data.records)));
  for(const item of data.feedback)if(item.key!=='~feedback-link-'+sha(feedbackMaterial(item.phrase))+'-'+item.source)
    fail('引用纠错规则与问法不匹配。');
  if(data.stats.unattributedMemoryVersions)fail('旧档案缺少说话人标记，有 '+data.stats.unattributedMemoryVersions+' 条记忆版本不能核实。可离线查看原文，不能整库恢复为已确认记忆。');
  return data.records;
}
export function restoreLocal(input,target){
  const records=validateExport(input);
  let fd;try{fd=openSync(target,'wx',0o600);}catch(e){if(e.code==='EEXIST')fail('目标已存在；不会覆盖。请改用新文件名。');throw e;}
  closeSync(fd);
  let db;
  try{
    db=new DatabaseSync(target);
    db.exec(typeof TWIN_RESTORE_SCHEMA==='string'?TWIN_RESTORE_SCHEMA:readFileSync(new URL('../drizzle/0000_knowledge.sql',import.meta.url),'utf8'));
    const add=db.prepare('INSERT INTO note_versions (id, owner, source_key, title, body, facts, content_hash, created_at, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    db.exec('BEGIN');
    for(const r of records){
      const digest=createHash('sha256').update(JSON.stringify([r.title,r.body,r.facts])).digest('hex');
      add.run(r.id,'local-owner',r.source_key,r.title,r.body,JSON.stringify(r.facts),digest,r.created_at,r.rev);
    }
    db.exec('COMMIT');db.close();return records.length;
  }catch(e){
    try{db?.close();}catch{}
    rmSync(target,{force:true});throw e;
  }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const [source,target]=process.argv.slice(2);
    if(!source||!target)fail('用法：node scripts/restore-local.mjs personal-cognitive-twin.json 新数据库.sqlite');
    const size=statSync(source).size;if(size>100*1024*1024)fail('导出文件超出恢复工具上限。');
    const snapshot=JSON.parse(readFileSync(source,'utf8'));
    console.log(target==='--check'?'备份通过校验，共 '+validateExport(snapshot).length+' 条档案；未写入数据库。':
      '已在新的本地数据库恢复 '+restoreLocal(snapshot,target)+' 条档案；线上数据未修改。');
  }catch(e){console.error('恢复失败：'+(e instanceof SyntaxError?'JSON 格式无效。':e.message)); process.exitCode=1;}
}
