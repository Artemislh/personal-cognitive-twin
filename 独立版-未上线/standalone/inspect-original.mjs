// One local child per document. Only the bytes and the existing segments arrive
// on stdin. This process has neither a SQLite handle nor model credentials.
import {createHash} from 'node:crypto';
import {parseOffice} from './office-convert.mjs';
import {inspectMaterial,complexWord} from './materials.mjs';
import {imageProbe,pdfTextOptions,readPdfText} from './pdf-extract.mjs';
import {scanLocalPages} from './auto-ocr.mjs';

const abort=new AbortController();
process.once('SIGTERM',()=>abort.abort());
// Keep the result channel free of optional native renderer diagnostics.
console.log=console.warn=()=>{};

async function inspect({name,bytes,parts,digest,image}){
  const data=Buffer.from(bytes,'base64');
  if(createHash('sha256').update(data).digest('hex')!==digest)return {state:'limited'};
  const file=new File([data],name);
  const existing=parts.filter(p=>p.body.trim());
  if(/\.docx$/iu.test(name)){
    try{
      if(image||await complexWord(file))return {...await parseOffice(name,data,abort.signal,image),rich:true};
    }catch{return {state:'limited'};}
  }
  if(/\.(?:doc|xlsx?|pptx?)$/iu.test(name))
    return parseOffice(name,data,abort.signal,image);
  if(/\.(?:png|jpe?g)$/iu.test(name)&&existing.length)return {state:'complete'};
  const coveredFigures=new Set(),covered=new Set(),native=new Map();
  for(const part of existing){
    const figure=/^\[本机 OCR · Word 图 (\d+)/u.exec(part.title);
    if(figure)coveredFigures.add(Number(figure[1]));
    else if(part.title.startsWith('[本机 OCR · '))covered.add(part.page);
    else native.set(part.page,(native.get(part.page)??'')+part.body);
  }
  async function readPDF(){
    const {getDocument,OPS,AnnotationMode}=await import('./pdf.mjs');
    const task=getDocument({...pdfTextOptions(new Uint8Array(data)),maxImageSize:50000000});
    try{
      const pdf=await readPdfText(await task.promise,imageProbe(OPS,AnnotationMode));
      // Compare against the actual stored text, not only today's extraction.
      pdf.pages=pdf.pages.filter(p=>!covered.has(p.page)).map(p=>native.has(p.page)?
        {...p,text:native.get(p.page),supplement:p.supplement||native.get(p.page)!==p.text}:p);
      pdf.skipped=pdf.skipped.filter(page=>!covered.has(page));
      for(const page of pdf.skipped.filter(page=>native.has(page)))
        pdf.pages.push({page,text:native.get(page),supplement:true});
      pdf.skipped=pdf.skipped.filter(page=>!native.has(page));
      return pdf;
    }finally{await task.destroy();}
  }
  const readOCR=async(input,pages)=>{
    const ext=input.name.split('.').at(-1).toLowerCase();
    const result=await scanLocalPages(new Uint8Array(await input.arrayBuffer()),ext,pages,abort.signal);
    if(result.pages.length!==pages.length||result.pages.some((p,i)=>p.page!==pages[i]||
      typeof p.review!=='boolean'||typeof p.text!=='string'||p.text.includes('\0')))throw Error();
    return result;
  };
  let found;
  try{found=await inspectMaterial(file,{readPDF,readOCR,coveredFigures,keepWithoutText:true});}
  catch(error){
    if(/^(?:DOCX|未找到 Word|PDF 最多|提取文字超过|文件为空|无法读取 DOCX)/u.test(error.message)||
       ['InvalidPDFException','PasswordException'].includes(error.name))return {state:'limited'};
    throw error;
  }
  if(found.hints.codes.length)return {state:'sensitive'};
  const scan=found.recognition;
  if(scan?.error)return {state:scan.word&&!scan.retry?'limited':'retry'};
  const additions=[];
  for(const p of found.parts){
    if(p.review)continue;
    const page=p.wordPage??(Number(/-p(\d{3})-\d{3}$/u.exec(p.source)?.[1])||null);
    if(!p.ocrPage&&native.has(page))continue;
    additions.push({title:p.title,body:p.body,page,recognized:!!p.ocrPage});
  }
  return {state:scan?.review.length?'review':'complete',parts:additions};
}

try{
  const chunks=[];
  for await(const chunk of process.stdin)chunks.push(chunk);
  const result=await inspect(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if(!abort.signal.aborted)process.stdout.write(JSON.stringify(result));
}catch{process.exitCode=1;}
