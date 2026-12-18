import {getDocument,PDFWorker,AnnotationMode,OPS} from './core.mjs';
import {pdfTextOptions,readPdfText,imageProbe} from './extract.mjs';

const hasImages=imageProbe(OPS,AnnotationMode);

export function extractPDF(file,checkImages=false){
  return withPdf(file,doc=>readPdfText(doc,checkImages?hasImages:null));
}

// Paint a single authenticated revision, without enabling a viewer, links or annotations.
export function previewPdfPage(file,number){
  return withPdf(file,async doc=>{
    const page=await doc.getPage(number);
    const {width,height}=page.getViewport({scale:1});
    if(!Number.isFinite(width+height)||Math.min(width,height)<1)throw Error();
    const viewport=page.getViewport({scale:1800/Math.max(width,height)});
    const canvas=document.createElement('canvas');
    canvas.width=Math.ceil(viewport.width);
    canvas.height=Math.ceil(viewport.height);
    await page.render({canvas,viewport,annotationMode:AnnotationMode.DISABLE}).promise;
    return canvas;
  },true);
}

async function withPdf(file,run,preview=false){
  const data=new Uint8Array(await file.arrayBuffer());
  // Passing an explicit port prevents PDF.js from falling back to a parser on the Site's main page.
  const child=new Worker('/pdf/worker.mjs',{type:'module',credentials:'same-origin'});
  let task,worker,timer;
  try{
    worker=new PDFWorker({port:child});
    task=getDocument({...pdfTextOptions(data,worker),maxImageSize:50000000,useSystemFonts:preview});
    return await Promise.race([
      task.promise.then(run),
      new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('PDF 在本机提取超时，可尝试分卷。')),35000);
        child.addEventListener('error',()=>reject(Error('浏览器无法启动隔离 PDF 解析。')),{once:true});
      })
    ]);
  }catch(e){
    if(e?.name==='PasswordException')throw Error('暂不导入加密 PDF，请先另存未加密副本。');
    if(/^PDF |^浏览器/u.test(e?.message??''))throw e;
    throw Error('无法从这份 PDF 安全提取文字。');
  }finally{
    clearTimeout(timer);child.terminate();worker?.destroy();if(task)void task.destroy().catch(()=>{});
  }
}
