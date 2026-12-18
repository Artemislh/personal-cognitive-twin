// Extract text without rendering. In personal mode also check for image operators, excluding annotations.
const PDF_PAGES=80,PDF_MAX_CHARS=700000,PDF_MAX_ITEMS=180000;
export function pdfTextOptions(data,worker){
  return {data,worker,disableAutoFetch:true,disableRange:true,disableStream:true,
    useWorkerFetch:false,useWasm:false,isEvalSupported:false,disableFontFace:true,
    useSystemFonts:false,enableXfa:false,disableNormalization:true,stopAtErrors:true,
    verbosity:0};
}
export async function readPdfText(doc,hasImages){
  const total=doc.numPages;
  if(!Number.isSafeInteger(total)||total<1||total>PDF_PAGES)throw Error('PDF 最多处理 80 页，请先分卷。');
  const pages=[],skipped=[];
  let chars=0,count=0;
  for(let page=1;page<=total;page++){
    const p=await doc.getPage(page), reader=p.streamTextContent({includeMarkedContent:false,disableNormalization:true}).getReader();
    const lines=[];let ended=true,interior=false;
    try{
      for(;;){
        const {value,done}=await reader.read();if(done)break;
        for(const item of value.items??[]){
          if(++count>PDF_MAX_ITEMS)throw Error('PDF 文字项目过多，请先分卷。');
          if(typeof item.str!=='string')continue;
          if(hasImages&&item.str.trim()){
            const [,y0,,y1]=p.view;
            const y=(item.transform[5]-y0)/(y1-y0);
            if(y>0.13&&y<0.87)interior=true;
          }
          chars+=item.str.length+2;
          if(chars>PDF_MAX_CHARS)throw Error('PDF 提取文字太多，请先分卷。');
          if(!ended&&item.str&&!/^\s/u.test(item.str))lines.push(' ');
          lines.push(item.str);
          if(item.hasEOL)lines.push('\n');
          ended=!!item.hasEOL||/\s$/u.test(item.str);
        }
      }
      const text=lines.join('').replace(/[ \t]+\n/gu,'\n').trim();
      if(!text){skipped.push(page);continue;}
      let supplement=false;
      if(hasImages){
        supplement=!interior||text.replace(/\s/gu,'').length<=64;
        // A failed image probe cannot disqualify a page with readable text.
        if(!supplement)try{supplement=await hasImages(p);}catch{supplement=true;}
      }
      pages.push({page,text,...(supplement?{supplement:true}:{})});
    }finally{
      await reader.cancel().catch(()=>{});
      reader.releaseLock();
      p.cleanup();
    }
  }
  return {total,pages,skipped};
}

export function imageProbe(OPS,AnnotationMode){
  const imageOps=new Set([OPS.paintImageXObject,OPS.paintInlineImageXObject,OPS.paintImageMaskXObject,
    OPS.paintImageXObjectRepeat,OPS.paintImageMaskXObjectRepeat,OPS.paintImageMaskXObjectGroup,OPS.paintInlineImageXObjectGroup]);
  return async page=>{
    const {fnArray}=await page.getOperatorList({annotationMode:AnnotationMode.DISABLE});
    return fnArray.some(op=>imageOps.has(op));
  }
}
