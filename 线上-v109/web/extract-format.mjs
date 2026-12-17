import {wikiLabel,wikiPositive,wikiSourceKey} from './wiki-format.mjs';
export const EXTRACT_PREFIX='~graph-extract-';
export const EXTRACT_TITLE='已确认图谱提取';
export function readExtraction(text){
  try{
    const x=JSON.parse(text);
    if(!x||x.v!==1||!['all','dependencies','destinations','settings'].includes(x.scope)||
       !wikiLabel(x.library)||!Array.isArray(x.items)||!x.items.length||x.items.length>30)return null;
    for(const e of x.items)if(!e||!wikiSourceKey(e.key)||!wikiPositive(e.rev)||!wikiPositive(e.line)||
      (e.key.startsWith('~dialogue-')&&e.rev!==1)||typeof e.hash!=='string'||!/^[a-f0-9]{64}$/u.test(e.hash)||
      ![e.subject,e.relation,e.object].every(wikiLabel))return null;
    return x;
  }catch{return null;}
}
