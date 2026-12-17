export function materialChunks(body,{parser,target,overlap}){
  const starts=[0], breaks=[];
  for(const m of body.matchAll(/\r\n|\r|\n/gu)){
    const x=m.index+m[0].length;starts.push(x);
    if(parser==='lines'||!body.slice(starts.at(-3)??0,m.index).split(/\r\n|\r|\n/u).at(-1).trim()||
      parser==='markdown'&&/^#{1,6} /u.test(body.slice(x)))breaks.push(x);
  }
  const lineAt=pos=>{let left=0,right=starts.length;while(left+1<right){const mid=(left+right)>>1;if(starts[mid]<=pos)left=mid;else right=mid;}return left+1;};
  const out=[];
  const high=offset=>/[\uD800-\uDBFF]/u.test(body.charAt(offset-1));
  for(let start=0;start<body.length;){
    const ceiling=Math.min(body.length,start+target);
    let end=ceiling;
    if(ceiling<body.length){
      for(const b of breaks)if(b>=start+Math.ceil(target/2)&&b<=ceiling)end=b;
      if(high(end)||body[end-1]==='\r'&&body[end]==='\n')end--;
    }
    out.push({start,end,startLine:lineAt(start),endLine:lineAt(end-1),text:body.slice(start,end)});
    if(end===body.length)break;
    start=end-overlap;
    if(high(start)||body[start-1]==='\r'&&body[start]==='\n')start++;
  }
  return out;
}
