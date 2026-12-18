// Unqualified references stay inside one revision and embedded object.
// Only an explicit workbook link can cross that boundary.
function sheetTraceQuestion(text,clean,revisions){
  const why=/(?:为什么|为何|怎么|原因|怎么会|由什么).{0,18}(?:变了|变动|变化|变高|变低|变大|变小|涨|增加|升高|上升|降|减少|不同|不一样|多了|少了|从.+到|变成)|(?:变化|变动|差异|增加|减少|涨幅|下降).{0,8}(?:原因|为什么|为何|导致)/u.test(clean);
  if(!why&&(!/怎么算|怎么(?:计算|得出|得来|算出|来的)|如何(?:算|计算|得出)|计算(?:过程|依据|方式|公式)|公式(?:是|怎么|引用|依赖|追踪|来源|拆解)|(?:查看|追踪|解释|拆解|分析|展开|什么|的)公式|引用了哪些|引用关系|引用链|追踪依赖|依赖关系|依赖了哪些|哪些单元格|复算|验算|怎么算出来|算出来的|数值来源/u.test(clean)||
    /对比|比较|差异|改了|改动|变化|新增|删除|变更/u.test(clean)))return null;
  const inner=/内表\s*[「“《]([^」”》]+)[」”》]/u.exec(text);
  const outer=/工作表\s*[「“《]([^」”》]+)[」”》]/u.exec(text)||/「([^」]+)」(?:工作)?表/u.exec(text);
  const bang=/(?:^|[\s》的])(?:'((?:[^']|'')+)'|([^\s!！《》「」']{1,31}))[!！](?=\$?[a-z]{1,3}\$?\d)/iu.exec(text);
  const object=/(?:第\s*(\d+)\s*个)?嵌入(?:式)?(?:对象|表格|文件)\s*(\d+)?/u.exec(clean);
  const page=/第\s*([0-9一二三四五六七八九十百两]+)\s*页/u.exec(clean);
  const body=clean.replace(VERSION_QUERY,'').replace(/(?:工作表|内表)\s*“[^”]+”/gu,'');
  const ref=/(?:[!！]|单元格)\s*(\$?[a-z]{1,3}\$?[1-9]\d{0,6})(?![a-z0-9.])/iu.exec(clean)?.[1]??
    /(?:^|[^a-z0-9.])(\$?[a-z]{1,3}\$?[1-9]\d{0,6})(?![a-z0-9.])/iu.exec(body)?.[1];
  const number=/(?:^|[^\dA-Za-z.#])(-?\d+(?:\.\d+)?%?)\s*(?:元|万|这个数(?:字|值)?)?\s*(?:是|又是)?(?:怎么|如何|怎么算|的计算|为什么|为何)/u.exec(body)?.[1];
  if(!ref&&!number&&!/\.xlsx?\b|内表|嵌入表格|金额|预算|总价|成本|合计|利润|折扣/iu.test(text)&&!/数字|数值|结果|这笔钱|这个数|这个值|这个金额|这个结果|这笔|这个单元格|该单元格|上面|刚才|这个公式|公式|复算|验算|它是|引用了哪些|怎么算出来的/u.test(clean))return null;
  let query=text;
  for(const hit of [inner,outer])if(hit)query=query.replace(hit[0],'');
  const named=bang?.[1]?.replaceAll("''","'")??bang?.[2];
  return {kind:why?'why':'trace',text:query,revisions,cell:ref?.replaceAll('$','').toUpperCase(),number,
    sheet:outer?.[1]??(object?undefined:named),inner:inner?.[1]??(object?named:undefined),embedded:!!(object||inner),
    page:page?versionNumber(page[1]):null,index:object?.[1]||object?.[2]?Number(object[1]??object[2]):null};
}

function linkedSheetCell(parts,point){
  return parts.find(p=>p.id===point.id)?.cells?.[point.line-1]?.calc?.binding;
}

function sheetTraceGrid(parts,selected,command,pins,match){
  const grid=new Map(),candidates=[];
  const normalize=s=>s.normalize('NFC').toUpperCase();
  for(const book of parts.view.books.values())for(const part of book.parts){
    if(!part.cells)continue;
    const v=part.visual,group=book.key;
    const cells=typeof part.cells==='string'?JSON.parse(part.cells):part.cells;
    const rows=revisionLines([{...part,cells}]);
    for(const [i,cell] of cells.entries()){
      const address=part.sheet+'!'+cell.ref;
      const key=sheetNodeKey(group,address);
      const logical=JSON.stringify([book.root?'root':book.record.name_key,part.page,v?.sheet,v?.index,v?.anchor,normalize(address)]);
      const record={key,address,group,cell,row:rows[i],sheet:part.sheet,book,logical};
      if(grid.has(key))return versionStop('同一工作簿内的地址重复，无法可靠核对。');
      grid.set(key,record);
      if(!book.root)continue;
      if(match){if(logical===match)candidates.push(record);continue;}
      if(command.native&&v||command.embedded&&!v||command.page&&command.page!==part.page||command.index&&command.index!==v?.index)continue;
      if(command.inner&&normalize(command.inner)!==normalize(part.sheet))continue;
      if(command.sheet&&normalize(command.sheet)!==normalize((command.embedded?v?.sheet:part.sheet)??''))continue;
      if(command.cell&&cell.ref!==command.cell)continue;
      if(command.number&&![cell.value,cell.calc?.result].includes(command.number))continue;
      candidates.push(record);
    }
  }
  let hits=candidates;
  if(!command.sheet&&!command.inner&&hits.length>1){
    const description=normalize(command.text.replace(selected.name,''));
    const scoped=hits.filter(p=>description.includes(normalize(p.sheet)+'表')||description.includes('工作表'+normalize(p.sheet)));
    if(scoped.length)hits=scoped;
  }
  if(!match&&!command.cell&&!command.number&&hits.length>1){
    const label=normalize(command.text.replace(selected.name,''));
    const named=hits.filter(p=>{
      if(!p.cell.heading)return false;
      const value=grid.get(sheetNodeKey(p.group,p.sheet+'!'+p.cell.heading))?.cell.value;
      return value?.length>=2&&label.includes(normalize(value));
    });
    if(named.length)hits=named;
  }
  if(!match&&!command.cell&&pins?.length){
    const pinned=hits.filter(p=>pins.some(q=>q.id===p.row.id&&q.line===p.row.line));
    if(pinned.length)hits=pinned;
    else if(!command.number&&!command.revisions.length)return versionStop('上一轮没有可定位的单元格，请带上工作表名和地址。');
  }
  if(!command.cell&&hits.length>1&&hits.some(p=>p.cell.formula))hits=hits.filter(p=>p.cell.formula);
  if(!hits.length)return versionStop('找不到对应的可见单元格。请核对文件版本、工作表名和地址。');
  if(hits.length!==1)return versionStop('有多个候选单元格，请指定工作表和地址，例如「汇总」表的 B2。内嵌表格可同时指定页码和对象编号。');
  return {root:hits[0],grid,view:parts.view};
}

function traceChild(graph,record,link){
  const book=record.cell.calc?.targets?.[link];
  return graph.grid.get(sheetNodeKey(book??record.group,book?link.replace(/^\[[^\]]+\]/u,''):link));
}

function sheetTraceAnswer(parts,selected,command,pins){
  const graph=sheetTraceGrid(parts,selected,command,pins);
  if(!graph.root)return graph;
  const {root}=graph,version=selected.version;
  const evidence=[],queue=[{record:root}],seen=new Set();
  let incomplete=false;
  while(queue.length&&evidence.length<24){
    const {record,parent}=queue.shift();
    if(seen.has(record.key))continue;
    seen.add(record.key);
    const {cell,row,group,address}=record;
    const calc=cell.calc;
    const detail=cell.formula||cell.spillFrom?sheetCellText(cell):'直接记录值 '+cell.value;
    const names=Object.entries(calc?.names??{}).map(([name,range])=>name+' = '+range);
    const original=parent?parent+' 引用 · ':'';
    const file=record.book.record;
    let excerpt=(record.book.root?'':'《'+file.name+'》 · ')+original+detail+(names.length?' · '+names.join('、'):'');
    if(calc?.binding)excerpt+=' · '+calc.binding;
    if(calc?.issue&&calc.inputs.length)excerpt+=' · 以下仅追踪可定位的引用';
    if(calc?.steps?.length)excerpt+=' · '+calc.steps.join('，');
    if(cell.formula&&!calc)excerpt+=' · 尚未核对引用';
    if(excerpt.length>520)excerpt=excerpt.slice(0,518).replace(/[\uD800-\uDBFF]$/u,'')+'…';
    evidence.push({...row,label:!parent?'目标单元格':cell.formula||cell.spillFrom?'中间公式':'引用值',excerpt,title:file.name,version:file.version});
    if(calc?.truncated)incomplete=true;
    for(const link of calc?.inputs??[]){
      const child=traceChild(graph,record,link);
      if(!child){incomplete=true;continue;}
      if(!seen.has(child.key))queue.push({record:child,parent:address});
    }
  }
  if(incomplete||queue.some(q=>!seen.has(q.record.key)))evidence[0].excerpt+=' · 仅列部分引用';
  return {known:true,personal:true,propertyMatch:true,memories:[],evidence,report:'version',header:'公式追踪 · v'+version};
}
