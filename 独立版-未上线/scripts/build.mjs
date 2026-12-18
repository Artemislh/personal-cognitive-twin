import {build} from 'esbuild';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {rm, mkdir, mkdtemp, cp, readFile, writeFile} from 'node:fs/promises';
await rm('dist',{force:true,recursive:true});
await mkdir('dist/server',{recursive:true});
// Local builds do not need a deployment binding.
const hostingConfig=await readFile('.openai/hosting.json').catch(error=>{
  if(error.code==='ENOENT')return null;
  throw error;
});
if(hostingConfig!==null){
  await mkdir('dist/.openai',{recursive:true});
  await writeFile('dist/.openai/hosting.json',hostingConfig);
}
await cp('drizzle','dist/drizzle',{recursive:true});
const assets={};
assets['twin-scan-local.mjs']=await readFile('scripts/twin-scan-local.mjs','utf8');
for(const name of ['scoped-knowledge.html','scoped-knowledge.css','scoped-knowledge.mjs','scoped-viewer.html','scoped-viewer.mjs'])assets[name]=await readFile('web/'+name,'utf8');
for(const name of ['index.html','style.css','ui.js','archive.js','archive-format.mjs','archive-copy-format.mjs','local-dialogue.mjs','local-check.mjs','context.mjs','local-session.mjs','pdf-text.mjs','pdf-extract.mjs','wiki.html','wiki.css','wiki.mjs','personal-projects.mjs','extract.html','extract.mjs','material-admin.html','material-admin.mjs','rep-integrations.html','rep-integrations.css','rep-integrations.mjs','private-objects.html','private-objects.mjs'])assets[name]=await readFile('web/'+name,'utf8');
for(const name of ['personal-space.mjs','personal-space-format.mjs','model-control.mjs','model-catalog.mjs'])assets[name]=await readFile('web/'+name,'utf8');
assets['index.html']=assets['index.html'].replace('</body>','<script type="module" src="/personal-space.mjs"></script><script type="module" src="/model-control.mjs"></script><script type="module" src="/model-catalog.mjs"></script></body>');
assets['local-weights.mjs']=await readFile('experiments/browser-local/local-weights.mjs','utf8');
const require=createRequire(import.meta.url);
assets['pdf-core.mjs']=await readFile(require.resolve('pdfjs-dist/build/pdf.min.mjs'),'utf8');
assets['pdf-worker.mjs']=await readFile(require.resolve('pdfjs-dist/build/pdf.worker.min.mjs'),'utf8');
const cpuRuntime=await readFile(require.resolve('@wllama/wllama/esm/index.min.js'));
if(createHash('sha256').update(cpuRuntime).digest('hex')!=='f022676cfcef2f631c86746f0dc5ba422f33cdc3f734286d6d23b492f904e5bf')
  throw Error('Unexpected Wllama runtime checksum.');
async function bundle(entry,format='iife'){
  const result=await build({entryPoints:[entry],bundle:true,format,target:'chrome123',
    write:false,legalComments:'inline',logLevel:'silent'});
  return result.outputFiles[0].text;
}
const offlineScript=(await bundle('web/offline/reader.mjs')).replace(/<\/script/giu,'<\\/script');
const offlineStyle=await readFile('web/offline/reader.css','utf8');
const inlineDigest=value=>createHash('sha256').update(value).digest('base64');
assets['twin-backup-reader.html']=(await readFile('web/offline/reader.html','utf8'))
  .replace('__SCRIPT_HASH__',inlineDigest(offlineScript)).replace('__STYLE_HASH__',inlineDigest(offlineStyle))
  .replace('__STYLE__',()=>offlineStyle).replace('__SCRIPT__',()=>offlineScript);
assets['backup-check-worker.js']=await bundle('web/backup-check-worker.mjs');
assets['backup-recovery-worker.js']=await bundle('web/backup-recovery-worker.mjs');
const schema=await readFile('drizzle/0000_knowledge.sql','utf8');
assets['restore-twin.mjs']=(await build({entryPoints:['scripts/restore-local.mjs'],platform:'node',format:'esm',
  bundle:true,target:'node24',write:false,define:{TWIN_RESTORE_SCHEMA:JSON.stringify(schema)}})).outputFiles[0].text;
const materialsLicenses=await Promise.all(['parse5','entities','saxes','xmlchars'].map(async name=>
  name+'\n'+(await readFile('third-party/'+name+'-LICENSE','utf8')).replace(/\*\//gu,'* /')));
assets['materials.mjs']='/*! Local document parser notices\n'+materialsLicenses.join('\n\n')+'\n*/\n'+await bundle('web/materials.mjs','esm');
const license=(await readFile('third-party/WLLAMA-LICENSE','utf8')).replace(/\*\//gu,'* /');
assets['local-engine.js']='/*! Wllama runtime\n'+license+'\n*/\n'+await bundle('web/local-engine-worker.mjs');
const loader=(await bundle('experiments/browser-local/sandbox/loader.mjs')).replace(/<\/script/giu,'<\\/script');
const digest=createHash('sha256').update(loader).digest('base64');
assets['local-artifacts.html']='<!doctype html><meta charset="utf-8"><title>下载本机模型文件</title><script>'+loader+'</script>';
assets['local-loader-digest']=digest;
const memoryClause=(await readFile('web/memory-clause-format.mjs','utf8')).replace(/^import [^\n]+\n/u,'');
const runtime=await readFile('worker/app.mjs','utf8')+'\n'+await readFile('web/archive-format.mjs','utf8')+'\n'+await readFile('web/archive-copy-format.mjs','utf8')+'\n'+memoryClause+'\n'+await readFile('worker/harness.mjs','utf8')+'\n'+await readFile('worker/private-objects.mjs','utf8')+'\n'+(await readFile('web/material-chunks.mjs','utf8')).replace(/^export /u,'')+'\n'+await readFile('worker/material-admin.mjs','utf8')+'\n'+await readFile('worker/archive-title.mjs','utf8')+'\n'+await readFile('worker/archive-answer.mjs','utf8')+'\n'+await readFile('worker/archive-hybrid.mjs','utf8')+'\n'+await readFile('worker/hosted-hybrid.mjs','utf8')+'\n'+await readFile('worker/dialogue-redaction.mjs','utf8')+'\n'+await readFile('worker/cloud-dialogue.mjs','utf8')+'\n'+await readFile('worker/governor.mjs','utf8')+'\n'+await readFile('worker/cloud-curation.mjs','utf8')+'\n'+await readFile('worker/control.mjs','utf8')+'\n'+await readFile('web/probe-metric-format.mjs','utf8')+'\n'+await readFile('worker/learning.mjs','utf8')+'\n'+await readFile('worker/consultation.mjs','utf8')+'\n'+await readFile('worker/clarification.mjs','utf8')+'\n'+await readFile('web/trial-format.mjs','utf8')+'\n'+await readFile('worker/trials.mjs','utf8')+'\n'+await readFile('worker/graph-explore.mjs','utf8')+'\n'+await readFile('worker/archive-topic-map.mjs','utf8')+'\n'+await readFile('worker/study.mjs','utf8')+'\n'+await readFile('web/transfer-format.mjs','utf8')+'\n'+await readFile('worker/transfer.mjs','utf8')+'\n'+await readFile('worker/timeline.mjs','utf8')+'\n'+await readFile('worker/evidence-workbench.mjs','utf8')+'\n'+await readFile('worker/readiness.mjs','utf8');
const recover=await readFile('web/backup-recovery-format.mjs','utf8')+'\n'+await readFile('worker/backup-recovery.mjs','utf8');
const supplement=await readFile('worker/attachment-supplement.mjs','utf8');
const wikiRuntime=await readFile('web/wiki-format.mjs','utf8')+'\n'+await readFile('worker/wiki.mjs','utf8');
const scopedKnowledgeRuntime=await readFile('web/scoped-knowledge-format.mjs','utf8')+'\n'+await readFile('worker/scoped-knowledge.mjs','utf8')+'\n'+await readFile('worker/scoped-extract.mjs','utf8');
const scopedViewerRuntime=await readFile('worker/scoped-viewer.mjs','utf8');
const privateSettings=assets['personal-space-format.mjs']+'\n'+await readFile('worker/personal-space.mjs','utf8')+'\n'+await readFile('web/model-control-format.mjs','utf8')+'\n'+await readFile('worker/model-control.mjs','utf8')+'\n'+await readFile('web/model-catalog-format.mjs','utf8')+'\n'+await readFile('worker/model-catalog.mjs','utf8');
const repIntegrations=await readFile('web/rep-integrations-format.mjs','utf8')+'\n'+await readFile('worker/rep-integrations.mjs','utf8');
const extractRuntime=(await readFile('web/extract-format.mjs','utf8')).replace(/^import [^\n]+\n/u,'')+'\n'+await readFile('worker/extract.mjs','utf8');
const sheetRuntime=(await readFile('web/sheet-formulas.mjs','utf8')).replace(/^export /gmu,'');
const personalMemoryRuntime='const sheetEngine=(()=>{\n'+sheetRuntime+'\nreturn {analyzeWorkbook,formulaLinks,linkFingerprint};})();\n'+(await Promise.all(['personal-memory','personal-vector','personal-model','personal-projects','project-changes','project-reports','version-diff','version-time','linked-sheets','sheet-trace','version-chat','project-facts','original-links','original-files','chat-tools','public-mcp'].map(name=>readFile('worker/'+name+'.mjs','utf8')))).join('\n');
const output=a=>'const ASSETS = '+JSON.stringify(a)+';\n'+runtime+'\n'+recover+'\n'+supplement+'\n'+wikiRuntime+'\n'+privateSettings+'\n'+extractRuntime+'\n'+repIntegrations+'\n'+scopedKnowledgeRuntime+'\n'+scopedViewerRuntime+'\n'+personalMemoryRuntime;
const staging=await mkdtemp(join(tmpdir(),'twin-standalone-'));
try{
  const portable={...assets};
  for(const name of ['local-artifacts.html','local-loader-digest'])delete portable[name];
  portable['index.html']=portable['index.html'].replace(/<p id="standalone-download">.*?<\/p>/u,'');
  await writeFile(join(staging,'worker.mjs'),output(portable));
  await writeFile(join(staging,'restore.mjs'),assets['restore-twin.mjs']);
  await writeFile(join(staging,'schema.sql'),schema);
  const extras=['start.mjs','file-links.mjs','file-checks.mjs','inspect-original.mjs','office-convert.mjs','embedded.mjs','auto-ocr.mjs','vision-ocr.swift','original-files.mjs','full-backup.mjs','hybrid-local.mjs','hybrid-gateway.mjs','scoped-hybrid-coordinator.mjs','scoped-hybrid-local.mjs','ollama-probe.mjs','embed-local.py','hybrid-linux.sh','使用说明.md','Dockerfile','compose.yaml','.dockerignore'];
  for(const name of extras)await cp(join('standalone',name),join(staging,name));
  await cp('scripts/twin-scan-local.mjs',join(staging,'twin-scan-local.mjs'));extras.push('twin-scan-local.mjs');
  await cp('web/material-chunks.mjs',join(staging,'material-chunks.mjs'));extras.push('material-chunks.mjs');
  for(const name of ['pdf-extract.mjs','materials.mjs']){
    await writeFile(join(staging,name),assets[name]);extras.push(name);
  }
  for(const name of ['pdf','pdf.worker']){
    await cp(require.resolve('pdfjs-dist/legacy/build/'+name+'.min.mjs'),join(staging,name+'.mjs'));
    extras.push(name+'.mjs');
  }
  const tar=execFileSync('tar',['-czf','-','-C',staging,'worker.mjs','restore.mjs','schema.sql',...extras],{maxBuffer:8*1024*1024});
  assets['standalone-package']=tar.toString('base64');
  await writeFile('dist/standalone.tar.gz',tar);
}finally{await rm(staging,{recursive:true,force:true});}
await writeFile('dist/server/index.js',output(assets));
