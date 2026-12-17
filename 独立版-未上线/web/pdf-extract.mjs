// Text layer only: no rendering, PDF actions, annotation access, or file links.
const PDF_PAGES=80,PDF_MAX_CHARS=700000,PDF_MAX_ITEMS=180000;
export function pdfTextOptions(data,worker){
  return {data,worker,disableAutoFetch:true,disableRange:true,disableStream:true,
    useWorkerFetch:false,useWasm:false,isEvalSupported:false,disableFontFace:true,
    useSystemFonts:false,enableXfa:false,disableNormalization:true,stopAtErrors:true,
    verbosity:0};
}
export async function readPdfText(doc){
  const total=doc.numPages;
  if(!Number.isSafeInteger(total)||total<1||total>PDF_PAGES)throw Error('PDF 最多处理 80 页，请先分卷。');
  const pages=[],skipped=[];
  let chars=0,count=0;
  for(let page=1;page<=total;page++){
    const p=await doc.getPage(page), reader=p.streamTextContent({includeMarkedContent:false,disableNormalization:true}).getReader();
    const lines=[];let ended=true;
    try{
      for(;;){
        const {value,done}=await reader.read();if(done)break;
        for(const item of value.items??[]){
          if(++count>PDF_MAX_ITEMS)throw Error('PDF 文字项目过多，请先分卷。');
          if(typeof item.str!=='string')continue;
          chars+=item.str.length+2;
          if(chars>PDF_MAX_CHARS)throw Error('PDF 提取文字太多，请先分卷。');
          if(!ended&&item.str&&!/^\s/u.test(item.str))lines.push(' ');
          lines.push(item.str);
          if(item.hasEOL)lines.push('\n');
          ended=!!item.hasEOL||/\s$/u.test(item.str);
        }
      }
    }finally{
      await reader.cancel().catch(()=>{});
      reader.releaseLock();
      p.cleanup();
    }
    const text=lines.join('').replace(/[ \t]+\n/gu,'\n').trim();
    if(text)pages.push({page,text});else skipped.push(page);
  }
  return {total,pages,skipped};
}
