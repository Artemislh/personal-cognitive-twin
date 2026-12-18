import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,writeFile,stat,rm,mkdir} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {embeddedPayload} from './embedded.mjs';
import {packageType,officeFigures,findOfficeImage,readOfficeXml,officeSegments,wordBodyPages,wordLayout} from './materials.mjs';
import {pdfTextOptions,readPdfText} from './pdf-extract.mjs';

import {scanLocalPages} from './auto-ocr.mjs';

const run=promisify(execFile);
function executable(){
  if(process.env.TWIN_SOFFICE)return process.env.TWIN_SOFFICE;
  const paths=['/Applications/LibreOffice.app/Contents/MacOS/soffice',
    join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/native/libreoffice-headless/libreoffice/LibreOfficeDev.app/Contents/MacOS/soffice')];
  return paths.find(p=>existsSync(p))||'soffice';
}
// A separate profile per conversion avoids forwarding commands to the user's GUI.
const policy=`<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">
<prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
</item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop><prop oor:name="Field" oor:op="fuse"><value>false</value></prop></item>
</oor:items>`;
async function convert(bytes,ext,signal,target){
  const dir=await mkdtemp(join(tmpdir(),'twin-office-'));
  try{
    const profile=join(dir,'profile'),input=join(dir,'input.'+ext),format=target??{xls:'xlsx',ppt:'pptx',doc:'pdf'}[ext];
    await mkdir(join(profile,'user'),{recursive:true});
    await writeFile(join(profile,'user','registrymodifications.xcu'),policy);
    await writeFile(input,bytes,{mode:0o600});
    const fonts=join(dir,'fonts.conf');
    if(process.platform==='darwin')await writeFile(fonts,'<fontconfig><dir>/System/Library/Fonts</dir><dir>/Library/Fonts</dir><cachedir prefix="xdg">fontconfig</cachedir></fontconfig>');
    await run(executable(),['-env:UserInstallation='+pathToFileURL(profile).href,'--headless','--nologo',
      '--nodefault','--nofirststartwizard','--norestore','--convert-to',format,'--outdir',dir,input],
      {cwd:dir,signal,timeout:60000,killSignal:'SIGKILL',maxBuffer:65536,
        env:{...(process.platform==='darwin'?{FONTCONFIG_FILE:fonts}:{}),HOME:dir,TMPDIR:dir,PATH:process.env.PATH,LANG:'en_US.UTF-8',SAL_DISABLE_OPENCL:'1'}})
      .catch(error=>{if(['ENOENT','EACCES'].includes(error.code))error.unavailable=true;throw error;});
    const path=join(dir,'input.'+format);
    if((await stat(path)).size>32*1024*1024)throw Error();
    return await readFile(path);
  }finally{await rm(dir,{recursive:true,force:true});}
}

// Only a recognized, referenced payload is decoded, at one level. Nested
// documents cannot cause another round of package traversal or OLE activation.
async function readEmbedded(input,signal){
  let {type,bytes}=embeddedPayload(input);
  const legacy=type==='xls';
  if(['xls','ppt','doc'].includes(type)){
    bytes=await convert(bytes,type,signal,type+'x');
    type='zip';
  }
  if(type==='zip'){
    const file=new File([bytes],'embedded');
    type=await packageType(file);
    if(type==='docx'){
      const pages=await wordBodyPages(file);
      return pages.map((body,i)=>({body,page:pages.length>1?i+1:null})).filter(p=>p.body.trim());
    }
    const parts=await readOfficeXml(file,type==='xlsx');
    if(legacy)markConverted(parts);
    return parts;
  }
  if(type==='pdf'){
    const {getDocument}=await import('./pdf.mjs');
    const task=getDocument(pdfTextOptions(new Uint8Array(bytes)));
    try{
      const pdf=await readPdfText(await task.promise);
      const result=pdf.pages.map(p=>({body:p.text,page:p.page}));
      if(pdf.skipped.length){
        const scan=await scanLocalPages(bytes,'pdf',pdf.skipped,signal);
        for(const p of scan.pages)if(!p.review&&p.text.trim())result.push({body:p.text,page:p.page});
      }
      return result.sort((a,b)=>a.page-b.page);
    }finally{await task.destroy();}
  }
  const [reading]=(await scanLocalPages(bytes,type,[1],signal)).pages;
  return reading.review||!reading.text.trim()?[]:[{body:reading.text,page:null}];
}

function markConverted(parts){
  // Calc may update saved results when converting BIFF. Never present a
  // result from the conversion as a verified original workbook cache.
  for(const p of parts)for(const c of p.cells??[])if(c.formula)c.converted=true;
}

export async function parseOffice(name,data,signal,image){
  const ext=name.split('.').at(-1).toLowerCase();
  try{
    const modern=ext.endsWith('x');
    if(!data.length||data.length>8388608||data.subarray(0,modern?4:8).toString('hex')!==
      (modern?'504b0304':'d0cf11e0a1b11ae1'))return {state:'limited'};
    const targets=[];
    const converted=modern?data:await convert(data,ext,signal,ext==='doc'?'docx':undefined);
    const file=new File([converted],name);
    const render=async(bytes,type)=>{
      const png=await convert(bytes,type,signal,'png');
      if(png.length>8388608||png.toString('hex',0,8)!=='89504e470d0a1a0a'||
        png.readUInt32BE(16)*png.readUInt32BE(20)>50000000)throw Error();
      return png;
    };
    if(image){
      const bytes=await findOfficeImage(file,image,render);
      return bytes?{image:Buffer.from(bytes).toString('base64')}:{state:'limited'};
    }
    let parts;
    if(ext==='docx'){
      const word=await wordBodyPages(file,targets),output=officeSegments(name,'Word 分页标记');
      targets[0].sections=word.length>1?word:null;
      for(const [i,text] of word.entries()){
        const emit=output.section(word.length>1?i+1:null);
        for(const line of text.split('\n'))emit(line.trim());
      }
      parts=output.parts;
    }else if(ext==='doc'){
      const word=await wordBodyPages(file,targets);
      const output=officeSegments(name,'Word 排版');
      let sections=null;
      try{
        const bytes=await convert(data,ext,signal,'pdf');
        const {getDocument}=await import('./pdf.mjs');
        const task=getDocument(pdfTextOptions(new Uint8Array(bytes)));
        try{sections=wordLayout(word,await readPdfText(await task.promise));}
        finally{await task.destroy();}
      }catch(error){
        // A layout failure (e.g. more than 80 pages) need not discard body text.
        if(signal.aborted)throw error;
      }
      for(const [index,text] of (sections??[word.join('\n')]).entries()){
        const emit=output.section(sections?index+1:null);
        for(const line of text.split('\n'))emit(line.trim());
      }
      targets[0].sections=sections;
      parts=output.parts;
    }else{
      parts=await readOfficeXml(file,ext.startsWith('xls'),targets);
    }
    const figures=await officeFigures(file,targets,parts,async(bytes,type)=>{
      if(signal.aborted)throw Error();
      const result=await scanLocalPages(bytes,type,[1],signal);
      return result.pages[0];
    },{render,embed:bytes=>readEmbedded(bytes,signal)});
    if(!parts.length&&!figures.parts.length&&figures.state!=='complete')return {state:figures.state};
    const combined=parts.concat(figures.parts);
    if(!modern)markConverted(combined);
    // Keep the original formula and result before optional worked steps on
    // very large sheets. Never discard the text just to retain explanations.
    if(Buffer.byteLength(JSON.stringify(combined))>6400000){
      for(const p of combined)for(const c of p.cells??[])if(c.calc)delete c.calc.steps;
    }
    // Leave room for metadata and JSON escaping in the bounded child pipe.
    if(!combined.length||Buffer.byteLength(JSON.stringify(parts))>6400000)return {state:'limited'};
    if(Buffer.byteLength(JSON.stringify(combined))>6400000)return {state:'review',parts};
    return {state:figures.state,parts:combined};
  }catch(error){return {state:error.unavailable?'retry':'limited'};}
}
