export const SCOPED_PREFIX='~scope-';
export const scopedId=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
export const scopedKey=(type,id)=>SCOPED_PREFIX+type+'-'+id;
export const scopedText=(value,max,allowEmpty=false)=>typeof value==='string'&&value.length<=max&&(allowEmpty||value.trim().length>0)&&!/\u0000/u.test(value);
const scopedOnly=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
export function scopedRecord(key,body){
  const match=typeof key==='string'&&key.match(/^~scope-(space|base|faq|msg|curation)-(.+)$/u);
  if(!match||!scopedId(match[2]))return null;
  const [,type,id]=match;
  let value;try{value=JSON.parse(body);}catch{return null;}
  if(value?.id!==id)return null;
  if(type==='space'&&scopedOnly(value,['id','name','description','capture','recall'])&&scopedText(value.name,60)&&scopedText(value.description,360,true)&&typeof value.capture==='boolean'&&typeof value.recall==='boolean')return {type,value};
  if(type==='base'&&scopedOnly(value,['id','spaceId','name','description'])&&scopedId(value.spaceId)&&scopedText(value.name,60)&&scopedText(value.description,360,true))return {type,value};
  if(type==='faq'&&scopedOnly(value,['id','spaceId','baseId','question','answer','source'])&&scopedId(value.spaceId)&&scopedId(value.baseId)&&scopedText(value.question,160)&&scopedText(value.answer,1600)&&(value.source===null||scopedId(value.source)))return {type,value};
  if(type==='curation'&&scopedOnly(value,['id','spaceId','baseId','kind','title','items'])&&scopedId(value.spaceId)&&
    scopedId(value.baseId)&&['wiki','graph'].includes(value.kind)&&scopedText(value.title,100)&&Array.isArray(value.items)&&value.items.length>=1&&
    value.items.length<=(value.kind==='wiki'?6:24)&&value.items.every(x=>scopedOnly(x,value.kind==='wiki'?['source','hash','line']:['source','hash','line','edge'])&&
      scopedId(x.source)&&typeof x.hash==='string'&&/^[a-f0-9]{64}$/u.test(x.hash)&&Number.isSafeInteger(x.line)&&x.line>0&&
      (value.kind==='wiki'||Array.isArray(x.edge)&&x.edge.length===3&&x.edge.every(label=>scopedText(label,100)))))return {type,value};
  if(type==='msg'&&scopedOnly(value,['id','spaceId','baseId','text'])&&scopedId(value.spaceId)&&scopedId(value.baseId)&&scopedText(value.text,4000))return {type,value};
  return null;
}
export const SCOPED_RECORD_TITLE='私有知识空间记录';
export function validateScopedTopology(rows){
  const latest=new Map();
  for(const row of rows){
    const item=scopedRecord(row.source_key,row.body);
    if(!item||row.title!==SCOPED_RECORD_TITLE||(!Array.isArray(row.facts)||row.facts.length)||(item.type!=='space'&&row.rev!==1))
      throw Error('知识空间备份含无效记录。');
    const prev=latest.get(row.source_key);
    if(!prev||row.rev>prev.rev)latest.set(row.source_key,{...item,rev:row.rev});
  }
  for(const {type,value} of latest.values()){
    if(type==='space')continue;
    if(!latest.has(scopedKey('space',value.spaceId)))throw Error('知识空间备份中的空间已缺失。');
    if(type==='base')continue;
    const base=latest.get(scopedKey('base',value.baseId))?.value;
    if(!base||base.spaceId!==value.spaceId)throw Error('知识空间备份中的知识库已缺失或不属于该空间。');
    if(type==='curation')for(const item of value.items){
      const message=latest.get(scopedKey('msg',item.source))?.value;
      if(message&&(message.spaceId!==value.spaceId||message.baseId!==value.baseId))throw Error('库内整理不得引用其他知识库。');
    }
    if(type==='faq'&&value.source){
      const msg=latest.get(scopedKey('msg',value.source))?.value;
      if(!msg||msg.spaceId!==value.spaceId||msg.baseId!==value.baseId)throw Error('知识空间备份中的 FAQ 原文不属于该库。');
    }
  }
}
