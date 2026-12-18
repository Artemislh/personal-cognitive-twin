import {createHash} from 'node:crypto';

const normalized=text=>text.normalize('NFC').replace(/\r\n?/gu,'\n').trim();
const filename=name=>normalized(name||'').toLowerCase();
const generic=/^(?:附件|文件|文档|合同|方案|计划|截图|照片|扫描件|图片|报告|进度|会议纪要|image|photo|document|scan|screenshot|file|untitled|img)[-_ ]*\d*\./iu;
const projectKey=name=>name?.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
const hash=text=>createHash('sha256').update(text).digest('hex');
const active="(a.source_key GLOB '~dialogue-*' OR NOT EXISTS(SELECT 1 FROM note_versions z WHERE z.owner=a.owner AND z.source_key=a.source_key AND z.rev>a.rev))";
const anchors=' FROM original_file_needs g JOIN note_versions a ON a.owner=g.owner AND a.id=g.source ';
const readLinks=`SELECT g.id,g.kind,g.source,g.line,g.slot,g.project,g.name AS expected,g.method,
    a.title,a.source_key,g.target,r.name AS file,r.rev AS version,s.page,r.head ${anchors}
  LEFT JOIN original_file_segments s ON s.owner=g.owner AND s.source=g.target
  LEFT JOIN original_file_revisions r ON r.owner=g.owner AND r.id=s.revision
  WHERE g.owner=?`;

// Keep the chat line and the original segment immutable, even after later uploads.
export function createFileLinks(db,owner,{fold,describe,projects,sensitive}){
  const changes=db.prepare(`SELECT c.kind,c.prior,c.label,c.turn,CASE WHEN r.name_key IS NOT NULL THEN 'file:'||r.name_key
    WHEN n.source_key GLOB 'document-*' THEN substr(n.source_key,1,50) ELSE n.source_key END AS family
    FROM personal_project_changes c LEFT JOIN note_versions n ON n.owner=c.owner AND n.id=c.target
    LEFT JOIN original_file_segments s ON s.owner=c.owner AND s.source=n.id
    LEFT JOIN original_file_revisions r ON r.id=s.revision AND r.owner=c.owner WHERE c.owner=? ORDER BY c.turn`);
  const policy=db.prepare("SELECT rev,body FROM note_versions WHERE owner=? AND source_key='~governance-policy' ORDER BY rev DESC LIMIT 1");
  const scan=db.prepare(`SELECT n.id,n.source_key,n.rev,n.title,n.body FROM note_versions n WHERE n.owner=?
    AND n.id>? AND n.id<=? AND (n.source_key GLOB 'archive-*' OR (n.rev=1 AND n.source_key GLOB '~dialogue-*')
      OR (n.source_key GLOB 'document-*' AND NOT EXISTS(SELECT 1 FROM original_file_segments s WHERE s.owner=n.owner AND s.source=n.id)))
    ORDER BY n.id LIMIT 100`);
  const insert=db.prepare(`INSERT OR IGNORE INTO original_file_needs(owner,source,line,slot,kind,name,size,digest,page,project)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const files=db.prepare(`SELECT r.id,r.name,r.name_key,r.digest,r.head,length(b.bytes) AS size
    FROM original_file_revisions r JOIN original_file_blobs b ON b.owner=r.owner AND b.digest=r.digest
    WHERE r.owner=? ORDER BY r.head`);
  const parts=db.prepare(`SELECT s.source,s.page,n.title,n.body FROM original_file_segments s
    JOIN note_versions n ON n.owner=s.owner AND n.id=s.source WHERE s.owner=? AND s.revision=? ORDER BY s.position`);
  const missing=db.prepare(`SELECT g.*,a.source_key,a.body,a.content_hash ${anchors} WHERE g.owner=? AND g.target IS NULL AND g.method IS NULL AND ${active}`);
  const supplement=db.prepare(`SELECT title,body FROM note_versions WHERE owner=? AND source_key GLOB ?
    AND rev=1 AND title LIKE '[手动补档 · 非原附件核验] %' LIMIT 2`);
  const exactText=db.prepare(`SELECT DISTINCT r.id,r.name,r.name_key,r.digest,r.head FROM original_file_revisions r
    JOIN original_file_segments s ON s.owner=r.owner AND s.revision=r.id
    JOIN note_versions n ON n.owner=s.owner AND n.id=s.source
    WHERE r.owner=? AND n.body=? AND (? IS NULL OR s.page=?) LIMIT 3`);
  const update=db.prepare('UPDATE original_file_needs SET target=?,method=?,turn=? WHERE owner=? AND id=?');
  const list=db.prepare(readLinks+` AND ${active} AND (g.target IS NOT NULL)=? ORDER BY g.id LIMIT ? OFFSET ?`);
  const forProject=db.prepare(readLinks+` AND ${active} ORDER BY g.id`);
  const summary=db.prepare(`SELECT count(*) AS total,count(g.target) AS linked ${anchors} WHERE g.owner=? AND ${active}`);
  const related=db.prepare(readLinks+` AND (g.source=? OR EXISTS(SELECT 1 FROM original_file_segments clicked JOIN original_file_revisions file
    ON file.owner=clicked.owner AND file.id=clicked.revision WHERE clicked.owner=? AND clicked.source=?
      AND file.name_key=r.name_key AND file.digest=r.digest)) ORDER BY g.line,g.slot LIMIT 100`);
  const latest=db.prepare('SELECT max(id) AS last FROM note_versions WHERE owner=?');
  const latestFile=db.prepare('SELECT max(head) AS last FROM original_file_revisions WHERE owner=?');
  const one=db.prepare(`SELECT g.* ${anchors} WHERE g.owner=? AND g.id=? AND ${active}`);
  const bySource=db.prepare(`SELECT r.* FROM original_file_revisions r JOIN original_file_segments s
    ON s.owner=r.owner AND s.revision=r.id WHERE r.owner=? AND s.source=?`);
  const authorizedTurn=db.prepare("SELECT 1 FROM note_versions WHERE owner=? AND id=? AND rev=1 AND source_key GLOB '~dialogue-*'");
  const lastUpload=db.prepare(`SELECT r.* FROM original_file_revisions r LEFT JOIN original_file_checks c ON c.owner=r.owner AND c.source=r.head
    WHERE r.owner=? ORDER BY coalesce(c.base,r.head) DESC,r.head DESC LIMIT 1`);
  let cursor=0,lastFile=-1;
  function allowed(){
    const current=policy.get(owner);
    return !current||JSON.parse(current.body).enabled===true;
  }
  function match(){
    const needs=missing.all(owner);
    if(!needs.length)return;
    const {moves,resolve}=fold(changes.all(owner));
    const canonical=label=>label?resolve({key:projectKey(label),label}).key:null;
    const byName=new Map(),byDigest=new Map(),cache=new Map();
    for(const file of files.all(owner)){
      for(const [map,key] of [[byName,filename(file.name)],[byDigest,file.digest]]){
        if(!map.has(key))map.set(key,[]);
        map.get(key).push(file);
      }
    }
    function load(file){
      if(!cache.has(file.id)){
        const rows=parts.all(owner,file.id);
        const blocked=sensitive(file.name)||rows.some(r=>sensitive(r.body)||sensitive(r.title));
        const moved=moves.get('file:'+file.name_key);
        const labels=moved?[canonical(moved.label)]:projects(file.name,rows).map(p=>resolve(p).key);
        if(cache.size>=24)cache.delete(cache.keys().next().value);
        cache.set(file.id,{rows,blocked,labels});
      }
      return cache.get(file.id);
    }
    const scopes=new Map();
    for(const need of needs){
      if(need.kind==='attachment'&&!need.name&&!need.digest&&need.slot===1&&need.source_key.startsWith('archive-')){
        const stem='document-sup-'+need.source+'-'+(need.line-1)+'-'+need.content_hash.slice(0,16)+'-*';
        const hints=supplement.all(owner,stem);
        if(hints.length===1&&!needs.some(n=>n.source===need.source&&n.line===need.line&&n.slot!==1)){
          const hint=hints[0];
          need.name=hint.title.replace(/^\[手动补档 · 非原附件核验\] (?:\[PDF 提取文字 · 第 \d+ 页\] )?/u,'');
          need.page=Number(/PDF 提取文字 · 第 (\d+) 页/u.exec(hint.title)?.[1])||null;
          need.supplement=hint.body;
        }
      }
      if(!need.name||need.digest||!need.project)continue;
      const file=filename(need.name);
      if(!scopes.has(file))scopes.set(file,new Set());
      scopes.get(file).add(canonical(need.project));
    }
    for(const need of needs){
      let candidates=(need.digest?byDigest.get(need.digest):byName.get(filename(need.name)))??[];
      // A renamed document needs substantial, exactly identical evidence.
      if(!candidates.length&&need.kind==='document'&&normalized(need.body).length>=24)
        candidates=exactText.all(owner,need.body,need.page,need.page);
      const hits=new Map();
      for(const file of candidates){
        if(need.size&&need.size!==file.size)continue;
        const {rows,blocked,labels}=load(file);
        if(blocked)continue;
        const origin=need.source_key.startsWith('document-')?need.source_key.slice(0,50):need.source_key;
        const project=canonical(moves.get(origin)?.label??need.project);
        if(!need.digest&&!labels.length&&scopes.get(filename(need.name))?.size>1)continue;
        if(project&&labels.length&&!labels.includes(project))continue;
        let target=file.head,method;
        if(need.kind==='document'||need.supplement){
          const text=normalized(need.supplement??need.body);
          if(!text)continue;
          const verified=need.page&&need.source_key.startsWith('document-'+hash(JSON.stringify(['scan-v2',file.digest,need.page,need.body])).slice(0,40)+'-');
          const row=rows.find(r=>(!need.page||r.page===need.page)&&(verified||normalized(r.body)===text));
          if(!row)continue;
          target=row.source;
          method=verified?'sha256':'text';
        }else if(need.digest)method='sha256';
        else if(need.size)method='size';
        else if(project&&labels.length===1)method='project';
        else if(need.name&&!generic.test(need.name))method='name';
        if(method)hits.set(file.name_key+'\n'+file.digest,{target,method});
      }
      if(hits.size!==1)continue;
      const [{target,method}]=hits.values();
      update.run(target,method,null,owner,need.id);
    }
  }
  function sync(){
    if(!allowed())return false;
    const end=latest.get(owner).last??0,newest=latestFile.get(owner).last??0;
    if(cursor>=end&&lastFile===newest)return true;
    const from=cursor;
    db.exec('BEGIN IMMEDIATE');
    try{
      if(!allowed()){db.exec('ROLLBACK');return false;}
      scanAndMatch(from,end,lastFile!==newest);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    cursor=end;lastFile=newest;
    return true;
  }
  function scanAndMatch(from,end,dirty){
    while(from<end){
      const rows=scan.all(owner,from,end);
      for(const row of rows){
        if(row.source_key.startsWith('document-sup-'))dirty=true;
        for(const hint of describe(row)){
          const {line,slot,kind,name,size,digest,page,project}=hint;
          insert.run(owner,row.id,line,slot,kind,name??null,size??null,digest??null,page??null,project??null);
          dirty=true;
        }
      }
      if(rows.length<100)break;
      from=rows.at(-1).id;
    }
    if(dirty)match();
  }
  return {
    sync,
    reconsider(){lastFile=-1;return sync();},
    status(linked=false,limit=12,offset=0,project=null){
      if(!sync())return {paused:true};
      if(project){
        const {resolve,moves}=fold(changes.all(owner));
        const canonical=label=>label&&resolve({key:projectKey(label),label}).key;
        const wanted=canonical(project);
        const rows=forProject.all(owner).filter(item=>{
          const file=item.target&&bySource.get(owner,item.target);
          const moved=file&&moves.get('file:'+file.name_key);
          if(moved)return canonical(moved.label)===wanted;
          if(item.project)return canonical(item.project)===wanted;
          return file&&projects(file.name,parts.all(owner,file.id)).some(p=>resolve(p).key===wanted);
        });
        const count=rows.filter(item=>item.target).length;
        return {total:rows.length,linked:count,missing:rows.length-count,
          items:rows.filter(item=>!!item.target===linked).slice(offset,offset+limit)};
      }
      const {total,linked:count}=summary.get(owner);
      return {total,linked:count,missing:total-count,items:list.all(owner,Number(linked),limit,offset)};
    },
    related(id){return sync()?related.all(owner,id,owner,id):[];},
    covered(id,line){
      const refs=related.all(owner,id,owner,id).filter(item=>item.source===id&&item.line===line);
      return refs.length>0&&refs.every(item=>item.target);
    },
    assign(id,source,turn,revision){
      if(!sync()||(policy.get(owner)?.rev??0)!==revision||!authorizedTurn.get(owner,turn))return null;
      const need=one.get(owner,id);
      if(!need||need.kind!=='attachment')return null;
      if(source===null){
        update.run(null,'removed',turn,owner,id);
        return {source:need.source,line:need.line};
      }
      const file=source?bySource.get(owner,source):lastUpload.get(owner);
      if(!file||need.digest&&need.digest!==file.digest||sensitive(file.name)||
        parts.all(owner,file.id).some(p=>sensitive(p.body)))return null;
      update.run(file.head,'manual',turn,owner,id);
      return {source:need.source,line:need.line,target:file.head};
    }
  };
}
