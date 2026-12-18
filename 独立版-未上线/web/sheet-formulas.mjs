// A small, deterministic spreadsheet interpreter. No JavaScript evaluation,
// filesystem paths, network functions, macros or calls into a running Excel.
const stop=message=>{throw new Error(message);};
const unsupported=()=>stop('公式暂不支持');
const norm=s=>s.normalize('NFC').toUpperCase();
const refPattern=/^(\$?)([a-z]{1,3})(\$?)([1-9]\d{0,6})$/iu;
function position(s){
  const m=refPattern.exec(s);
  if(!m)return null;
  const x=[...m[2].toUpperCase()].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
  return x<=16384&&+m[4]<=1048576?{x,y:+m[4],fixedX:m[1],fixedY:m[3]}:null;
}
function column(x){
  let s='';
  for(;x>0;x=Math.floor((x-1)/26))s=String.fromCharCode(65+(x-1)%26)+s;
  return s;
}
const tokenPattern=/\[[^\]\r\n]+\][\p{L}\p{N}_.$]+(?=!)|"(?:[^"]|"")*"|'(?:[^']|'')*'|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|[\p{L}_$\\][\p{L}\p{N}_.$\\]*|<=|>=|<>|\s+|./giu;
export function shiftShared(formula,origin,address){
  const from=position(origin),to=position(address);
  if(!from||!to)return '';
  const tokens=formula.match(tokenPattern)??[];
  return tokens.map((s,i)=>{
    const a=position(s);
    if(!a||tokens[i+1]==='!'||tokens[i+1]==='(')return s;
    const x=a.x+(a.fixedX?0:to.x-from.x),y=a.y+(a.fixedY?0:to.y-from.y);
    if(x<1||x>16384||y<1||y>1048576)return '#REF!';
    return a.fixedX+column(x)+a.fixedY+y;
  }).join('');
}

const precedence={'=':1,'<>':1,'<':1,'>':1,'<=':1,'>=':1,'&':2,'+':3,'-':3,'*':4,'/':4,'^':5};
function parse(input){
  if(input.length>8192)stop('公式过长');
  const tokens=(input.replace(/^=/u,'').match(tokenPattern)??[]).filter(t=>t.trim());
  if(tokens.length>1200)stop('公式过长');
  let i=0;
  const take=s=>tokens[i]===s&&++i;
  const expect=s=>{if(!take(s))unsupported();};
  function expression(min=1,depth=0){
    if(depth>64)stop('公式嵌套过深');
    let t=tokens[i++],node;
    if(!t)unsupported();
    if(t==='{'){
      const rows=[[]];
      do{
        const row=rows.at(-1);
        row.push(expression(1,depth+1));
        if(take(';'))rows.push([]);
        else if(!take(','))break;
      }while(true);
      expect('}');
      if(!rows.every(r=>r.length===rows[0].length))unsupported();
      node={op:'literal',args:rows.flat(),width:rows[0].length};
    }
    else if(t==='+'||t==='-')node={op:'sign',sign:t,child:expression(6,depth+1)};
    else if(t==='('){node=expression(1,depth+1);expect(')');}
    else if(t.startsWith('"'))node={value:t.slice(1,-1).replaceAll('""','"')};
    else if(Number.isFinite(+t)&&tokens[i]!=='!')node={value:+t};
    else if(take('(')){
      const args=[];
      if(!take(')')){
        do{
          args.push([',',';',')'].includes(tokens[i])?{value:null}:expression(1,depth+1));
        }while(take(',')||take(';'));
        expect(')');
      }
      node={op:'call',name:norm(t).replace(/^_XLFN\./u,'').replace(/^_XLWS\./u,''),args};
    }else{
      let sheet;
      if(take('!')){
        sheet=t.startsWith("'")?t.slice(1,-1).replaceAll("''","'"):t;

        t=tokens[i++]??'';
      }
      if(t==='[')stop('外部工作簿或结构化引用未读取');
      if(t==='#')stop('引用或公式包含错误');
      const first=position(t);
      if(first){
        let end=null;
        if(take(':')){
          if(tokens[i+1]==='!'){
            const repeated=tokens[i++].replace(/^'|'$/gu,'').replaceAll("''","'");
            if(!sheet||norm(sheet)!==norm(repeated))unsupported();
            i++;
          }
          end=position(tokens[i++]??'');
          if(!end)unsupported();
        }
        const spill=!!take('#');
        node={op:'ref',sheet,first,end,spill};
      }else if(/^(TRUE|FALSE)$/iu.test(t))node={value:norm(t)==='TRUE'};
      else node={op:'name',sheet,name:t};
    }
    while(take('%'))node={op:'percent',child:node};
    while(Object.hasOwn(precedence,tokens[i])&&precedence[tokens[i]]>=min){
      const op=tokens[i++];
      node={op,left:node,right:expression(precedence[op]+1,depth+1)};
    }
    return node;
  }
  const tree=expression();
  if(i!==tokens.length)unsupported();
  return tree;
}

const scalar=x=>Array.isArray(x)?x.length===1?x[0]:unsupported():x;
const number=x=>{
  x=scalar(x);
  if(x===null)return 0;
  if(typeof x==='string'&&!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?$/iu.test(x))stop('需要数值');
  if(!Number.isFinite(+x))stop('数值超出范围');
  return +x;
};
const bool=x=>typeof scalar(x)==='boolean'?scalar(x):number(x)!==0;
function compare(x,y){
  x=scalar(x);y=scalar(y);
  if(x===null)x=typeof y==='string'?'':0;
  if(y===null)y=typeof x==='string'?'':0;
  if(typeof x!==typeof y)unsupported();
  if(typeof x==='string'){x=norm(x);y=norm(y);}
  return x===y?0:x>y?1:-1;
}
function operation(op,x,y){
  if(Array.isArray(x)||Array.isArray(y)){
    const a=vector(x),b=vector(y),aw=a.width,bw=b.width,ah=a.length/aw,bh=b.length/bw;
    const h=Math.max(ah,bh),w=Math.max(aw,bw);
    if(h*w>10000||ah!==bh&&Math.min(ah,bh)!==1||aw!==bw&&Math.min(aw,bw)!==1)unsupported();
    return matrix(Array.from({length:h*w},(_,i)=>{
      const row=Math.floor(i/w),col=i%w;
      return operation(op,a[(row%ah)*aw+col%aw],b[(row%bh)*bw+col%bw]);
    }),w);
  }
  if(op==='&'){
    const result=String(scalar(x)??'')+String(scalar(y)??'');
    if(result.length>4096)unsupported();
    return result;
  }
  if(precedence[op]===1){
    const d=compare(x,y);
    return {'=':d===0,'<>':d!==0,'<':d<0,'>':d>0,'<=':d<=0,'>=':d>=0}[op];
  }
  const a=number(x),b=number(y);
  if(op==='/'){
    if(b===0)stop('除数为零');
    return a/b;
  }
  if(op==='+')return a+b;
  if(op==='-')return a-b;
  if(op==='*')return a*b;
  if(op==='^')return a**b;
  unsupported();
}
function matches(value,criterion){
  if(typeof criterion!=='string')return value===criterion;
  const [,op='=',arg]=/^(<=|>=|<>|=|<|>)?(.*)$/u.exec(criterion);
  if(/[?*~]/u.test(arg))unsupported();
  const test=arg.trim()&&Number.isFinite(+arg)?+arg:arg;
  if(value!==null&&typeof value!==typeof test)return op==='<>';
  return operation(op,value,test);
}
// Array operators use row-major matrices with an explicit width. A range
// never grows past the same cap as a direct cell reference.
function matrix(values,width=1){
  if(!Number.isInteger(width)||width<1||values.length%width||!values.length||values.length>10000)
    stop('数组大小或形状不支持');
  values.width=width;
  return values;
}
const vector=a=>Array.isArray(a)?a:matrix([a]);
function mapped(value,fn){
  return Array.isArray(value)?matrix(value.map(fn),value.width):fn(value);
}
function arrayCall(name,args,run,step){
  const input=i=>vector(run(args[i]));
  function integer(i,defaultValue){
    if(!args[i]||args[i].value===null)return defaultValue;
    const n=number(run(args[i]));
    if(!Number.isSafeInteger(n))unsupported();
    return n;
  }
  if(name==='SEQUENCE'&&args.length<=4){
    const h=integer(0,1),w=integer(1,1),start=args[2]?number(run(args[2])):1,delta=args[3]?number(run(args[3])):1;
    if(h<1||w<1||h*w>10000)stop('数组大小超限');
    return matrix(Array.from({length:h*w},(_,i)=>start+i*delta),w);
  }
  const a=input(0),w=a.width,h=a.length/w;
  const rows=()=>Array.from({length:h},(_,i)=>a.slice(i*w,(i+1)*w));
  if(name==='TRANSPOSE'&&args.length===1)
    return matrix(a.map((_,i)=>a[(i%h)*w+Math.floor(i/h)]),h);
  if(name==='FILTER'&&[2,3].includes(args.length)){
    const mask=input(1),selected=mask.map(bool);
    const vertical=mask.width===1&&mask.length===h;
    if(!vertical&&(mask.length!==w||mask.width!==w))stop('筛选范围不一致');
    const kept=selected.filter(Boolean).length;
    step('筛选保留 '+kept+'/'+mask.length+(vertical?' 行':' 列'));
    if(!kept)return args[2]?run(args[2]):stop('筛选结果为空');
    return matrix(a.filter((_,i)=>selected[vertical?Math.floor(i/w):i%w]),vertical?w:kept);
  }
  if(name==='UNIQUE'&&args.length<=3){
    const byCol=args[1]&&bool(run(args[1])),once=args[2]&&bool(run(args[2]));
    const sets=byCol?Array.from({length:w},(_,x)=>Array.from({length:h},(_,y)=>a[y*w+x])):rows();
    const keys=sets.map(r=>JSON.stringify(r.map(x=>typeof x==='string'?norm(x):x)));
    const counts=new Map(),seen=new Set();
    for(const key of keys)counts.set(key,(counts.get(key)??0)+1);
    const kept=sets.filter((_,i)=>{
      const key=keys[i];
      if(seen.has(key)||once&&counts.get(key)!==1)return false;
      seen.add(key);return true;
    });
    step('去重保留 '+kept.length+' 项');
    return byCol?matrix(Array.from({length:h},(_,y)=>kept.map(c=>c[y])).flat(),kept.length):matrix(kept.flat(),w);
  }
  if(name==='SORT'||name==='SORTBY'){
    if(args.length>4)unsupported();
    let key,order;
    if(name==='SORT'){
      const index=integer(1,1);
      if(index<1||index>w||args[3]&&bool(run(args[3])))unsupported();
      key=rows().map(row=>row[index-1]);order=integer(2,1);
    }else{
      key=input(1);order=integer(2,1);
      if(args.length>3||key.width!==1||key.length!==h)unsupported();
    }
    if(![1,-1].includes(order))unsupported();
    const orderOfRows=Array.from({length:h},(_,i)=>i).sort((x,y)=>order*compare(key[x],key[y]));
    return matrix(orderOfRows.flatMap(i=>a.slice(i*w,(i+1)*w)),w);
  }
  if((name==='TAKE'||name==='DROP')&&[2,3].includes(args.length)){
    function slice(dim,n){
      if(n===undefined)return [0,dim];
      const count=Math.min(dim,Math.abs(n));
      return name==='TAKE'?(n>=0?[0,count]:[dim-count,dim]):(n>=0?[count,dim]:[0,dim-count]);
    }
    const [l,r]=slice(w,integer(2)),[t,b]=slice(h,integer(1));
    return matrix(rows().slice(t,b).flatMap(row=>row.slice(l,r)),r-l);
  }
  if(name==='HSTACK'||name==='VSTACK'){
    const all=[a,...args.slice(1).map((_,i)=>input(i+1))];
    if(all.reduce((n,x)=>n+x.length,0)>10000)stop('数组大小超限');
    if(name==='VSTACK'&&all.every(r=>r.width===w))return matrix(all.flat(),w);
    if(name==='HSTACK'&&all.every(r=>r.length/r.width===h))
      return matrix(Array.from({length:h},(_,i)=>all.flatMap(r=>r.slice(i*r.width,(i+1)*r.width))).flat(),all.reduce((n,r)=>n+r.width,0));
    unsupported();
  }
  if(name==='MMULT'&&args.length===2){
    const b=input(1);
    if(w!==b.length/b.width||h*b.width>10000||h*b.length>100000||[...a,...b].some(v=>typeof v!=='number'))unsupported();
    return matrix(Array.from({length:h*b.width},(_,i)=>{
      let total=0;
      for(let k=0;k<w;k++)total+=a[Math.floor(i/b.width)*w+k]*b[k*b.width+i%b.width];
      return total;
    }),b.width);
  }
  unsupported();
}
const arrayFunctions=new Set(['FILTER','SORT','SORTBY','UNIQUE','SEQUENCE','TAKE','DROP','HSTACK','VSTACK','MMULT','TRANSPOSE']);


function call(name,args,run,step){
  if(arrayFunctions.has(name))return arrayCall(name,args,run,step);
  const one=i=>scalar(run(args[i]));
  const list=i=>{const a=run(args[i]);return Array.isArray(a)?a:[a];};
  const num=i=>number(one(i));
  if(name==='IF'&&[2,3].includes(args.length)){
    const condition=run(args[0]);
    if(Array.isArray(condition)){
      const flags=condition.map(bool);
      const yes=flags.includes(true)?run(args[1]):false,no=flags.includes(false)&&args[2]?run(args[2]):false;
      for(const r of [yes,no])if(Array.isArray(r)&&(r.width!==condition.width||r.length!==flags.length))unsupported();
      step('IF 条件成立 '+flags.filter(Boolean).length+'/'+flags.length+' 项');
      return matrix(flags.map((ok,i)=>{const r=ok?yes:no;return Array.isArray(r)?r[i]:r;}),condition.width);
    }
    const yes=bool(condition);step('IF 条件'+(yes?'成立':'不成立'));
    return yes?run(args[1]):args[2]?run(args[2]):false;
  }
  if(name==='IFERROR'&&args.length===2){
    try{return run(args[0]);}catch(error){
      if(!['除数为零','未找到匹配项','公式错误值'].includes(error.message))throw error;
      return run(args[1]);
    }
  }
  if(name==='NOT'&&args.length===1)return mapped(run(args[0]),v=>!bool(v));
  if(['ABS','INT','SQRT'].includes(name)&&args.length===1)
    return mapped(run(args[0]),v=>({ABS:Math.abs,INT:Math.floor,SQRT:Math.sqrt})[name](number(v)));
  if(name==='POWER'&&args.length===2)return operation('^',run(args[0]),run(args[1]));
  if(['ROUND','ROUNDUP','ROUNDDOWN'].includes(name)&&args.length===2){
    const values=run(args[0]),digits=num(1);
    if(!Number.isInteger(digits)||Math.abs(digits)>15)unsupported();
    return mapped(values,v=>{
      const value=number(v),scale=10**digits,positive=Number((Math.abs(value)*scale).toPrecision(15));
      const result=Math.sign(value)*({ROUND:Math.round,ROUNDUP:Math.ceil,ROUNDDOWN:Math.floor})[name](positive)/scale;
      if(!Array.isArray(values))step(name+'('+shown(value)+', '+digits+') = '+shown(result));
      return result;
    });
  }
  if(['SUM','AVERAGE','MIN','MAX','COUNT','COUNTA','PRODUCT','AND','OR'].includes(name)){
    const all=args.flatMap((_,i)=>list(i));
    if(name==='AND'||name==='OR')return name==='AND'?all.every(bool):all.some(bool);
    if(name==='COUNTA')return all.filter(x=>x!==null).length;
    const numbers=all.filter(x=>typeof x==='number');
    if(name==='COUNT')return numbers.length;
    if(name==='AVERAGE'&&!numbers.length)stop('除数为零');
    if(!numbers.length)return 0;
    if(name==='MAX'||name==='MIN')return numbers.reduce((x,y)=>name==='MAX'?Math.max(x,y):Math.min(x,y));
    if(name==='PRODUCT')return numbers.reduce((x,y)=>x*y);
    const result=numbers.reduce((x,y)=>x+y,0)/(name==='AVERAGE'?numbers.length:1);
    step(name+'('+(numbers.length<=6?numbers.map(shown).join(', '):numbers.length+' 个数')+') = '+shown(result));
    return result;
  }
  if(name==='SUMPRODUCT'&&args.length){
    const ranges=args.map((_,i)=>list(i));
    if(ranges.some(r=>r.length!==ranges[0].length||r.width!==ranges[0].width))unsupported();
    const products=ranges[0].map((_,i)=>ranges.reduce((p,r)=>p*(typeof r[i]==='number'?r[i]:0),1));
    const sum=products.reduce((s,n)=>s+n,0);
    step((products.length<=6?products.map(shown).join(' + '):'逐项乘积合计')+' = '+shown(sum));
    return sum;
  }
  if(/^(SUM|COUNT|AVERAGE)IFS?$/u.test(name)){
    const multi=name.endsWith('S'),count=name.startsWith('COUNT'),avg=name.startsWith('AVERAGE');
    const start=multi&&!count?1:0,end=multi?args.length:2;
    if(!multi&&(args.length<2||args.length>(count?2:3))||end-start<2||(end-start)%2)unsupported();
    const target=list(multi?0:args.length===3?2:0),criteria=[];
    for(let i=start;i<end;i+=2){
      const range=count&&i===0?target:list(i);
      if(range.length!==target.length||range.width!==target.width)unsupported();
      criteria.push([range,one(i+1)]);
    }
    let sum=0,n=0;
    const matched=[];
    for(let i=0;i<target.length;i++)if(criteria.every(([r,test])=>matches(r[i],test))){
      if(count)n++;
      else if(typeof target[i]==='number'){sum+=target[i];n++;if(n<=6)matched.push(shown(target[i]));}
    }
    if(avg&&!n)stop('除数为零');
    step('符合条件 '+n+' 项'+(!count&&n&&n<=6?'，'+matched.join(' + ')+' = '+shown(sum):''));
    return count?n:avg?sum/n:sum;
  }
  if(name==='INDEX'&&(args.length===2||args.length===3)){
    const r=list(0),width=r.width??1,row=num(1),col=args[2]?num(2):1;
    if(!Number.isInteger(row)||!Number.isInteger(col)||col<0||col>width||row<0||row*width>r.length)unsupported();
    if(!row&&!col)return r;
    if(!row)return matrix(r.filter((_,i)=>i%width===col-1));
    if(!col)return matrix(r.slice((row-1)*width,row*width),width);
    return r[(row-1)*width+col-1];
  }
  if(['VLOOKUP','MATCH','XLOOKUP'].includes(name)){
    const key=one(0),r=list(1),width=r.width??1;
    if(typeof key==='string'&&/[?*~]/u.test(key))unsupported();
    if(name==='VLOOKUP'&&(args.length!==4||bool(one(3)))||
       name==='MATCH'&&(args.length!==3||num(2)!==0)||
       name==='XLOOKUP'&&(args.length<3||args.length>5||args[4]&&num(4)!==0))unsupported();
    if(name!=='VLOOKUP'&&width>1&&width!==r.length)unsupported();
    const offset=r.findIndex((x,i)=>(name!=='VLOOKUP'||i%width===0)&&typeof x===typeof key&&!compare(x,key));
    if(offset===-1){
      if(name==='XLOOKUP'&&args[3])return run(args[3]);
      stop('未找到匹配项');
    }
    step('精确匹配第 '+(name==='VLOOKUP'?offset/width+1:offset+1)+' 项');
    if(name==='MATCH')return offset+1;
    if(name==='XLOOKUP'){
      const out=list(2);
      if(out.length!==r.length)unsupported();
      return out[offset];
    }
    const col=num(2);
    if(!Number.isInteger(col)||col<1||col>width)unsupported();
    return r[offset+col-1];
  }
  stop('未复算函数 '+name.slice(0,48));
}

function shown(n){
  return typeof n==='number'?String(Number(n.toPrecision(14))):String(n);
}

// Only references from parsed formulas participate. The resolver can supply
// a local immutable revision. It never receives a path, URI or an expression.
export function workbookReference(sheet){
  const m=/^(?:.*[\\/])?\[([^\[\]\\/:?#\p{Cc}]+)\]([^\[\]]+)$/u.exec(sheet??'');
  if(!m||!/^([1-9]\d{0,3}|.+\.xlsx?)$/iu.test(m[1]))return null;
  return {book:m[1].normalize('NFC'),sheet:m[2].normalize('NFC')};
}
export function formulaLinks(formula){
  if(!formula?.includes('['))return [];
  const tokens=formula.match(tokenPattern)??[],refs=[];
  for(let i=1;i<tokens.length;i++)if(tokens[i]==='!'){
    const ref=workbookReference(tokens[i-1].replace(/^'|'$/gu,'').replaceAll("''","'"));
    if(ref)refs.push(ref);
  }
  return refs;
}

// Only the explicitly declared output area is addressable as physical cells.
// An uncached spill member is a derived location, never a saved file value.
export function prepareArrayCells(parts,hidden,output){
  const bySheet=new Map();
  for(const part of parts){
    if(!bySheet.has(part.sheet))bySheet.set(part.sheet,new Map());
    for(const cell of part.cells)bySheet.get(part.sheet).set(cell.ref,cell);
  }
  let remaining=10000;
  for(const [name,cells] of bySheet){
    const mask=hidden.get(name),emit=output.section(null,name);
    for(const anchor of [...cells.values()]){
      if(!anchor.arrayRef)continue;
      if(anchor.arrayRef.split(':').length>2){anchor.invalidSpill=true;continue;}
      const [start,end=start]=anchor.arrayRef.replaceAll('$','').split(':');
      const a=position(start),b=position(end);
      if(!a||!b||start!==anchor.ref||b.x<a.x||b.y<a.y||(b.x-a.x+1)*(b.y-a.y+1)>remaining){
        anchor.invalidSpill=true;continue;
      }
      const targets=[];
      for(let y=a.y;y<=b.y;y++)for(let x=a.x;x<=b.x;x++){
        const ref=column(x)+y,prior=cells.get(ref);
        if(mask.rows.has(y)||mask.columns[x]||ref!==start&&(prior?.formula||prior?.spillFrom))anchor.invalidSpill=true;
        if(ref!==start)targets.push({ref,prior});
      }
      if(anchor.invalidSpill)continue;
      remaining-=targets.length;
      anchor.shape=[b.y-a.y+1,b.x-a.x+1];
      for(const [i,{ref,prior}] of targets.entries()){
        const cell=prior??{ref,value:''};
        cell.spillFrom=start;
        cell.offset=i+1;
        if(!prior){cells.set(ref,cell);emit('数组输出 '+ref+'（来自 '+start+'）',cell);}
      }
    }
  }
}

export function analyzeWorkbook(parts,definitions=[],hidden=new Map(),resolve=null,inputLimit=48){
  const sheets=new Map(),names=new Map(),cache=new Map(),active=new Set(),arrays=new Map();
  const sheetKey=(book,name)=>JSON.stringify([book,norm(name)]);
  for(const p of parts){
    if(!p.cells)continue;
    const book=p.book??'',k=sheetKey(book,p.sheet);
    if(!sheets.has(k))sheets.set(k,{book,name:p.sheet,cells:new Map(),mask:hidden.get(p.sheet)});
    const sheet=sheets.get(k);
    for(const c of p.cells){
      if(c.mask)sheet.mask={rows:new Set(c.mask.rows),columns:Object.fromEntries(c.mask.columns.map(i=>[i,1]))};
      sheet.cells.set(c.ref,c);
    }
  }
  for(const d of definitions)names.set(JSON.stringify([d.sheet?norm(d.sheet):null,norm(d.name)]),d);

  let budget=300000,edges=24000;
  function evaluate(sheet,cell,depth){
    if(!cell)return null;
    if(!cell.formula&&!cell.spillFrom){
      if(cell.type==='e')stop('公式错误值');
      if(cell.type==='b')return cell.value==='TRUE';
      return cell.number??cell.value;
    }
    if(active.has(cell))stop('循环引用');
    if(depth>40)stop('引用层级超限');
    if(cache.has(cell)){
      const result=cache.get(cell);
      if(result instanceof Error)throw result;
      return result;
    }
    const inputs=new Set(),calc={inputs:[]},resolving=new Set(),bindings=new Map(),steps=[];
    const step=s=>{if(steps.length<6&&s.length<=120)steps.push(s);};
    const note=text=>{
      if(text&&!calc.binding?.includes(text)&&(calc.binding?.length??0)<500)
        calc.binding=[calc.binding,text].filter(Boolean).join('、');
    };
    const storedNames=cell.calc?.names??{};
    cell.calc=calc;
    active.add(cell);
    let tree;
    function reference(node,recordOnly=false){
      const external=workbookReference(node.sheet);
      let source=sheet;
      if(external){
        const binding=resolve?.(sheet.book,external);
        if(!binding?.book)stop(binding?.issue??'外部工作簿未读取');
        source=sheets.get(sheetKey(binding.book,external.sheet));
        note(binding.note);
      }else if(node.sheet)source=sheets.get(sheetKey(sheet.book,node.sheet));
      if(!source)stop('引用表不存在或不可见');
      const a=node.first,b=node.end??a,range=[],mask=source.mask;
      if(node.spill&&node.end)unsupported();
      const width=b.x-a.x+1;
      if(width<1||b.y<a.y||width*(b.y-a.y+1)>10000)stop('引用范围超限');
      for(let y=a.y;y<=b.y;y++)for(let x=a.x;x<=b.x;x++){
        if(--budget<0)stop('工作簿复算预算已用完');
        if(mask?.rows.has(y)||mask?.columns[x])stop('引用包含隐藏行列');
        const ref=column(x)+y,target=source.cells.get(ref);
        if(target){
          const address=(external?'['+external.book+']':'')+source.name+'!'+ref;
          if(external&&inputs.size<inputLimit){
            calc.targets??={};
            calc.targets[address]=source.book;
          }
          if(!inputs.has(address)){
            if(inputs.size<inputLimit&&edges>0){inputs.add(address);edges--;}
            else calc.truncated=true;
          }
        }else if(!node.end)stop('引用单元格为空或不可见');
        if(!recordOnly){
          const result=evaluate(source,target,depth+1);
          note(target?.calc?.binding);
          if(node.spill)return arrays.get(target)??stop('未找到数组输出');
          range.push(result);
        }
      }
      if(!node.end)return range[0];
      range.width=width;
      return range;
    }
    function run(node){
      if(!node||--budget<0)stop('复算范围超限');
      if(!node.op)return node.value;
      if(node.op==='ref')return reference(node);
      if(node.op==='name'){
        const key=norm(node.name);
        if(workbookReference(node.sheet))stop('尚不支持外部定义名称');
        if(!node.sheet&&bindings.has(key))return bindings.get(key);
        const named=Object.keys(storedNames).find(k=>norm(k)===key);
        const d=named?{name:named,formula:storedNames[named]}:names.get(JSON.stringify([norm(node.sheet??sheet.name),key]))??names.get(JSON.stringify([null,key]));
        if(!d)stop('名称或引用未解析');
        if(resolving.has(d))stop('名称循环引用');
        if(resolving.size>=8)stop('名称层级超限');
        resolving.add(d);
        try{
          const tree=parse(d.formula);
          if(tree.op==='ref'&&(!tree.first.fixedX||!tree.first.fixedY||tree.end&&(!tree.end.fixedX||!tree.end.fixedY)))unsupported();
          if(!['ref',undefined].includes(tree.op))unsupported();
          calc.names??={};
          if(Object.keys(calc.names).length>=16||d.formula.length>256)unsupported();
          Object.defineProperty(calc.names,d.name,{value:d.formula,enumerable:true,configurable:true});
          return run(tree);
        }finally{resolving.delete(d);}
      }
      if(node.op==='call'&&node.name==='ANCHORARRAY'&&node.args.length===1&&node.args[0].op==='ref')
        return reference({...node.args[0],spill:true});
      if(node.op==='call'&&node.name==='LET'){
        const args=node.args;
        if(args.length<3||args.length%2!==1||args.length>33)unsupported();
        const saved=new Map(bindings);
        try{
          for(let i=0;i<args.length-1;i+=2){
            if(args[i].op!=='name'||args[i].sheet)unsupported();
            bindings.set(norm(args[i].name),run(args[i+1]));
          }
          return run(args.at(-1));
        }finally{bindings.clear();for(const [k,v] of saved)bindings.set(k,v);}
      }
      if(node.op==='call')return call(node.name,node.args,run,step);
      if(node.op==='literal')return matrix(node.args.map(n=>scalar(run(n))),node.width);
      if(node.op==='sign')return mapped(run(node.child),v=>(node.sign==='-'?-1:1)*number(v));
      if(node.op==='percent')return mapped(run(node.child),v=>number(v)/100);
      const left=run(node.left),right=run(node.right);
      if(Array.isArray(left)||Array.isArray(right)){
        const a=vector(left),b=vector(right);
        budget-=Math.max(a.width,b.width)*Math.max(a.length/a.width,b.length/b.width);
        if(budget<0||node.op==='&')unsupported();
      }
      const result=operation(node.op,left,right);
      if(typeof left==='number'&&typeof right==='number'){
        const symbol=({'*':'×','/':'÷','-':'−'})[node.op]??node.op;
        step(shown(left)+' '+symbol+' '+shown(right)+(typeof result==='boolean'?(result?' 成立':' 不成立'):' = '+shown(result)));
      }
      return result;
    }
    try{
      if(cell.unresolved)stop('共享公式缺少基准');
      if(cell.invalidSpill||cell.dataTable)stop('数组区域不可核实');
      let result;
      if(cell.spillFrom){
        const anchor=sheet.cells.get(cell.spillFrom);
        inputs.add(sheet.name+'!'+cell.spillFrom);
        if(!anchor)stop('数组起点缺失');
        evaluate(sheet,anchor,depth+1);
        note(anchor.calc?.binding);
        const spill=arrays.get(anchor);
        if(!spill||cell.offset>=spill.length)stop('数组输出范围不一致');
        result=spill[cell.offset];
        step('来自 '+cell.spillFrom+' 数组第 '+(Math.floor(cell.offset/spill.width)+1)+' 行第 '+(cell.offset%spill.width+1)+' 列');
      }else{
        tree=parse(cell.formula);
        result=run(tree);
        if(Array.isArray(result)||cell.array){
          const values=vector(result),w=values.width,h=values.length/w;
          if(cell.shape&&(cell.shape[0]!==h||cell.shape[1]!==w))stop('数组输出范围与文件声明不一致');
          if(values.some(x=>typeof x==='number'&&!Number.isFinite(x)||Array.isArray(x)))stop('数组包含无效值');
          if((budget-=values.length)<0)stop('数组复算预算已用完');
          arrays.set(cell,values);
          calc.shape=[h,w];
          step('输出 '+h+' 行 × '+w+' 列');
          result=values[0];
        }
      }
      if(result===null||typeof result==='number'&&!Number.isFinite(result))unsupported();
      if(typeof result==='string'&&result.length>1024)stop('复算文字过长');
      const value=typeof result==='number'?Number(result.toPrecision(15)):result;
      calc.result=typeof value==='boolean'?(value?'TRUE':'FALSE'):
        typeof value==='number'&&cell.percent?Number((value*100).toPrecision(14))+'%':String(value);
      if(cell.value!=null&&cell.value!==''){
        const equal=typeof value==='number'&&cell.number!==undefined?
          Math.abs(value-cell.number)<=1e-12*Math.max(1,Math.abs(value),Math.abs(cell.number)):calc.result===cell.value;
        if(!equal)calc.mismatch=true;
      }
      if(steps.length)calc.steps=steps;
      cache.set(cell,value);return value;
    }catch(e){
      // Unsupported functions may still have useful static A1 references.
      // Do not resolve computed addresses, external links or hidden cells.
      if(tree&&budget>0){
        const stack=[tree];
        while(stack.length&&budget>0){
          const n=stack.pop();
          if(n.op==='ref'){
            try{reference(n,true);}catch{calc.truncated=true;}
          }else for(const item of [n.left,n.right,n.child,...(n.args??[])].reverse())if(item)stack.push(item);
        }
      }
      const issue=e instanceof RangeError?'表达式过深':e instanceof TypeError?'不支持的公式参数':e.message;
      const error=new Error(issue);
      calc.issue=issue;cache.set(cell,error);throw error;
    }finally{
      calc.inputs=[...inputs];active.delete(cell);
    }
  }
  for(const sheet of sheets.values())for(const cell of sheet.cells.values()){
    if((cell.formula||cell.spillFrom)&&!cache.has(cell))try{evaluate(sheet,cell,0);}catch{/* cell.calc records why it was withheld. */}
  }
}

export async function linkFingerprint(values){
  const data=JSON.stringify(values.map(v=>v!==''&&Number.isFinite(+v)?String(+v):String(v)));
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data));
  return [...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('');
}
