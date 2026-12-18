// Rebuild a bounded calculation view from immutable cell records. This joins
// late uploads on the next read without persisting a moving "latest" pointer,
// modifying cached values, or retaining results after the source is removed.
const sheetIdentity=s=>s.normalize('NFC').toUpperCase();
const sheetBookId=(head,v,page)=>JSON.stringify(v?[head,page,v.sheet,v.index,v.anchor]:[head]);
const sheetNodeKey=(book,address)=>JSON.stringify([book,sheetIdentity(address)]);
const workbookLinksKey=(book,token)=>JSON.stringify([book,sheetIdentity(token)]);

function attachSheetBook(view,parts,record,root=false){
  for(const part of parts){
    if(!part.cells||!root&&part.visual)continue;
    if(typeof part.cells==='string')part.cells=JSON.parse(part.cells);
    const key=part.book=sheetBookId(record.head,part.visual,part.page);
    if(!view.books.has(key))view.books.set(key,{key,record,root,parts:[],external:[],links:new Map()});
    const b=view.books.get(key);
    b.parts.push(part);
    for(const cell of part.cells){
      if(cell.external)b.external=cell.external;
      for(const text of [cell.formula,...Object.values(cell.calc?.names??{})]){
        for(const link of sheetEngine.formulaLinks(text)){
          const k=sheetIdentity(link.book);
          if(!b.links.has(k))b.links.set(k,{token:link.book,tabs:new Set()});
          b.links.get(k).tabs.add(sheetIdentity(link.sheet));
        }
      }
    }
  }
}

function calculateSheetView(view,deep=false){
  const groups=[...view.books.values()].flatMap(b=>b.parts);
  sheetEngine.analyzeWorkbook(groups,[],new Map(),(book,link)=>view.bindings.get(workbookLinksKey(book,link.book)),deep?2000:48);
}

async function resolveSheetView(db,owner,parts,row,blocked,before,mode='history',deep=false){
  const view={books:new Map(),bindings:new Map(),mode};
  attachSheetBook(view,parts,row,true);
  parts.view=view;
  if(![...view.books.values()].some(b=>b.links.size)){
    if(deep&&parts.some(p=>p.cells?.some(c=>c.calc?.truncated)))calculateSheetView(view,true);
    return view;
  }
  const [catalog,directory]=await Promise.all([
    db.prepare(`SELECT r.name,r.name_key,r.head,r.rev AS version,t.modified_at AS modified
      FROM original_file_revisions r LEFT JOIN original_file_times t ON t.owner=r.owner AND t.source=r.head
      WHERE r.owner=? AND r.head<? ORDER BY r.head DESC`).bind(owner,before).all(),
    projectDirectory(db,owner,before)
  ]);
  const loaded=new Map(),byHead=new Map(catalog.results.map(r=>[r.head,r]));
  let room=180000;
  function projects(record,rows){
    const moved=directory.override('file:'+record.name_key);
    return new Set(moved?[moved.key]:originalFileProjects(record.name,rows).map(p=>directory.resolve(p).key));
  }
  const rootProjects=projects(row,parts);
  async function load(record){
    if(loaded.has(record.head))return loaded.get(record.head);
    if(loaded.size>=32||room<=0)return null;
    loaded.set(record.head,null);
    const rows=await revisionParts(db,owner,record.head);
    if(!rows.length||blocked.has(record.head)||rows.some(p=>blocked.has(p.id)||unsafeVersionPart(p)))return null;
    const sheets=new Map();
    for(const p of rows){
      if(!p.cells||p.visual)continue;
      p.cells=JSON.parse(p.cells);
      if((room-=p.cells.length)<0)return null;
      const k=sheetIdentity(p.sheet);
      if(!sheets.has(k))sheets.set(k,new Map());
      for(const c of p.cells)sheets.get(k).set(c.ref,c);
    }
    const data={record,rows,sheets,projects:projects(record,rows)};
    loaded.set(record.head,data);
    return data;
  }
  async function bind(book,link){
    const ref=/^\d+$/u.test(link.token)?book.external[Number(link.token)-1]:{name:link.token};
    if(!ref?.name||!/^([^/\\:?#\p{Cc}\p{Cf}]{1,110})\.xlsx?$/iu.test(ref.name)||personalSensitive(ref.name))
      return {issue:'外部工作簿缺少可核对的文件名'};
    const name=ref.name,src=byHead.get(book.record.head)??book.record;
    const candidates=catalog.results.filter(r=>sheetIdentity(r.name)===sheetIdentity(name));
    if(!candidates.length)return {issue:'待补关联表《'+name+'》'};
    if(candidates.length>32||candidates.filter(r=>!loaded.has(r.head)).length+loaded.size>32)
      return {issue:'关联版本过多，未自动选择'};
    const families=new Map();
    for(const r of candidates){
      const item=await load(r);
      if(!item)return {issue:'关联资料不可完整核对'};
      if(!families.has(r.name_key))families.set(r.name_key,[]);
      families.get(r.name_key).push(item);
    }
    let groups=[...families.values()].filter(group=>{
      const p=group[0].projects;
      return !p.size||!rootProjects.size||[...p].some(k=>rootProjects.has(k));
    });
    if(rootProjects.size&&groups.some(g=>g[0].projects.size))groups=groups.filter(g=>g[0].projects.size);
    if(groups.length!==1)return {issue:groups.length?'同名工作簿有歧义，未自动选择':'关联工作簿的项目不一致'};
    let group=groups[0];
    let item,basis;
    if(mode!=='history'){
      item=mode==='latest'?group[0]:group.find(c=>c.record.head<mode);
      basis=mode==='latest'?'按本地最新版本试算':'按上一次关联表更新前的版本试算';
      if(group.length>1)(view.changed??=new Set()).add(sheetBookId(group[0].record.head));
    }else{
      if(ref.fingerprint&&ref.sample?.length){
        const matched=[];
        for(const candidate of group){
          const sample=ref.sample.map(([sheet,address])=>candidate.sheets.get(sheetIdentity(sheet))?.get(address));
          if(sample.every(Boolean)&&await sheetEngine.linkFingerprint(sample.map(c=>c.number??c.value))===ref.fingerprint)
            matched.push(candidate);
        }
        if(matched.length===1){item=matched[0];basis='关联缓存匹配';}
        else if(matched.length)group=matched;
        else return {issue:'关联表《'+name+'》与当时的缓存不符'};
      }
      if(!item){
        const dated=src.modified&&group.every(c=>c.record.modified);
        const earlier=dated?group.filter(c=>c.record.modified<=src.modified)
          .sort((a,b)=>b.record.modified.localeCompare(a.record.modified)):[];
        if(earlier.length&&earlier[0].record.modified!==earlier[1]?.record.modified&&
          (earlier[0].record.head<=src.head||earlier[0].record.modified<src.modified)){
          item=earlier[0];basis='按文件修改时间推定';
        }else{
          item=(dated?earlier:group).find(c=>c.record.head<=src.head);
          basis='按当时的入库顺序推定';
        }
        if(!item&&group.length===1){item=group[0];basis='后补同名表试算，历史版本未核实';}
      }
    }
    if(!item)return {issue:'关联表《'+name+'》的历史版本不明确'};
    if(rootProjects.size&&item.projects.size&&![...item.projects].some(k=>rootProjects.has(k)))return {issue:'关联版本的项目不一致'};
    if(![...link.tabs].every(t=>item.sheets.has(t)))return {issue:'关联表《'+name+'》缺少可见工作表'};
    const key=sheetBookId(item.record.head);
    if(!view.books.has(key))attachSheetBook(view,item.rows,item.record);
    const note='《'+name+'》v'+item.record.version+'（'+basis+'）';
    return {book:key,note};
  }
  for(const book of view.books.values()){
    for(const link of book.links.values()){
      const key=workbookLinksKey(book.key,link.token);
      if(view.bindings.size>=48)break;
      view.bindings.set(key,await bind(book,link));
    }
  }
  calculateSheetView(view,deep);
  return view;
}


async function resolvedSheetProof(db,owner,file,id){
  const before=Number.MAX_SAFE_INTEGER;
  const [record,parts,blocked,policy]=await Promise.all([
    db.prepare('SELECT name,name_key,head,rev AS version FROM original_file_revisions WHERE owner=? AND head=?').bind(owner,file.head).first(),
    revisionParts(db,owner,file.head),rejectedSources(db,owner,''),governance(db,owner)
  ]);
  if(!record||!policy.enabled||parts.some(p=>blocked.has(p.id)||unsafeVersionPart(p)))return;
  await resolveSheetView(db,owner,parts,record,blocked,before);
  const part=parts.find(p=>p.id===id);
  if(part?.cells&&(await governance(db,owner)).revision===policy.revision)file.cells=part.cells;
}

function sheetAncestors(graph){
  const records=new Map(),queue=[graph.root];
  for(let i=0;i<queue.length;i++){
    const r=queue[i];
    if(records.has(r.logical)){
      if(records.get(r.logical).key!==r.key)graph.ambiguous=true;
      continue;
    }
    if(records.size>=2000){graph.partial=true;break;}
    records.set(r.logical,r);
    if(r.cell.calc?.truncated)graph.partial=true;
    for(const link of r.cell.calc?.inputs??[]){
      const child=traceChild(graph,r,link);
      if(child)queue.push(child);
      else graph.partial=true;
    }
  }
  return records;
}

// Change one input at a time, holding all other inputs at the new revision.
// Never overwrite either original or add these effects (they can interact).
function sheetTrial(graph,input,previous){
  const trial={bindings:graph.view.bindings,books:new Map()};
  let target;
  for(const [key,b] of graph.view.books){
    const parts=b.parts.map(part=>({...part,cells:part.cells.map(c=>{
      const copy={...c};
      if(c===input){
        if(previous.formula)Object.assign(copy,{formula:previous.formula,calc:previous.calc});
        else Object.assign(copy,{value:previous.value,number:previous.number,type:previous.type});
      }
      if(c===graph.root.cell)target=copy;
      return copy;
    })}));
    trial.books.set(key,{parts});
  }
  calculateSheetView(trial);
  return target.calc?.result;
}

async function explainSheetChange(db,owner,parts,selected,pins,command,blocked,before,linkedOnly){
  const last=selected.at(-1),first=selected[0];
  let old=parts[0],pinned;
  if(!linkedOnly&&!command.cell&&!command.number&&pins?.length&&pins.some(q=>old.some(p=>p.id===q.id)))
    pinned=sheetTraceGrid(old,first,command,pins).root;
  const now=sheetTraceGrid(parts.at(-1),last,command,pins,pinned?.logical);
  if(!now.root)return now;
  const current=sheetAncestors(now);
  if(linkedOnly){
    let cutoff=0;
    for(const r of current.values())if(now.view.changed?.has(r.group))cutoff=Math.max(cutoff,r.book.record.head);
    if(!cutoff)return versionStop('还没有可比较的上一版主表或关联输入。'+(now.root.cell.calc?.issue??''));
    old=await revisionParts(db,owner,first.head);
    await resolveSheetView(db,owner,old,first,blocked,before,cutoff,true);
  }
  const then=sheetTraceGrid(old,first,command,null,now.root.logical);
  if(!then.root)return versionStop('旧版没有可唯一对应的工作表和单元格，无法核实变化原因。');
  const prior=sheetAncestors(then);
  if(then.ambiguous||now.ambiguous)return versionStop('同一输入在多条引用路径中指向不同版本，请分别查看公式追踪。');
  const evidence=[];
  const value=c=>c.calc?.result??c.value;
  const formula=c=>c.formula??c.spillFrom;
  const measured=c=>formula(c)?c.calc?.result:c.value;
  function add(r,label,reason=''){
    const {cell,row,book}=r,file=book.record;
    const detail=[reason,'《'+file.name+'》',sheetCellText(cell),cell.calc?.binding,...(cell.calc?.steps??[])].filter(Boolean).join(' · ');
    const excerpt=detail.length>600?detail.slice(0,598).replace(/[\uD800-\uDBFF]$/u,'')+'…':detail;
    evidence.push({...row,label,version:file.version,title:file.name,excerpt});
  }
  const a=then.root.cell,b=now.root.cell;
  const valid=measured(a)!==undefined&&measured(b)!==undefined;
  const changed=valid&&measured(a)!==measured(b);
  const mismatch=a.calc?.mismatch||b.calc?.mismatch;
  const summary=[linkedOnly?'固定主表版本，仅比较关联表更新前后的本地试算':''];
  if(valid)summary.push(changed?'本地核对 '+value(a)+' → '+value(b):'本地核对结果相同');
  else summary.push('复算依据不足，不能确定变化原因');
  if(changed&&value(a)&&value(b)&&Number.isFinite(Number(value(a)))&&Number.isFinite(Number(value(b)))){
    const delta=Number(value(b))-Number(value(a));
    if(delta&&Number.isFinite(delta))summary.push((delta>0?'增加 ':'减少 ')+Number(Math.abs(delta).toPrecision(14)));
  }
  if(mismatch)summary.push('试算与文件值不一致，不能据此认定保存值的成因');
  if(!linkedOnly&&a.value!==b.value)summary.push('文件记录 '+(a.value||'无缓存')+' → '+(b.value||'无缓存'));
  if(!linkedOnly&&changed&&a.value&&a.value===b.value)summary.push('文件保存值未变');
  if(!formula(a)&&!formula(b))summary.push('直接记录值，文件未提供计算公式');
  if(now.partial||then.partial)summary.push('仅核对部分依赖');
  const inputs=[],intermediate=[],edits=[],checks=[];
  let runs=now.grid.size<=15000?10:0;
  for(const [key,r] of current){
    const prev=prior.get(key);
    if(!prev)continue;
    const x=prev.cell,y=r.cell,pair=[prev,r];
    if(formula(x)!==formula(y)||x.arrayRef!==y.arrayRef||x.offset!==y.offset||
      JSON.stringify(x.calc?.names)!==JSON.stringify(y.calc?.names)){
      let reason=x.formula!==y.formula?'公式改变':x.arrayRef!==y.arrayRef||x.offset!==y.offset||x.spillFrom!==y.spillFrom?'数组范围改变':'名称定义改变';
      if(changed&&runs>0&&x.formula&&y.formula&&x.arrayRef===y.arrayRef&&!x.formula.includes('[')){
        runs--;
        const test=sheetTrial(now,y,x);
        if(test!==undefined)reason+=test===value(b)?'，单独换回旧公式不影响新结果':'，只换回旧公式，结果由 '+value(b)+' 变为 '+test;
      }
      edits.push([...pair,reason]);
    }else if(!formula(y)&&r!==now.root&&(x.number!==y.number||x.value!==y.value||x.type!==y.type)){
      if(changed&&runs>0){
        runs--;
        const test=sheetTrial(now,y,x);
        if(test===value(b))continue;
        if(test!==undefined){
          checks.push([...pair,'只把此输入换回旧值，结果由 '+value(b)+' 变为 '+test]);
          continue;
        }
      }
      inputs.push([...pair,'输入有变化，影响未独立核实']);
    }else if(r!==now.root&&formula(y)&&(value(x)!==value(y)||x.calc?.issue!==y.calc?.issue)){
      intermediate.push([...pair,'中间结果']);
    }
  }
  // A newly populated range cell has no old row to cite. Only report a
  // one-sided location if the same sheet exists and clearing that cell
  // actually changes the aggregate on the side where it is present.
  const single=[];
  function changedRange(rows,other,graph,opposite,added){
    if(!changed||!runs||graph.partial||opposite.partial)return;
    const present=new Set(),sheets=new Set();
    for(const {logical,group,sheet} of opposite.grid.values()){
      present.add(logical);
      const book=opposite.view.books.get(group);
      sheets.add(JSON.stringify([book.root?'root':book.record.name_key,sheetIdentity(sheet)]));
    }
    for(const [k,r] of rows){
      if(!runs)break;
      if(other.has(k)||present.has(k)||formula(r.cell)||r===graph.root||r.row.visual)continue;
      if(!sheets.has(JSON.stringify([r.book.root?'root':r.book.record.name_key,sheetIdentity(r.sheet)])))continue;
      runs--;
      const test=sheetTrial(graph,r.cell,{value:null});
      const original=value(graph.root.cell);
      if(test===undefined||test===original)continue;
      single.push({r,added,reason:(added?'旧版未见此格':'新版未见此格')+'，仅在'+(added?'新版':'旧版')+
        '试算时留空，结果由 '+original+' 变为 '+test});
    }
  }
  changedRange(current,prior,now,then,true);
  changedRange(prior,current,then,now,false);
  if(checks.length){
    const [prev,r]=checks[0];
    summary.push('已复算核对'+(checks.length>1?checks.length+' 项输入，其中一项为':'输入 ')+
      '《'+r.book.record.name+'》'+r.address+' '+value(prev.cell)+' → '+value(r.cell));
  }
  if(changed&&!checks.length&&!single.length&&!edits.length&&formula(b))summary.push('尚未单独验证到决定结果的输入');
  add(then.root,'原结果');
  add(now.root,'新结果',summary.filter(Boolean).join('，'));
  for(const {r,added,reason} of single)add(r,added?'新依据':'原依据',reason);
  for(const [prev,r,why] of [...checks,...edits,...inputs,...intermediate]){
    if(r===now.root){evidence[1].excerpt=why+' · '+evidence[1].excerpt;continue;}
    if(evidence.length+2>24){evidence[1].excerpt+=' · 仅列部分变化';break;}
    add(prev,'原依据');add(r,'新依据',why);
  }
  return {known:true,personal:true,propertyMatch:true,memories:[],evidence,report:'version',
    header:linkedOnly?'关联表试算 · v'+last.version:'数字变化 · v'+first.version+' → v'+last.version};
}
