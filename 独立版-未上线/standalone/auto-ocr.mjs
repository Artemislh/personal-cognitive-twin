import {spawn} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const helper=name=>fileURLToPath(new URL(name,import.meta.url));
const mac=process.platform==='darwin';

// Keep the recognition process outside the server's DB queue. No command strings,
// caller-supplied paths, or inherited model/search credentials.
function invoke(program,args,bytes,timeout,signal){
  return new Promise((resolve,reject)=>{
    const child=spawn(program,args,{stdio:['pipe','pipe','ignore'],timeout,signal,killSignal:'SIGKILL',
      env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:tmpdir(),LANG:'en_US.UTF-8'}});
    const output=[];
    let size=0;
    child.on('error',reject);
    child.stdin.on('error',()=>{}); // Child exit reports an early close of the input pipe.
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if(size>4500000)child.kill('SIGKILL');
      else output.push(chunk);
    });
    child.on('close',code=>code===0&&size<=4500000?resolve(Buffer.concat(output).toString('utf8')):reject(Error('OCR unavailable')));
    child.stdin.end(bytes);
  });
}

async function tesseract(bytes,ext,pages,signal){
  const dir=await mkdtemp(join(tmpdir(),'twin-scan-'));
  try{
    const input=join(dir,'input.'+ext);
    await writeFile(input,bytes,{mode:0o600});
    const result=[],deadline=Date.now()+180000;
    const lang=process.env.TWIN_OCR_LANG||'chi_sim+eng';
    if(!/^[a-z_]{2,16}(?:\+[a-z_]{2,16}){0,2}$/u.test(lang))throw Error('Language unavailable');
    for(let i=0;i<pages.length;){
      const start=pages[i++];
      while(i<pages.length&&pages[i]===pages[i-1]+1&&pages[i]-start<12)i++;
      const output=join(dir,start+'.twin-scan.json'),range=start+'-'+pages[i-1];
      const remaining=deadline-Date.now();
      if(remaining<1)throw Error('Timeout');
      await invoke(process.execPath,[helper('twin-scan-local.mjs'),input,output,'--lang='+lang,'--keep-empty',
        ...(ext==='pdf'?['--pages='+range]:[])],undefined,remaining,signal);
      for(const {page,text,confidence:c} of JSON.parse(await readFile(output,'utf8')).pages)
        result.push({page,text,review:!c||c.mean<75||c.weak/c.words>=0.25});
    }
    return result;
  }finally{await rm(dir,{recursive:true,force:true});}
}

export async function scanLocalPages(bytes,ext,pages,signal){
  if(mac&&!process.env.TWIN_OCR_LANG){
    const output=await invoke('/usr/bin/swift',[helper('vision-ocr.swift'),ext,pages.join(',')],bytes,180000,signal);
    return {engine:'Apple Vision',pages:JSON.parse(output)};
  }
  return {engine:'Tesseract',pages:await tesseract(bytes,ext,pages,signal)};
}
