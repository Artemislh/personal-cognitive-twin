// The hosted worker has no binary store. Personal queries share the same version gate.
function activeOriginalNote(alias){
  return `NOT EXISTS(SELECT 1 FROM original_file_needs g WHERE g.owner=${alias}.owner
    AND g.source=${alias}.id AND g.kind='document' AND g.target IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM original_file_segments seg
    JOIN original_file_revisions pinned ON pinned.owner=seg.owner AND pinned.id=seg.revision
    JOIN original_file_revisions newer ON newer.owner=pinned.owner AND newer.name_key=pinned.name_key AND newer.rev>pinned.rev
    WHERE seg.owner=${alias}.owner AND seg.source=${alias}.id)`;
}
function originalRevisionOf(alias){
  return `COALESCE((SELECT pinned.rev FROM original_file_segments seg
    JOIN original_file_revisions pinned ON pinned.owner=seg.owner AND pinned.id=seg.revision
    WHERE seg.owner=${alias}.owner AND seg.source=${alias}.id),${alias}.rev)`;
}

const FILE_UPLOAD='/api/documents/original';
const FILE_PART_MAX=180;
async function ensureUnmanagedNote(db,owner,key){
  if(typeof key!=='string'||!key.trim().toLowerCase().startsWith('document-'))return;
  if(await db.prepare('SELECT 1 FROM note_versions n JOIN original_file_segments s ON s.source=n.id AND s.owner=n.owner WHERE n.owner=? AND n.source_key=?')
    .bind(owner,norm(key)).first())fail('请重新导入文件以生成新版。已有原文件及对应证据不能原地更改。',409);
}

async function readOriginalForm(request){
  if(request.headers.get(SCOPE)!=='1')fail('无效的提交来源。',403);
  const origin=request.headers.get('Origin');
  if(request.headers.get('Sec-Fetch-Site')==='cross-site'||origin&&origin!==new URL(request.url).origin)fail('拒绝跨站提交。',403);
  if(!/^multipart\/form-data;/iu.test(request.headers.get('Content-Type')??''))fail('请选择待导入的文件。',415);
  let form,data;
  try{
    form=await request.formData();
    data=JSON.parse(form.get('document'));
  }catch{fail('文件或提取文字格式无效。');}
  const file=form.get('file'),extra=[...form.keys()];
  if(extra.length!==2||new Set(extra).size!==2||!(file instanceof File)||!data)fail('文件格式无效。');
  return {file,data};
}

const originalImage=ext=>['png','jpg','jpeg'].includes(ext);
function checkImageSignature(bytes,ext){
  if(ext==='png'?[137,80,78,71,13,10,26,10].some((v,i)=>bytes[i]!==v):
    bytes[0]!==255||bytes[1]!==216||bytes[2]!==255)fail('图片内容与扩展名不符。');
}

function validScanFlags(page){
  if(page.uncertain===undefined)return true;
  if(!Array.isArray(page.uncertain)||!!page.uncertain.length!==page.review)return false;
  const count=lines(page.text).length;
  return page.uncertain.every((line,i)=>Number.isSafeInteger(line)&&line>=0&&line<count&&
    (!i||line>page.uncertain[i-1]));
}

// Previews are ephemeral. Only the normal versioned import may write to SQLite.
async function originalOfficePreview(request,env){
  const {file}=await readOriginalForm(request);
  const name=file.name.trim();
  if(name.length>115||/[\\/\p{Cc}\p{Cf}]/u.test(name)||!/\.(docx?|xlsx?|pptx?)$/iu.test(name)||!file.size||file.size>8388608)
    fail('请选择有效的 Office 文件。');
  const result=await env.TWIN_OFFICE(name,new Uint8Array(await file.arrayBuffer()),true);
  return json(result);
}

async function originalFileOCR(request,env){
  const {file,data}=await readOriginalForm(request);
  const ext=/\.([a-z]+)$/iu.exec(file.name)?.[1].toLowerCase(),pages=data.pages;
  if(!file.size||file.size>8*1024*1024||!(ext==='pdf'||originalImage(ext))||
    !Array.isArray(pages)||!pages.length||pages.length>80||pages.some((page,i)=>
      !Number.isInteger(page)||page<1||page>(ext==='pdf'?80:1)||i>0&&page<=pages[i-1]))
    fail('请选择有效图片或 PDF 扫描页。');
  const bytes=new Uint8Array(await file.arrayBuffer());
  if(originalImage(ext))checkImageSignature(bytes,ext);
  else if(!new TextDecoder().decode(bytes.slice(0,1024)).includes('%PDF-'))fail('PDF 文件格式无效。');
  let result;
  try{result=await env.TWIN_LOCAL_OCR(bytes,ext,pages);}
  catch{fail('本机识别未完成，请检查识别工具、图片大小或文件格式。',503);}
  let length=0;
  if(!Array.isArray(result?.pages)||result.pages.length!==pages.length||result.pages.some((p,i)=>
    p?.page!==pages[i]||typeof p.text!=='string'||p.text.includes('\0')||typeof p.review!=='boolean'||
    !validScanFlags(p)||(length+=p.text.length)>700000))fail('识别页码或文字无效，请分卷重试。',502);
  return json(result);
}

async function originalFileUpload(request,env,owner){
  const {file,data}=await readOriginalForm(request);
  if(data.confirm!==true||data.basedOn!==undefined&&(!Number.isSafeInteger(data.basedOn)||data.basedOn<1)||
    typeof data.id!=='string'||!chatIT.test(data.id)||!Array.isArray(data.parts)||data.parts.length>FILE_PART_MAX)
    fail('文件或提取文字格式无效。');
  const name=file.name.trim();
  const ext=/\.([a-z0-9]+)$/iu.exec(name)?.[1].toLowerCase();
  const pdf=ext==='pdf', docx=ext==='docx', image=originalImage(ext);
  const office=docx&&data.office===true||/^(?:doc|xlsx?|pptx?)$/u.test(ext);
  const textual=/^(?:txt|text|md|markdown|log|csv|json|java|js|ts|py|sql|html|htm)$/u.test(ext??'');
  if(!name||name.length>115||/[\\/\p{Cc}\p{Cf}]/u.test(name)||!(textual||pdf||docx||image||office)||file.size<1||
     file.size>(docx?4:pdf||image||office?8:1)*1024*1024)fail('原文件格式或大小超出导入范围。');
  const seen=new Set();
  let length=0;
  const parts=data.parts.map(part=>{
    if(!part||typeof part.title!=='string'||part.title.trim().length<1||part.title.length>120||
      typeof part.body!=='string'||part.body.length<1||part.body.length>MAX_BODY||
      !Number.isSafeInteger(part.position)||part.position<1||part.position>FILE_PART_MAX||seen.has(part.position)||
      image&&part.page!==1||!image&&part.page!==null&&((!pdf&&!docx)||!Number.isSafeInteger(part.page)||part.page<1||part.page>3000))
      fail('文件的文字段落或页码无效。');
    seen.add(part.position);
    length+=part.body.length;
    const figure=docx&&/^\[本机 OCR · Word 图 ([1-9]\d?)(?: · 第 (\d+) 页)?\] /u.exec(part.title);
    if(docx&&(part.recognized===true||part.page!==null)&&
      (!figure||Number(figure[1])>80||(Number(figure[2])||null)!==part.page||part.recognized!==true))
      fail('Word 插图位置无效。');
    const recognized=part.recognized===true&&(docx||((pdf||image)&&!!part.page));
    return {title:part.title,body:part.body,page:part.page,position:part.position,recognized,
      corrected:recognized&&part.corrected===true};
  }).sort((a,b)=>a.position-b.position);
  if(length>1_000_000||(office?parts.length>0:!parts.length&&!pdf&&!docx&&!image))fail('提取文字超出单文件限制或为空。');
  const bytes=new Uint8Array(await file.arrayBuffer());
  if(image)checkImageSignature(bytes,ext);
  let officeState;
  if(office){
    const magic=ext.endsWith('x')?[80,75,3,4]:[208,207,17,224,161,177,26,225];
    if(!magic.every((byte,i)=>bytes[i]===byte))fail('Office 附件格式与扩展名不符。');
    const parsed=await env.TWIN_OFFICE?.(name,bytes);
    officeState=parsed?.state;
    if(parsed?.parts)parts.push(...parsed.parts);
  }
  if(data.allowSensitive!==true&&(personalSensitive(name)||personalSensitive(parts.map(p=>[p.sheet,p.visual?.label,p.body,...(p.cells??[]).flatMap(c=>[c.formula,c.calc?.result,...Object.values(c.calc?.names??{})])].filter(Boolean).join('\n')).join('\n'))||
    textual&&personalSensitive(new TextDecoder().decode(bytes))))fail('资料疑似含凭证，请先核对并单独确认。',409);
  if(!parts.length)parts.push({title:name,body:' ',page:null});
  const directory=await projectDirectory(env.DB,owner);
  const modifiedAt=Number.isSafeInteger(data.lastModified)&&data.lastModified>0&&data.lastModified<8640000000000000?
    new Date(data.lastModified).toISOString():null;
  const result=env.TWIN_ORIGINAL_FILES.save(owner,{name,bytes,modifiedAt,basedOn:data.basedOn,requestId:data.id.toLowerCase(),parts},directory);
  const checked=(office||data.checked===true)&&parts.some(p=>p.body.trim());
  if(checked)env.TWIN_ORIGINAL_FILES.markChecked?.(owner,result.id,officeState);
  if(!checked||officeState==='retry')env.TWIN_FILE_CHECKS?.wake();
  env.TWIN_FILE_LINKS?.sync();
  if(directory.events.length||env.TWIN_FILE_LINKS)
    result.projects=env.TWIN_ORIGINAL_FILES.info(owner,result.id,await projectDirectory(env.DB,owner)).projects;
  await refreshOriginalNotes(env,owner,result);
  return json(result,result.unchanged?200:201);
}

export {personalSensitive};
export async function refreshOriginalNotes(env,owner,result){
  if(result.filled)env.TWIN_FILE_LINKS?.reconsider();
  else env.TWIN_FILE_LINKS?.sync();
  if(result.unchanged)return;
  env.TWIN_WAKE_PERSONAL_VECTOR?.();
  env.TWIN_WAKE_PERSONAL_MEMORY?.();
  // A project heading can first appear on a later PDF page or text segment.
  for(const source of new Set([result.id,...(result.projectSources??[])]))
    await refreshPersonalProjectSource(env,owner,source).catch(()=>tally(env.DB,owner,'system.error'));
}
async function originalFileRoute(request,env,owner,url,source,action){
  const store=env.TWIN_ORIGINAL_FILES;
  if(action==='figure'&&request.method==='GET'&&env.TWIN_OFFICE){
    const image=store.image(owner,source);
    if(!image)fail('此来源没有可预览的图片。',404);
    const bytes=await env.TWIN_OFFICE(image.name,image.bytes,image.digest);
    if(!bytes||store.image(owner,source)?.digest!==image.digest)fail('无法核对原图，请下载这一版的原文件。',404);
    return new Response(bytes,{headers:{...HEADERS,'Content-Type':'application/octet-stream','Cache-Control':'no-store'}});
  }
  if(action==='download'&&request.method==='GET'){
    const file=store.download(owner,source);
    if(!file)fail('该版本的原文件不可用。',404);
    const safeName=encodeURIComponent(file.name).replace(/['()*]/gu,c=>'%'+c.charCodeAt(0).toString(16));
    return new Response(file.bytes,{headers:{...HEADERS,'Content-Type':'application/octet-stream',
      'Content-Disposition':"attachment; filename*=UTF-8''"+safeName}});
  }
  if(action==='versions'&&request.method==='GET'){
    const cursor=url.searchParams.get('before');
    const before=cursor===null?Number.MAX_SAFE_INTEGER:Number(cursor);
    if(!Number.isSafeInteger(before)||before<1)fail('版本页码无效。');
    const result=store.versions(owner,source,before,await projectDirectory(env.DB,owner));
    if(!result)fail('找不到文件版本。',404);
    if((await governance(env.DB,owner)).enabled){
      const times=await revisionTimings(env.DB,owner,result.versions.map(v=>v.source));
      result.versions=result.versions.map(version=>{
        const timing=times.get(version.source);
        return {...version,change:timing?.change,modifiedAt:timing?.modifiedAt,conflict:timing?.conflict};
      });
    }
    return json(result);
  }
  if(action==='activate'&&request.method==='POST'){
    const p=await getInput(request);
    if(p.confirm!==true||typeof p.id!=='string'||!chatIT.test(p.id)||
      !Number.isSafeInteger(p.expected)||p.expected<1)fail('请选择版本并确认。');
    const result=store.activate(owner,source,p.id.toLowerCase(),p.expected);
    if(!result)fail('找不到文件版本。',404);
    env.TWIN_FILE_CHECKS?.wake();
    result.projects=store.info(owner,result.id,await projectDirectory(env.DB,owner)).projects;
    await refreshOriginalNotes(env,owner,result);
    return json(result,result.unchanged?200:201);
  }
  fail('找不到文件操作。',404);
}
