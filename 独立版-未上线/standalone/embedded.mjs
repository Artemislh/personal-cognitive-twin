// Read only root-level data streams of a bounded compound document. No OLE
// activation, filenames from a package, scripts or paths are ever passed on.
const bad=()=>{throw Error('不支持的嵌入对象');};
const END=0xfffffffe,NONE=0xffffffff;
const ole='d0cf11e0a1b11ae1';
function compound(data){
  const u32=i=>data.readUInt32LE(i);
  const size=2**data.readUInt16LE(30);
  if(![512,4096].includes(size)||data.length%size||data.readUInt16LE(28)!==65534||
    data.readUInt16LE(32)!==6||u32(56)!==4096)bad();
  const total=data.length/size-1;
  function sector(n){
    if(!Number.isInteger(n)||n<0||n>=total)bad();
    return data.subarray((n+1)*size,(n+2)*size);
  }
  const fat=[],count=u32(44),used=new Set();
  if(!count||count>Math.ceil((total+1)*4/size)+1)bad();
  function allocation(block){
    for(let i=0;i<block.length&&fat.length<count;i+=4){
      const n=block.readUInt32LE(i);
      if(used.has(n))bad();
      used.add(n);fat.push(sector(n));
    }
  }
  allocation(data.subarray(76,512));
  let next=u32(68);
  for(let n=0;fat.length<count&&n<u32(72)&&n<8;n++){
    const table=sector(next);
    allocation(table.subarray(0,size-4));
    next=table.readUInt32LE(size-4);
  }
  if(fat.length!==count)bad();
  const chain=Buffer.concat(fat);
  function read(first,length,table=chain,mini=null){
    if(length>data.length)bad();
    if(!length)return Buffer.alloc(0);
    const blocks=[],visited=new Set(),width=mini?64:size;
    for(let n=first;n!==END;n=table.readUInt32LE(n*4)){
      if(n*4+4>table.length||visited.has(n)||blocks.length*width>=length)bad();
      visited.add(n);
      const block=mini?mini.subarray(n*64,n*64+64):sector(n);
      if(block.length!==width)bad();
      blocks.push(block);
    }
    if(blocks.length*width<length&&length!==data.length)bad();
    return Buffer.concat(blocks).subarray(0,length);
  }
  const dir=read(u32(48),data.length);
  if(dir[66]!==5)bad();
  const streams=new Map(),pending=[dir.readUInt32LE(76)],visited=new Set();
  while(pending.length){
    const n=pending.pop();
    if(n===NONE)continue;
    if(visited.has(n)||visited.size>=4096||n*128>=dir.length)bad();
    visited.add(n);
    const d=dir.subarray(n*128,n*128+128),len=d.readUInt16LE(64);
    pending.push(d.readUInt32LE(68),d.readUInt32LE(72));
    if(d[66]!==2)continue;
    if(len<2||len>64||len%2||d.readUInt32LE(124))bad();
    const name=d.toString('utf16le',0,len-2).toLowerCase();
    if(streams.has(name))bad();
    streams.set(name,{start:d.readUInt32LE(116),size:d.readUInt32LE(120)});
  }
  function stream(name){
    const s=streams.get(name);
    if(!s)return null;
    if(s.size>=4096)return read(s.start,s.size);
    const mini=read(dir.readUInt32LE(116),dir.readUInt32LE(120));
    return read(s.start,s.size,read(u32(60),u32(64)*size),mini);
  }
  return {stream,has:name=>streams.has(name)};
}

function unpackNative(bytes){
  let pos=4;
  if(bytes.readUInt16LE(pos)!==2)return bytes.subarray(pos);
  pos+=2;
  function skipString(){
    const end=bytes.indexOf(0,pos);
    if(end<0||end-pos>4096)bad();
    pos=end+1;
  }
  skipString();skipString();pos+=4;skipString();
  const length=bytes.readUInt32LE(pos);pos+=4;
  if(!length||length>bytes.length-pos)bad();
  return bytes.subarray(pos,pos+length);
}

export function embeddedPayload(input){
  let bytes=Buffer.from(input);
  if(bytes.length>8388608)bad();
  if(bytes.toString('hex',0,8)===ole){
    const storage=compound(bytes);
    const packageData=storage.stream('package'),native=storage.stream('\x01ole10native');
    if(packageData||native)bytes=packageData??unpackNative(native);
    else if(storage.has('workbook')||storage.has('book'))return {bytes,type:'xls'};
    else if(storage.has('worddocument'))return {bytes,type:'doc'};
    else if(storage.has('powerpoint document'))return {bytes,type:'ppt'};
    else bytes=storage.stream('contents')??bad();
  }
  if(bytes.toString('hex',0,4)==='504b0304')return {bytes,type:'zip'};
  if(bytes.toString('ascii',0,5)==='%PDF-')return {bytes,type:'pdf'};
  if(bytes.toString('hex',0,8)==='89504e470d0a1a0a')return {bytes,type:'png'};
  if(bytes.toString('hex',0,3)==='ffd8ff')return {bytes,type:'jpg'};
  bad();
}
