import {getDocument,PDFWorker} from './core.mjs';
import {pdfTextOptions,readPdfText} from './extract.mjs';

export async function extractPDF(file){
  const data=new Uint8Array(await file.arrayBuffer());
  // Passing an explicit port prevents PDF.js from falling back to a parser on the Site's main page.
  const child=new Worker('/pdf/worker.mjs',{type:'module',credentials:'same-origin'});
  let task,worker,timer;
  try{
    worker=new PDFWorker({port:child});
    task=getDocument(pdfTextOptions(data,worker));
    return await Promise.race([
      task.promise.then(readPdfText),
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
