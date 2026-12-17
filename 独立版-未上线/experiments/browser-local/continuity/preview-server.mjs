// For the managed synthetic preview only; supplies pinned public artifacts, never accounts or private APIs.
import {createServer} from 'node:http';
import {createReadStream,statSync} from 'node:fs';
import {resolve,sep,extname} from 'node:path';
let p=process.env.PORT;
if(process.argv.includes('--port'))p=process.argv[process.argv.indexOf('--port')+1];
const root=resolve('static'), type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.wasm':'application/wasm','.gguf':'application/octet-stream'};
const workerPolicy="default-src 'none'; script-src blob: 'wasm-unsafe-eval'; worker-src blob:; connect-src blob:;";
createServer((req,res)=>{
  if(!['GET','HEAD'].includes(req.method)){res.writeHead(405).end();return;}
  let pathname;
  try{pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);}
  catch{res.writeHead(400).end();return;}
  if(pathname==='/api/worker-deny-probe'){res.writeHead(200,{'Content-Type':'text/plain'}).end('A network-capable worker could incorrectly reach this endpoint.');return;}
  if(pathname.endsWith('/'))pathname+='index.html';
  const file=resolve(root,'.'+pathname);
  if(!file.startsWith(root+sep)||!type[extname(file)]){res.writeHead(404).end();return;}
  let size;
  try{const stat=statSync(file);if(!stat.isFile())throw Error();size=stat.size;}
  catch{res.writeHead(404).end();return;}
  const headers={'Content-Type':type[extname(file)],'Content-Length':size,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
  if(pathname==='/engine.js'){
    headers['Content-Security-Policy']=workerPolicy;headers['Cross-Origin-Resource-Policy']='same-origin';
  }
  res.writeHead(200,headers);
  if(req.method==='HEAD')res.end();else createReadStream(file).pipe(res);
}).listen(Number(p||4173),'0.0.0.0',()=>console.log('Synthetic preview ready'));
