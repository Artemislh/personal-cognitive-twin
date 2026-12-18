import {
  closeSync,constants,createReadStream,createWriteStream,existsSync,fstatSync,fsyncSync,
  linkSync,mkdtempSync,openSync,readSync,rmSync,statSync
} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,join} from 'node:path';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {DatabaseSync} from 'node:sqlite';

const MAGIC=Buffer.from('TWIN-BACKUP/1\n');
const HEADER_BYTES=MAGIC.length+65;
const newHash=()=>createHash('sha256');

function withoutTemporaryGrants(snapshot,owner){
  snapshot.exec('PRAGMA secure_delete=ON');
  snapshot.prepare(`DELETE FROM note_versions WHERE owner<>? OR source_key GLOB '~scope-access-*'
    OR source_key GLOB '~trace-*' OR source_key='~archive-run-lease'
    OR (source_key GLOB '~transfer-*' AND json_extract(body,'$.state') IS NOT 'scored')`).run(owner);
  if(snapshot.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_chat_tools'").get()){
    snapshot.exec(`UPDATE personal_chat_tools SET lookup=json_remove(json_set(lookup,'$.status','offer'),'$.nonce')
      WHERE json_extract(lookup,'$.status')='running'`);
  }
}

export async function createFullBackup(db,directory,owner){
  const temporary=mkdtempSync(join(directory,'.twin-export-')),path=join(temporary,'snapshot.sqlite');
  const remove=()=>rmSync(temporary,{recursive:true,force:true});
  try{
    db.prepare('VACUUM INTO ?').run(path);
    const snapshot=new DatabaseSync(path);
    try{withoutTemporaryGrants(snapshot,owner);}finally{snapshot.close();}
    const hash=newHash();
    for await(const chunk of createReadStream(path))hash.update(chunk);
    const header=Buffer.concat([MAGIC,Buffer.from(hash.digest('hex')+'\n')]);
    const size=header.length+statSync(path).size;
    const backup=Readable.from((async function*(){
      yield header;
      yield* createReadStream(path);
    })());
    backup.once('close',remove);
    return {body:Readable.toWeb(backup),size};
  }catch(error){
    remove();
    throw error;
  }
}

export function isFullBackup(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const magic=Buffer.alloc(MAGIC.length);
    return readSync(fd,magic,0,magic.length,0)===magic.length&&magic.equals(MAGIC);
  }finally{closeSync(fd);}
}

function schemaOf(db){
  return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();
}

function verifyDatabase(path,schema,owner){
  const expected=new DatabaseSync(':memory:');
  const restored=new DatabaseSync(path,{readOnly:true});
  try{
    expected.exec(schema);
    restored.exec('PRAGMA trusted_schema=OFF');
    const known=schemaOf(expected),actual=schemaOf(restored);
    const optional=new Set(['personal_chat_tools','personal_project_changes','original_file_times','personal_version_times','original_file_checks','original_file_needs','original_file_cells','original_file_figures']);
    const required=known.filter(entry=>!optional.has(entry.tbl_name)&&entry.name!=='original_need_undo');
    const allowed=new Set(known.map(entry=>JSON.stringify(entry)));
    const present=new Set(actual.map(entry=>JSON.stringify(entry)));
    if(!required.every(entry=>present.has(JSON.stringify(entry)))||!actual.every(entry=>allowed.has(JSON.stringify(entry))))
      throw Error('完整备份的数据库结构与此版本不匹配。');
    if(restored.prepare('PRAGMA quick_check(1)').get()?.quick_check!=='ok'||
       restored.prepare('PRAGMA foreign_key_check').get())throw Error('完整备份的数据库或引用损坏。');
    for(const table of actual.filter(entry=>entry.type==='table'&&!entry.name.startsWith('sqlite_'))){
      if(restored.prepare('SELECT 1 FROM '+table.name+' WHERE owner<>? LIMIT 1').get(owner))
        throw Error('完整备份包含其他资料库的数据。');
    }
    const orphan=restored.prepare(`SELECT r.id FROM original_file_revisions r
      WHERE NOT EXISTS(SELECT 1 FROM original_file_segments s WHERE s.source=r.head AND s.owner=r.owner
        AND s.revision=r.id AND s.position=1) LIMIT 1`).get();
    if(orphan)throw Error('完整备份的文件版本缺少原文指针。');
    for(const row of restored.prepare('SELECT digest,bytes FROM original_file_blobs').iterate()){
      if(newHash().update(row.bytes).digest('hex')!==row.digest)throw Error('完整备份包含无法校验的原文件。');
    }
  }finally{restored.close();expected.close();}
}

export async function restoreFullBackup(source,target,schema,owner){
  if(existsSync(target))throw Error('目标已存在；不会覆盖。请选择新的资料目录。');
  const fd=openSync(source,constants.O_RDONLY|constants.O_NOFOLLOW);
  let temporary;
  try{
    const info=fstatSync(fd);
    if(!info.isFile()||info.nlink!==1||(info.mode&0o077)!==0||
       (typeof process.getuid==='function'&&info.uid!==process.getuid()))
      throw Error('请选择自己拥有且仅自己可读写的完整备份。');
    const header=Buffer.alloc(HEADER_BYTES);
    const actual=readSync(fd,header,0,header.length,0);
    const checksum=header.subarray(MAGIC.length).toString('ascii');
    if(actual!==header.length||!header.subarray(0,MAGIC.length).equals(MAGIC)||! /^[a-f0-9]{64}\n$/u.test(checksum))
      throw Error('完整备份头部无效。');
    temporary=mkdtempSync(join(dirname(target),'.twin-restore-'));
    const staged=join(temporary,'validated.sqlite'),hash=newHash();
    const verify=new Transform({transform(chunk,_encoding,done){hash.update(chunk);done(null,chunk);}});
    await pipeline(createReadStream(source,{fd,start:header.length,autoClose:false}),verify,
      createWriteStream(staged,{flags:'wx',mode:0o600}));
    if(hash.digest('hex')!==checksum.trim())throw Error('完整备份校验失败，文件可能不完整或已经损坏。');
    verifyDatabase(staged,schema,owner);
    const stagedFd=openSync(staged,'r');
    try{fsyncSync(stagedFd);}finally{closeSync(stagedFd);}
    try{linkSync(staged,target);}catch(error){
      if(error.code==='EEXIST')throw Error('目标已存在；不会覆盖。请选择新的资料目录。');
      throw error;
    }
  }finally{
    closeSync(fd);
    if(temporary)rmSync(temporary,{recursive:true,force:true});
  }
}
