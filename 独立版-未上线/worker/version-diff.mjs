// Compare the text of both immutable revisions, including all chunks. Positions
// are local to a stored segment, so a page or chunk boundary cannot shift a link.
function sheetCellText(cell,context=''){
  const value=cell.value??context,calc=cell.calc;
  if(!cell.formula&&!cell.spillFrom)return context||value;
  const origin=cell.converted?'转换后值':'文件值';
  const result=calc?.result!==undefined?(calc.mismatch?(cell.converted?' · 与转换结果不一致，复算 ':' · 与文件不一致，复算 '):' · 本机复算 ')+calc.result:
    calc?.issue?' · 未复算（'+calc.issue+'）':'';
  return (value?origin+' '+value:'无缓存值')+(cell.spillFrom?' · 数组输出来自 '+cell.spillFrom:' · 公式 ='+cell.formula)+(cell.arrayRef?' · 数组范围 '+cell.arrayRef:'')+result;
}

function revisionLines(parts,includeHeading=true){
  const rows=[];
  let previous;
  for(const part of parts){
    if(part.cells){
      const cells=typeof part.cells==='string'?JSON.parse(part.cells):part.cells;
      const body=part.visual?lines(part.body):[];
      const {refs,...location}=part.visual??{};
      for(const [i,cell] of cells.entries()){
        const text=sheetCellText(cell,includeHeading||cell.value===undefined?body[i]:'');
        const row={id:part.id,line:i+1,page:part.page??null,text};
        if(cell.formula||cell.spillFrom)row.calculation={formula:cell.formula??cell.spillFrom+'#',range:cell.arrayRef,value:cell.value,result:cell.calc?.result};
        if(part.visual)row.visual={...location,ref:cell.ref,label:location.label+' · '+cell.ref};
        else Object.assign(row,{sheet:part.sheet,cell:cell.ref});
        rows.push(row);
      }
      continue;
    }
    const pieces=lines(part.body);
    const same=previous&&part.page===previous.page;
    const continuation=same&&!/[\r\n]$/u.test(previous.body)&&/ \d+\/\d+$/u.test(previous.title);
    if(same&&/[\r\n]$/u.test(previous.body)&&rows.at(-1)?.text==='')rows.pop();
    for(let i=0;i<pieces.length;i++){
      const text=pieces[i],ref={id:part.id,line:i+1,page:part.page};
      if(part.visual){
        const {refs,...visual}=part.visual;
        if(refs?.[i]){
          visual.ref=refs[i];visual.label+=' · '+visual.ref;
        }
        ref.visual=visual;
      }
      if(i===0&&continuation&&rows.length){
        const row=rows.at(-1);
        (row.more??=[]).push({...ref,offset:row.text.length});
        row.text+=text;
      }else rows.push({...ref,text:!rows.length?text.replace(/^\uFEFF/u,''):text});
    }
    previous=part;
  }
  return rows;
}

// Increasing matches align insertions instead of comparing equal line numbers.
// Limit the number of candidate pairs for repetitive data such as long CSVs.
function lineAnchors(a,b,key){
  const matches=[],tail=[];
  let left=0,x=a.length,y=b.length;
  const same=(i,j)=>key(a[i])!==null&&key(a[i])===key(b[j]);
  while(left<x&&left<y&&same(left,left)){matches.push([left,left]);left++;}
  while(x>left&&y>left&&same(x-1,y-1))tail.push([--x,--y]);
  if(x===left||y===left)return matches.concat(tail.reverse());
  const positions=new Map(),counts=new Map();
  for(let j=left;j<y;j++){
    const k=key(b[j]);
    if(k===null)continue;
    if(!positions.has(k))positions.set(k,[]);
    positions.get(k).push(j);
  }
  const ends=[],nodes=[];
  let remaining=400000;
  function add(i,j){
    let lo=0,hi=ends.length;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(ends[mid]<j)lo=mid+1;else hi=mid;
    }
    if(ends[lo]===j)return;
    ends[lo]=j;nodes[lo]={i,j,prior:nodes[lo-1]};
  }
  for(let i=left;i<x;i++){
    const k=key(a[i]),indices=positions.get(k);
    if(!indices)continue;
    const occurrence=counts.get(k)??0;
    counts.set(k,occurrence+1);
    if(indices.length>64||remaining<indices.length){
      if(occurrence<indices.length)add(i,indices[occurrence]);
    }else{
      remaining-=indices.length;
      for(let n=indices.length-1;n>=0;n--)add(i,indices[n]);
    }
  }
  const middle=[];
  for(let at=nodes.at(-1);at;at=at.prior)middle.push([at.i,at.j]);
  return matches.concat(middle.reverse(),tail.reverse());
}

function changeField(row){
  const text=row.text.trim();
  const named=/^(?:[-*]\s*)?([^:：=\t]{1,90}?)\s*(?:[：:=\t]|(?:为|是|改为|调整为)(?=\s*[\d一二三四五六七八九十]))/u.exec(text);
  return named?named[1].trim():null;
}

function sameStatement(a,b){
  const oldKey=changeField(a),newKey=changeField(b);
  if(oldKey&&newKey)return oldKey===newKey;
  const x=a.text.trim(),y=b.text.trim();
  if(x===y)return true;
  if(!x||!y)return false;
  const short=Math.min(x.length,y.length);
  let start=0,end=0;
  while(start<short&&x[start]===y[start])start++;
  while(end<short-start&&x[x.length-end-1]===y[y.length-end-1])end++;
  if(start+end>=Math.max(2,short*0.45))return true;
  // Allow edits in several places in a sentence, without pairing unrelated replacements.
  const grams=new Set();
  for(let i=0;i<Math.min(200,x.length-1);i++)grams.add(x.slice(i,i+2));
  let common=0;
  for(let j=0;j<Math.min(200,y.length-1);j++)if(grams.delete(y.slice(j,j+2)))common++;
  return common>=Math.max(2,Math.min(short-1,200)*0.5);
}

// A worksheet can mix cells, charts and screenshots. Align the native
// layer independently, then compare each figure only against its own slot.
function visualSlot(part){
  const v=part.visual;
  return JSON.stringify([v.sheet,part.page,v.kind,v.anchor,v.index,v.detail]);
}
export function compareRevisionText(before,after,partial=false){
  const result=compareRevisionLayer(before.filter(p=>!p.visual),after.filter(p=>!p.visual));
  const figures=new Map();
  for(const [side,parts] of [before,after].entries()){
    for(const p of parts){
      if(!p.visual)continue;
      const key=visualSlot(p);
      if(!figures.has(key))figures.set(key,[[],[]]);
      figures.get(key)[side].push(p);
    }
  }
  for(const pair of figures.values()){
    if(partial&&pair.some(group=>!group.length))continue;
    const layer=compareRevisionLayer(...pair);
    for(const change of layer.changes){
      result.changes.push(change);
      result.counts[change.type]++;
    }
  }
  return result;
}
function compareRevisionLayer(before,after){
  const a=revisionLines(before,false),b=revisionLines(after,false),changes=[];
  const counts={added:0,removed:0,modified:0};
  function emit(old,next){
    if(old&&next&&old.text===next.text)return;
    const type=!old?'added':!next?'removed':'modified';
    if(type==='modified'&&(old.calculation||next.calculation)){
      const changes=[];
      if(old.calculation?.formula!==next.calculation?.formula||old.calculation?.range!==next.calculation?.range)changes.push('公式');
      if(old.calculation?.value!==next.calculation?.value)changes.push('表内值');
      if(old.calculation?.result!==next.calculation?.result)changes.push('复算值');
      if(changes.length)old.changed=next.changed=changes.join('、')+'变化';
    }
    counts[type]++;
    changes.push({type,old,next});
  }
  if(a.some(row=>row.cell||row.visual?.ref)||b.some(row=>row.cell||row.visual?.ref)){
    const key=row=>JSON.stringify([row.sheet,row.cell??row.visual?.ref]);
    const next=new Map(b.map(row=>[key(row),row]));
    for(const old of a){
      emit(old,next.get(key(old))??null);
      next.delete(key(old));
    }
    for(const added of next.values())emit(null,added);
    return {counts,changes};
  }
  function align(i,j,endA,endB){
    while(i<endA&&j<endB){
      if(a[i].visual&&b[j].visual&&endA-i===1&&endB-j===1){emit(a[i++],b[j++]);continue;}
      if(sameStatement(a[i],b[j])){emit(a[i++],b[j++]);continue;}
      if(j+1<endB&&sameStatement(a[i],b[j+1]))emit(null,b[j++]);
      else if(i+1<endA&&sameStatement(a[i+1],b[j]))emit(a[i++],null);
      else{emit(a[i++],null);emit(null,b[j++]);}
    }
    while(i<endA)emit(a[i++],null);
    while(j<endB)emit(null,b[j++]);
  }
  let i=0,j=0;
  const anchors=lineAnchors(a,b,row=>row.text);
  anchors.push([a.length,b.length]);
  for(const [x,y] of anchors){
    if(x>i&&y>j){
      const fields=lineAnchors(a.slice(i,x),b.slice(j,y),changeField);
      const baseA=i,baseB=j;
      for(const [p,q] of fields){
        align(i,j,baseA+p,baseB+q);
        emit(a[baseA+p],b[baseB+q]);
        i=baseA+p+1;j=baseB+q+1;
      }
    }
    align(i,j,x,y);
    i=x+1;j=y+1;
  }
  return {counts,changes};
}
