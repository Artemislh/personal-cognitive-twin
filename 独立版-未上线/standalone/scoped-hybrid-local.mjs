import {createLocalHybrid,optionalScopedE5,E5_REVISION} from './hybrid-local.mjs';
import {scopedHybridCoordinator} from './scoped-hybrid-coordinator.mjs';
const model='bge-small-zh-v1.5';
export function localScopedHybrid(sql,directory,config){
  sql.exec(`CREATE TABLE IF NOT EXISTS local_scoped_hybrid (
    owner TEXT NOT NULL, base TEXT NOT NULL, ticket INTEGER NOT NULL, active TEXT, previous TEXT, failed INTEGER,
    PRIMARY KEY(owner,base)
  )`);
  sql.exec('CREATE TABLE IF NOT EXISTS local_scoped_embedding (owner TEXT NOT NULL, base TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(owner,base))');
  const e5=optionalScopedE5(config);
  const models=[{id:model,label:'BGE 中文'}];
  if(e5)models.push({id:E5_REVISION,label:'E5 多语言'});
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const row=(owner,base)=>sql.prepare('SELECT ticket,active,previous,failed FROM local_scoped_hybrid WHERE owner=? AND base=?').get(owner,base);
  const decode=val=>val?JSON.parse(val):null;
  const buildEngine=(scope,id,revision)=>createLocalHybrid(config,directory+'|scoped|'+scope+'|'+id,
    revision===E5_REVISION&&e5?e5():null);
  function wrap(owner,base,source){
    let blocked=false,obsolete=null;
    const desired=()=>sql.prepare('SELECT model FROM local_scoped_embedding WHERE owner=? AND base=?').get(owner,base)?.model??model;
    const store={
      async begin(o,b){
        const snap=await source.snapshot();if(!snap)return null;
        const seq=sql.prepare(`INSERT INTO local_scoped_hybrid(owner,base,ticket) VALUES(?,?,1)
          ON CONFLICT(owner,base) DO UPDATE SET ticket=ticket+1 RETURNING ticket`).get(o,b).ticket;
        return {...snap,ticket:seq,embeddingRevision:desired()};
      },
      async promote(o,b,snapshot,pin){
        const fresh=await source.snapshot();
        if(!fresh||!same(fresh.profile,snapshot.profile)||fresh.revision!==snapshot.revision||
          desired()!==snapshot.embeddingRevision||fresh.grantRevision!==snapshot.grantRevision||!same(fresh.sources,snapshot.sources))return false;
        const current=row(o,b);
        const ok=sql.prepare(`UPDATE local_scoped_hybrid SET previous=active,active=?,failed=NULL WHERE owner=? AND base=? AND ticket=?`)
          .run(JSON.stringify(pin),o,b,snapshot.ticket).changes===1;
        if(ok)obsolete=decode(current?.previous)?.generation??null;
        return ok;
      },
      async active(o,b){if(!await source.canRead()){blocked=true;return null;}return decode(row(o,b)?.active);},
      async verify(o,b,pins){return source.verify(pins);}
    };
    // The existing standalone HTTP lane is serialized. No background job or cross-owner requests.
    const coordinator=scopedHybridCoordinator({store,model,models:models.map(m=>m.id),engineFor:buildEngine});
    return {
      async choose(requested){
        if(!models.some(m=>m.id===requested)||!await source.canRead())return false;
        sql.prepare('INSERT INTO local_scoped_embedding VALUES(?,?,?) ON CONFLICT(owner,base) DO UPDATE SET model=excluded.model')
          .run(owner,base,requested);
        return true;
      },
      status(desiredRevision){
        const state=row(owner,base),active=decode(state?.active);
        return {phase:active?(active.revision===desiredRevision&&active.model===desired()&&!state?.failed?'ready':'previous'):
          state?.failed?'failed':'not-indexed',desiredRevision,activeRevision:active?.revision??null,desiredModel:desired(),activeModel:active?.model??null,models};
      },
      async rebuild(desiredRevision){
        let result;
        try{result=await coordinator.rebuild(owner,base);}
        catch{result={state:'failed'};}
        if(result.state==='failed'||result.state==='model-unavailable'){
          sql.prepare(`INSERT INTO local_scoped_hybrid(owner,base,ticket,failed) VALUES(?,?,0,1)
            ON CONFLICT(owner,base) DO UPDATE SET failed=1`).run(owner,base);
        }
        if(obsolete){
          const {createHash}=await import('node:crypto');
          const scope=createHash('sha256').update(JSON.stringify([owner,base])).digest('hex');
          const engine=buildEngine(scope,obsolete);
          try{await engine.dropGeneration();}catch{}finally{engine.close();}
        }
        return {outcome:result.state,...this.status(desiredRevision)};
      },
      async search(query){
        const result=await coordinator.search(owner,base,query);
        return blocked?{state:'denied',evidence:[]}:result;
      }
    };
  }
  return wrap;
}
