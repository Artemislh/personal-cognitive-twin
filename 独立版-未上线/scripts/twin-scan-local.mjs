// Offline-only OCR helper. No dependencies other than local executables; no network code.
import {mkdtempSync,rmSync,statSync,readFileSync,writeFileSync} from 'node:fs';
import {basename,extname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';

const MAX_FILE=8*1024*1024, MAX_PIXELS=12000000, MAX_TEXT=700000, MAX_PAGES=80, BATCH=12;
function verifiedRaster(path){
  const data=readFileSync(path);
  if(data.length<24||data.length>MAX_FILE)throw Error('PNG/JPEG 过大或格式不完整。');
  let x=0,y=0;
  if(data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&data.toString('ascii',12,16)==='IHDR'){
    x=data.readUInt32BE(16);y=data.readUInt32BE(20);
  }else if(data[0]===255&&data[1]===216){
    for(let i=2;i+9<data.length;){
      if(data[i++]!==255)break;
      while(data[i]===255)i++;
      const marker=data[i++];
      if(marker===218||marker===217)break;
      const len=data.readUInt16BE(i);
      if(len<2||i+len>data.length)break;
      if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)&&len>=8){
        y=data.readUInt16BE(i+3);x=data.readUInt16BE(i+5);break;
      }
      i+=len;
    }
  }
  if(!x||!y||x*y>MAX_PIXELS)throw Error('仅支持有效 PNG/JPEG，最多 1200 万像素。');
}
function run(name,args,timeout){
  const out=spawnSync(name,args,{shell:false,timeout,maxBuffer:1024*1024,encoding:'utf8',
    stdio:['ignore','pipe','pipe'],env:{...process.env,LC_ALL:'C'}});
  if(out.error?.code==='ENOENT')throw Error('本机未安装或无法找到 '+name+'。请先安装离线工具。');
  if(out.status!==0||out.error)throw Error(name+' 处理失败。请核对文件、语言包，或缩小页码范围。');
  return out.stdout;
}
function languageArgs(lang,dataDir){
  if(!/^[a-z_]{2,16}(?:\+[a-z_]{2,16}){0,2}$/u.test(lang))throw Error('语言包示例：eng 或 chi_sim+eng。');
  const directory=dataDir?resolve(dataDir):null;
  const args=directory?['--tessdata-dir',directory]:[];
  const support=new Set(run('tesseract',['--list-langs',...args],9000).split(/\r?\n/u));
  const missing=lang.split('+').filter(x=>!support.has(x));
  if(missing.length)throw Error('未安装本机语言包：'+missing.join('、')+'。可指定包含 .traineddata 的目录。');
  return args;
}
function boundedRead(path,bytes){
  if(statSync(path).size>bytes)throw Error('识别输出超出上限。请缩小页码范围。');
  return readFileSync(path,'utf8');
}
function estimate(tsv){
  let n=0,weak=0,sum=0;
  for(const row of tsv.split(/\r?\n/u).slice(1)){
    const cells=row.split('\t'),score=Number(cells[10]);
    if(cells[0]!=='5'||cells.length<12||!cells[11].trim()||!Number.isFinite(score)||score<0||score>100)continue;
    n++;sum+=score;if(score<60)weak++;
  }
  return n?{mean:Math.round(sum/n),words:n,weak}:null;
}
export function localScan(source,{lang='eng',range=null,dataDir=null}={}){
  const ext=extname(source).toLowerCase(), input=resolve(source),info=statSync(input);
  if(!info.isFile()||!info.size||info.size>MAX_FILE)throw Error('请选择不超过 8 MB 的普通文件。');
  const dataArgs=languageArgs(lang,dataDir);
  if(!['.pdf','.png','.jpg','.jpeg'].includes(ext))throw Error('仅支持未加密 PDF、PNG 或 JPEG。');
  let total=1,first=1,last=1;
  if(ext==='.pdf'){
    const metadata=run('pdfinfo',[input],9000);
    if(!/^Encrypted:\s+no\b/mu.test(metadata))throw Error('仅支持未加密 PDF。');
    total=Number(/^Pages:\s+(\d+)\s*$/mu.exec(metadata)?.[1]);
    if(!Number.isSafeInteger(total)||total<1||total>MAX_PAGES)throw Error('PDF 最多 80 页，请先分卷。');
    last=Math.min(BATCH,total);
    if(range){
      const m=/^(\d{1,2})(?:-(\d{1,2}))?$/u.exec(range);
      if(!m)throw Error('页码格式为 1 或 1-5。');
      first=+m[1];last=+(m[2]??m[1]);
      if(first<1||last<first||last>total||last-first+1>BATCH)throw Error('页码超出范围，单轮最多 12 页。');
    }
  }else{
    if(range)throw Error('仅 PDF 支持指定页码。');
    verifiedRaster(input);
  }
  const inputDigest=()=>{
    if(statSync(input).size>MAX_FILE)throw Error('原文件超出上限。');
    return createHash('sha256').update(readFileSync(input)).digest('hex');
  };
  const originalSha256=inputDigest(),pages=[],deadline=Date.now()+160000;
  let dir;
  try{
    dir=mkdtempSync(join(tmpdir(),'twin-local-ocr-'));
    let chars=0;
    for(let page=first;page<=last;page++){
      if(Date.now()>deadline)throw Error('本机处理超时，请减少页数。');
      let image=input;
      if(ext==='.pdf'){
        const prefix=join(dir,'page');
        run('pdftoppm',['-f',String(page),'-l',String(page),'-singlefile','-scale-to','1900','-png',input,prefix],18000);
        image=prefix+'.png';verifiedRaster(image);
      }
      const base=join(dir,'recognized');
      run('tesseract',[image,base,...dataArgs,'-l',lang,'--psm','3','-c','tessedit_create_txt=1','-c','tessedit_create_tsv=1'],22000);
      const text=boundedRead(base+'.txt',1024*1024), confidence=estimate(boundedRead(base+'.tsv',4*1024*1024));
      for(const f of [base+'.txt',base+'.tsv',...(ext==='.pdf'?[image]:[])])rmSync(f,{force:true});
      if((chars+=text.length)>MAX_TEXT)throw Error('识别文字太多，请减少页数。');
      pages.push({page,text,confidence});
    }
  }finally{if(dir)rmSync(dir,{force:true,recursive:true});}
  if(originalSha256!==inputDigest())throw Error('原文件在识别期间发生变化，未生成结果。');
  return {format:'twin-scan-text-v2',method:'local-tesseract',language:lang,originalSha256,sourceName:basename(input),pageCount:total,pages};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const args=process.argv.slice(2),check=args[0]==='--check';
    const [input,output,...tail]=args,flags=check?args.slice(1):tail;
    if(!check&&(!input||!output||!output.endsWith('.twin-scan.json')))throw Error('用法：node twin-scan-local.mjs 扫描件.pdf 识别结果.twin-scan.json [--lang=chi_sim+eng] [--pages=1-5]');
    const opts={};
    for(const key of flags){
      if(key.startsWith('--lang='))opts.lang=key.slice(7);
      else if(!check&&key==='--keep-empty')opts.keepEmpty=true;
      else if(!check&&key.startsWith('--pages='))opts.range=key.slice(8);
      else if(key.startsWith('--tessdata-dir='))opts.dataDir=key.slice(15);
      else throw Error('不支持这个参数。');
    }
    if(check){
      languageArgs(opts.lang??'eng',opts.dataDir??null);
      process.stdout.write('本机 OCR 语言可用；未读取任何扫描件。\n');
    }else{
      const parsed=localScan(input,opts);
      if(!opts.keepEmpty&&!parsed.pages.some(x=>x.text.trim()))throw Error('所选页未能识别出文字。请换更清晰的扫描件。');
      writeFileSync(output,JSON.stringify(parsed,null,2),{flag:'wx',mode:0o600});
      process.stdout.write('已在本机生成 '+parsed.pages.length+' 页的核对文字；未上传任何文件。\n');
    }
  }catch(e){process.stderr.write((e.code==='EEXIST'?'目标已存在，不会覆盖。':e.code==='ENOENT'?'找不到输入或输出目录。':e.message)+'\n');process.exitCode=1;}
}
