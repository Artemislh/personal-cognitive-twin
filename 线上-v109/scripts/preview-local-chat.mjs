// Development QA only: a fresh in-memory database for invented prompts.
// Run from a staging copy via sites-preview, not against the deployed Site.
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import app from '../dist/server/index.js';
if(process.env.TWIN_SYNTHETIC_PREVIEW!=='1')throw Error('This preview permits invented data only. Set TWIN_SYNTHETIC_PREVIEW=1 in the staging copy.');
const sql=new DatabaseSync(':memory:');
sql.exec(readFileSync('drizzle/0000_knowledge.sql','utf8'));
const DB={prepare(query){return {bind(...params){return {
  first:async()=>sql.prepare(query).get(...params),
  all:async()=>({results:sql.prepare(query).all(...params)}),
  run:async()=>({meta:sql.prepare(query).run(...params)})
};}};}};
let port=process.env.PORT;
if(process.argv.includes('--port'))port=process.argv[process.argv.indexOf('--port')+1];
const server=createServer(async (req,res)=>{
  try{
    const headers=new Headers(req.headers);
    headers.delete('oai-authenticated-user-id');
    headers.set('oai-authenticated-user-id','synthetic-local-chat-only');
    const url=new URL(req.url,'http://'+req.headers.host);
    const init={method:req.method,headers};
    if(!['GET','HEAD'].includes(req.method)){init.body=Readable.toWeb(req);init.duplex='half';}
    const r=await app.fetch(new Request(url,init),{DB});
    res.writeHead(r.status,Object.fromEntries(r.headers));
    if(r.body)Readable.fromWeb(r.body).pipe(res);else res.end();
  }catch{res.writeHead(500).end('Synthetic preview error');}
});
server.listen(Number(port||4173),'0.0.0.0');
