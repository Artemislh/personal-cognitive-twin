// Graph browsing only; no model, inferred edge, or change to data.
const GRAPH_SCAN=720;
const GRAPH_MEMORY_STATES=new Set(['considering','planned','preference','decided']);
function graphFact({span_start,span_end,memory_state,...row}){
  return {...row,...(span_start!==null&&span_end!==null?{span:{start:span_start,end:span_end}}:{}),
    ...(GRAPH_MEMORY_STATES.has(memory_state)?{memory_state}:{}),from:norm(row.subject),to:norm(row.object)};
}
async function exploredFacts(db,owner,history){
  const r=await db.prepare(`WITH fact_rows AS (
    SELECT v.id,v.title,v.rev,v.facts,
    CASE WHEN substr(v.source_key,1,8)='~memory-' AND json_valid(v.body) THEN json_extract(v.body,'$.state') END AS memory_state,
    v.rev=(SELECT MAX(o.rev) FROM note_versions o WHERE o.owner=v.owner AND o.source_key=v.source_key) AS active
    FROM note_versions v WHERE v.owner=? AND v.facts<>'[]'
     AND (substr(v.source_key,1,1)<>'~' OR substr(v.source_key,1,8)='~memory-')
     AND (? OR v.rev=(SELECT MAX(o.rev) FROM note_versions o WHERE o.owner=v.owner AND o.source_key=v.source_key)))
    SELECT COALESCE(json_extract(x.value,'$.source'),v.id) AS version_id,v.title,v.rev,v.active,v.memory_state,
      json_extract(x.value,'$.line_no') AS line_no,json_extract(x.value,'$.span.start') AS span_start,
      json_extract(x.value,'$.span.end') AS span_end,json_extract(x.value,'$.subject') AS subject,
      json_extract(x.value,'$.relation') AS relation,json_extract(x.value,'$.object') AS object
    FROM fact_rows v JOIN json_each(v.facts) x ORDER BY v.id DESC,line_no LIMIT ?`).bind(owner,history?1:0,GRAPH_SCAN+1).all();
  const extra=await extractedGraphRows(db,owner,history,GRAPH_SCAN+1);
  const merged=mergeExtractedFacts(r.results,extra,GRAPH_SCAN);
  return {rows:merged.facts,scanLimited:merged.truncated};
}

function graphIndex(rows){
  const names=new Map(),adj=new Map(),groups=[];
  const edgeGroups=new Map();
  function join(k,a){if(!adj.has(k))adj.set(k,[]);adj.get(k).push(a);}
  for(const row of rows){
    if(!names.has(row.from))names.set(row.from,row.subject);
    if(!names.has(row.to))names.set(row.to,row.object);
    const key=JSON.stringify([row.from,row.relation,row.to]);
    let e=edgeGroups.get(key);
    if(!e){e={id:groups.length,from:row.from,to:row.to,rows:[]};edgeGroups.set(key,e);groups.push(e);
      join(row.from,{to:row.to,reverse:false,edge:e});
      if(row.from!==row.to)join(row.to,{to:row.from,reverse:true,edge:e});
    }
    e.rows.push(row);
  }
  return {names,adj,groups};
}
function nodeMatches(index,term){
  if(!term)return [];
  return Array.from(index.names).filter(([key])=>key===term||key.includes(term))
    .sort(([a],[b])=>Number(b===term)-Number(a===term)||Number(b.startsWith(term))-Number(a.startsWith(term)))
    .slice(0,12).map(([key,label])=>({key,label}));
}
function shortestGraphWalk(index,start,end,directed,hops){
  const queue=[{node:start,depth:0}],via=new Map([[start,null]]);
  for(let i=0;i<queue.length;i++){
    const {node,depth}=queue[i];
    if(node===end){
      const steps=[];
      for(let at=end;at!==start;){
        const hop=via.get(at);steps.push(hop);at=hop.previous;
      }
      return steps.reverse();
    }
    if(depth===hops)continue;
    for(const hop of index.adj.get(node)??[]){
      if((directed&&hop.reverse)||via.has(hop.to))continue;
      via.set(hop.to,{...hop,previous:node});queue.push({node:hop.to,depth:depth+1});
    }
  }
  return null;
}
function collectGraphNeighbors(index,start,depth){
  const nodes=new Map([[start,0]]), chosen=new Set();
  let limited=false;
  for(const [node,d] of nodes){
    if(d>=depth)continue;
    for(const hop of index.adj.get(node)??[]){
      if(!chosen.has(hop.edge.id)&&(chosen.size>=42||(!nodes.has(hop.to)&&nodes.size>=24))){limited=true;continue;}
      chosen.add(hop.edge.id);
      if(!nodes.has(hop.to))nodes.set(hop.to,d+1);
    }
  }
  return {groups:Array.from(chosen,i=>index.groups[i]),limited};
}
async function exploreGraph(db,owner,p){
  if(!['neighbors','path'].includes(p.mode))fail('请选择图谱查询方式。');
  const start=norm(field(p.start,100)), end=p.mode==='path'?norm(field(p.end,100)):'';
  const history=p.mode==='neighbors'&&p.history===true;
  const {rows,scanLimited}=await exploredFacts(db,owner,history);
  const index=graphIndex(rows), matches={start:nodeMatches(index,start),end:nodeMatches(index,end)};
  const supply=(groups,cap)=>groups.flatMap(edge=>edge.rows.slice(0,cap));
  const base={history,scanLimited,maxScan:GRAPH_SCAN,matches,facts:[]};
  if(!index.names.has(start)||(end&&!index.names.has(end)))return {...base,status:'choose'};
  if(p.mode==='neighbors'){
    const depth=p.depth===2?2:1;
    const near=collectGraphNeighbors(index,start,depth), results=supply(near.groups,5);
    return {...base,mode:'neighbors',status:'found',facts:results,anchor:index.names.get(start),depth,
      limited:near.limited||near.groups.some(e=>e.rows.length>5)};
  }
  const maxHops=6, directed=p.directed===true;
  const path=shortestGraphWalk(index,start,end,directed,maxHops);
  if(path===null)return {...base,mode:'path',status:'no-path',maxHops,directed};
  const steps=path.map(h=>({from:index.names.get(h.previous),to:index.names.get(h.to),reverse:h.reverse,
    proofs:h.edge.rows.slice(0,8)}));
  return {...base,mode:'path',status:'found',maxHops,directed,steps,anchor:index.names.get(start),
    facts:steps.flatMap(x=>x.proofs),limited:path.some(h=>h.edge.rows.length>8)};
}
